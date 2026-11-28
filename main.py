from __future__ import annotations

import ast
import asyncio
import json
import logging
import math
import operator
import os
import uuid
from dataclasses import dataclass, field

import httpx
import websockets
from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles
from starlette.websockets import WebSocketState

load_dotenv()

# ==== Конфигурация ====

YANDEX_API_KEY = os.getenv("YANDEX_API_KEY", "")
YANDEX_FOLDER_ID = os.getenv("YANDEX_FOLDER_ID", "")

# Доступные realtime-модели. Модель выбирается в браузере и приходит
# query-параметром при подключении к /ws (зашита в URL соединения с Yandex,
# поэтому смена модели = переподключение).
DEFAULT_MODEL = "speech-realtime-deepseek-v4-flash"
TTS_MODEL = "speech-realtime-tts-live/latest"
REALTIME_MODELS = {DEFAULT_MODEL, "speech-realtime-max-tts-live/latest", TTS_MODEL}


def yandex_ws_url(model: str) -> str:
    return (
        "wss://ai.api.cloud.yandex.net/v1/realtime/openai"
        f"?model=gpt://{YANDEX_FOLDER_ID}/{model}"
    )

YANDEX_REST_BASE = "https://ai.api.cloud.yandex.net/v1"

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
logger = logging.getLogger(__name__)

# Максимальный размер загружаемого файла — лимит Yandex Files API (128 МБ).
# https://aistudio.yandex.ru/docs/ru/ai-studio/concepts/limits
MAX_UPLOAD_SIZE = 128 * 1024 * 1024


# ==== Per-session RAG state ====

@dataclass
class RagSession:
    model: str
    active: dict[str, str] = field(default_factory=dict)
    revision: int = 0  # Инвалидирует незавершённую загрузку при замене файла или очистке.
    pending_deletes: set[tuple[str, str]] = field(default_factory=set)
    cleanup_lock: asyncio.Lock = field(default_factory=asyncio.Lock)


sessions: dict[str, RagSession] = {}


async def _delete_rag(session: RagSession, rag: dict[str, str]) -> bool:
    """Удаляет ненужные ресурсы и сохраняет отказы для повторной очистки сессии."""
    for key, collection in (("vector_store_id", "vector_stores"), ("file_id", "files")):
        if key in rag:
            session.pending_deletes.add((collection, rag[key]))
    async with session.cleanup_lock:
        if not session.pending_deletes:
            return True
        pending = sorted(session.pending_deletes, key=lambda item: item[0] != "vector_stores")
        headers = yandex_rest_headers()
        async with httpx.AsyncClient(timeout=10) as client:
            for collection, resource_id in pending:
                try:
                    resp = await client.delete(f"{YANDEX_REST_BASE}/{collection}/{resource_id}", headers=headers)
                    if resp.status_code != 404:
                        resp.raise_for_status()
                except httpx.HTTPError as exc:
                    logger.warning("Failed to delete %s/%s: %s", collection, resource_id, exc)
                else:
                    session.pending_deletes.discard((collection, resource_id))
        return session.pending_deletes.isdisjoint(pending)


def yandex_rest_headers() -> dict[str, str]:
    return {
        "Authorization": f"Api-Key {YANDEX_API_KEY}",
        "OpenAI-Project": YANDEX_FOLDER_ID,
    }


# ==== Инструменты агента ====

# Инструменты, выполняемые локально на сервере
LOCAL_TOOLS = {"calculator"}

TOOLS: list[dict] = [
    {
        "type": "function",
        "name": "calculator",
        "description": "Вычисляет математическое выражение. Используй для любых арифметических расчётов.",
        "parameters": {
            "type": "object",
            "properties": {
                "expression": {
                    "type": "string",
                    "description": "Математическое выражение, например '2 + 2 * 3' или 'sqrt(144)'",
                }
            },
            "required": ["expression"],
            "additionalProperties": False,
        },
    },
    # Выполняется на стороне Yandex
    {
        "type": "function",
        "name": "web_search",
        "description": "Поиск актуальной информации в интернете. Используй для новостей, текущих событий и любых актуальных данных.",
        "parameters": {},
    },
]

_MAX_POW_EXP = 1000
_MAX_INT_BITS = 4096


def _bounded_pow(base, exponent, modulus=None):
    if abs(exponent) > _MAX_POW_EXP:
        raise ValueError("Слишком большая степень")
    if modulus is None and isinstance(base, int) and isinstance(exponent, int) and exponent > 0:
        # Нижняя оценка размера позволяет отклонить дорогую операцию до возведения в степень.
        if (abs(base).bit_length() - 1) * exponent >= _MAX_INT_BITS:
            raise ValueError("Слишком большое целое число")
    return pow(base, exponent, modulus)


def _bounded_round(value, ndigits=None):
    # Бóльшая точность не изменит результат для допустимых размеров чисел.
    if isinstance(ndigits, int):
        ndigits = max(-_MAX_INT_BITS, min(_MAX_INT_BITS, ndigits))
    return round(value, ndigits)


SAFE_MATH = {
    "abs": abs, "round": _bounded_round, "min": min, "max": max, "pow": _bounded_pow,
    "sqrt": math.sqrt, "sin": math.sin, "cos": math.cos, "tan": math.tan,
    "log": math.log, "log10": math.log10, "pi": math.pi, "e": math.e,
}

# Разрешённые операторы для безопасного вычислителя выражений.
_BIN_OPS = {
    ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul,
    ast.Div: operator.truediv, ast.FloorDiv: operator.floordiv,
    ast.Mod: operator.mod, ast.Pow: _bounded_pow,
}
_UNARY_OPS = {ast.UAdd: operator.pos, ast.USub: operator.neg}


def _safe_eval(node: ast.AST):
    """Рекурсивно вычисляет арифметическое выражение по AST.

    Разрешены только числовые литералы, базовые операторы и вызовы функций
    из SAFE_MATH. Доступ к атрибутам (`.__class__`), произвольным именам и
    любым другим узлам запрещён — это закрывает обход песочницы, возможный
    при использовании eval().
    """
    if isinstance(node, ast.Constant):
        value = node.value
    elif isinstance(node, ast.BinOp) and type(node.op) in _BIN_OPS:
        left, right = _safe_eval(node.left), _safe_eval(node.right)
        value = _BIN_OPS[type(node.op)](left, right)
    elif isinstance(node, ast.UnaryOp) and type(node.op) in _UNARY_OPS:
        value = _UNARY_OPS[type(node.op)](_safe_eval(node.operand))
    elif isinstance(node, ast.Name):
        value = SAFE_MATH.get(node.id)
    elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
        func = SAFE_MATH.get(node.func.id)
        if not callable(func) or node.keywords:
            raise ValueError("Недопустимый вызов")
        value = func(*[_safe_eval(arg) for arg in node.args])
    else:
        raise ValueError("Недопустимое выражение")
    if type(value) is int and value.bit_length() > _MAX_INT_BITS:
        raise ValueError("Слишком большое целое число")
    if type(value) not in (int, float) or isinstance(value, float) and not math.isfinite(value):
        raise ValueError("Ожидается конечное действительное число")
    return value


def execute_tool(name: str, arguments: str) -> str:
    try:
        args = json.loads(arguments) if arguments else {}
    except (TypeError, json.JSONDecodeError):
        args = {}

    if name == "calculator":
        try:
            if not isinstance(args, dict) or not isinstance(args.get("expression"), str):
                raise ValueError("Ожидается строка expression")
            expr = args["expression"]
            if len(expr) > 4096:
                raise ValueError("Слишком длинное выражение")
            result = _safe_eval(ast.parse(expr, mode="eval").body)
            return json.dumps({"result": result}, ensure_ascii=False)
        except Exception as exc:
            return json.dumps({"error": str(exc)}, ensure_ascii=False)

    return json.dumps({"error": f"Неизвестный инструмент: {name}"}, ensure_ascii=False)


# Конфигурацию сессии (instructions, голос, режим, VAD, инструменты, RAG)
# целиком задаёт браузер через session.update — см. getSessionSettings() в app.js.
# Сервер только проксирует и исполняет локальные инструменты.


# ==== FastAPI приложение ====

app = FastAPI(title="Yandex Realtime API Demo")
app.mount("/static", StaticFiles(directory="static"), name="static")


@app.get("/")
async def root(request: Request):
    root_path = request.scope.get("root_path", "").rstrip("/")
    with open("static/index.html", encoding="utf-8") as f:
        html = f.read()
    html = html.replace("<head>", f'<head>\n  <base href="{root_path}/">', 1)
    return HTMLResponse(html)


@app.get("/api/health")
async def health():
    return {"status": "ok"}


# ── RAG: загрузка файла ────────────────────────────────────────────────────────

@app.post("/api/upload")
async def upload_rag_file(file: UploadFile = File(...), session_id: str = Form(...)):
    """Загружает файл в Yandex Files API, создаёт Vector Store, ждёт готовности."""
    if not YANDEX_API_KEY or not YANDEX_FOLDER_ID:
        raise HTTPException(500, "YANDEX_API_KEY or YANDEX_FOLDER_ID not set")

    session = sessions.get(session_id)
    if session is None:
        raise HTTPException(400, "Unknown session_id")
    if session.model == TTS_MODEL:
        raise HTTPException(400, "Режим синтеза речи не поддерживает файлы")

    if file.size is not None and file.size > MAX_UPLOAD_SIZE:
        raise HTTPException(413, f"Файл слишком большой: максимум {MAX_UPLOAD_SIZE // (1024 * 1024)} МБ")

    session.revision += 1
    revision = session.revision
    file_bytes = await file.read(MAX_UPLOAD_SIZE + 1)
    if len(file_bytes) > MAX_UPLOAD_SIZE:
        raise HTTPException(413, f"Файл слишком большой: максимум {MAX_UPLOAD_SIZE // (1024 * 1024)} МБ")

    def check_session():
        if sessions.get(session_id) is not session or session.revision != revision:
            raise HTTPException(409, "Загрузка отменена: сессия закрыта или выбран другой файл")

    filename = file.filename or "document"
    headers = yandex_rest_headers()
    staged = {}
    try:
        check_session()
        async with httpx.AsyncClient(timeout=30) as client:
            resp = await client.post(
                f"{YANDEX_REST_BASE}/files",
                headers=headers,
                files={"file": (filename, file_bytes, file.content_type or "application/octet-stream")},
                data={"purpose": "assistants"},
            )
            if not resp.is_success:
                raise HTTPException(resp.status_code, f"File upload failed: {resp.text}")
            staged["file_id"] = resp.json()["id"]
            check_session()

            resp = await client.post(
                f"{YANDEX_REST_BASE}/vector_stores",
                headers=headers,
                json={
                    "name": filename,
                    "file_ids": [staged["file_id"]],
                    "expires_after": {"anchor": "last_active_at", "days": 1},
                },
            )
            if not resp.is_success:
                raise HTTPException(resp.status_code, f"Vector store creation failed: {resp.text}")
            store_id = staged["vector_store_id"] = resp.json()["id"]
            try:
                async with asyncio.timeout(600):
                    while True:
                        check_session()
                        await asyncio.sleep(2)
                        try:
                            resp = await client.get(f"{YANDEX_REST_BASE}/vector_stores/{store_id}", headers=headers)
                        except httpx.TransportError as exc:
                            logger.warning("Retrying vector store status after network error: %s", exc)
                            continue
                        if not resp.is_success:
                            raise HTTPException(resp.status_code, f"Polling failed: {resp.text}")
                        store = resp.json()
                        counts = store.get("file_counts") or {}
                        if counts.get("failed") or counts.get("cancelled") or store.get("status") in ("failed", "expired"):
                            raise HTTPException(422, "Не удалось проиндексировать файл")
                        if store.get("status") == "completed":
                            break
            except TimeoutError:
                raise HTTPException(504, "Vector store creation timed out after 600s") from None

        # Переключаем активный индекс только после успешной индексации.
        check_session()
        staged["filename"] = filename
        previous, session.active = session.active, staged
        staged = {}
        result = session.active
        await _delete_rag(session, previous)
        if sessions.get(session_id) is not session or session.active is not result:
            raise HTTPException(409, "Прикреплённый документ уже сменился или сессия закрыта")
        return result
    finally:
        if staged:
            await _delete_rag(session, staged)


@app.delete("/api/rag/clear")
async def clear_rag(session_id: str):
    """Удаляет vector store и файл из Yandex для данной сессии."""
    session = sessions.get(session_id)
    if session is None:
        return {"message": "Nothing to clear"}
    session.revision += 1
    previous, session.active = session.active, {}
    if not previous and not session.pending_deletes:
        return {"message": "Nothing to clear"}
    if not await _delete_rag(session, previous):
        raise HTTPException(502, "Не удалось удалить все ресурсы документа. Повторите очистку.")
    return {"message": "RAG cleared"}


# ── WebSocket прокси ──────────────────────────────────────────────────────────

@app.websocket("/ws")
async def websocket_proxy(browser_ws: WebSocket):
    await browser_ws.accept()

    if not YANDEX_API_KEY or not YANDEX_FOLDER_ID:
        await browser_ws.send_json(
            {"type": "error", "error": {"message": "YANDEX_API_KEY or YANDEX_FOLDER_ID not set in .env"}}
        )
        await browser_ws.close()
        return

    # Модель выбирается в браузере и приходит query-параметром.
    model = browser_ws.query_params.get("model", DEFAULT_MODEL)
    if model not in REALTIME_MODELS:
        logger.warning("Unknown model %r requested, falling back to %s", model, DEFAULT_MODEL)
        model = DEFAULT_MODEL

    headers = {"Authorization": f"Api-Key {YANDEX_API_KEY}"}

    try:
        yandex_ws = await websockets.connect(
            yandex_ws_url(model),
            additional_headers=headers,
            ping_interval=20,
            max_size=10 * 1024 * 1024,  # 10MB — Yandex может слать большие аудио-чанки
        )
    except Exception as exc:
        logger.error("Failed to connect to Yandex: %s", exc)
        await browser_ws.send_json(
            {"type": "error", "error": {"message": f"Yandex connection failed: {exc}"}}
        )
        await browser_ws.close()
        return

    session_id = str(uuid.uuid4())
    session = RagSession(model=model)
    sessions[session_id] = session
    logger.info("Connected to Yandex Realtime API (session=%s, model=%s)", session_id, model)

    async def browser_to_yandex():
        try:
            while True:
                data = await browser_ws.receive_json()
                if data.get("type") == "session.update":
                    sess = data.get("session", {})
                    tools = sess.get("tools", "—")
                    tool_names = [t.get("name") for t in tools] if isinstance(tools, list) else tools
                    audio_out = (sess.get("audio") or {}).get("output") or {}
                    logger.info("session.update → Yandex, voice=%s, role=%s, tools=%s, tool_choice=%s",
                                audio_out.get("voice", "—"), audio_out.get("role", "—"),
                                tool_names, sess.get("tool_choice", "—"))
                await yandex_ws.send(json.dumps(data))
        except WebSocketDisconnect:
            logger.info("Browser disconnected (session=%s)", session_id)
        except Exception as exc:
            logger.error("browser_to_yandex error: %s", exc)

    async def yandex_to_browser():
        try:
            async for raw in yandex_ws:
                msg = json.loads(raw)
                msg_type = msg.get("type", "")

                logger.info("Yandex event: %s", msg_type)

                if msg_type == "session.updated":
                    sess = msg.get("session", {})
                    tools = sess.get("tools", [])
                    if isinstance(tools, list):
                        names = []
                        for t in tools:
                            n = t.get("name") or (t.get("function") or {}).get("name")
                            names.append(n)
                        logger.info("  → Yandex session tools=%s, tool_choice=%s",
                                    names, sess.get("tool_choice", "—"))

                if msg_type == "session.created":
                    # Конфигурацию сессии целиком задаёт браузер — единственный источник
                    # правды. Получив session.created, он шлёт session.update со всеми
                    # настройками (голос, амплуа, режим, VAD, инструкции, инструменты, RAG).
                    # Сервер намеренно НЕ шлёт свой config, чтобы не конкурировать за стейт
                    # сессии (Yandex мержит session.update — последний выигрывает).
                    logger.info("Session created (config driven by browser)")

                if msg_type == "conversation.item.input_audio_transcription.completed":
                    logger.info("USER said: %r", msg.get("transcript", ""))

                if msg_type == "response.created":
                    logger.info("response.created id=%s", msg.get("response", {}).get("id"))

                if msg_type == "response.output_audio_transcript.done":
                    logger.info("ASSISTANT said [resp=%s]: %r",
                                msg.get("response_id", "?"), msg.get("transcript", ""))

                if msg_type == "response.done":
                    resp = msg.get("response", {})
                    usage = resp.get("usage") or {}
                    in_det = usage.get("input_token_details") or {}
                    out_det = usage.get("output_token_details") or {}
                    logger.info(
                        "response.done id=%s status=%s | "
                        "input=%s (text=%s cached=%s) output=%s (text=%s audio=%s) total=%s",
                        resp.get("id"), resp.get("status"),
                        usage.get("input_tokens"),
                        in_det.get("text_tokens"), in_det.get("cached_tokens"),
                        usage.get("output_tokens"),
                        out_det.get("text_tokens"), out_det.get("audio_tokens"),
                        usage.get("total_tokens"),
                    )

                if msg_type == "response.output_item.done":
                    item = msg.get("item", {})
                    if item.get("type") == "function_call" and item.get("name", "") in LOCAL_TOOLS:
                        fn_name = item.get("name", "")
                        call_id = item.get("call_id")
                        fn_args = item.get("arguments", "{}")
                        logger.info("Tool call: %s(%s)", fn_name, fn_args)

                        result = execute_tool(fn_name, fn_args)
                        logger.info("Tool result: %s", result)

                        await yandex_ws.send(
                            json.dumps({
                                "type": "conversation.item.create",
                                "item": {
                                    "type": "function_call_output",
                                    "call_id": call_id,
                                    "output": result,
                                },
                            })
                        )
                        await yandex_ws.send(json.dumps({"type": "response.create"}))

                        await browser_ws.send_json({
                            "type": "tool_call",
                            "name": fn_name,
                            "arguments": fn_args,
                            "result": result,
                        })
                        continue

                if msg_type == "error":
                    logger.error("Yandex error: %s", json.dumps(msg, ensure_ascii=False))

                await browser_ws.send_json(msg)

        except websockets.exceptions.ConnectionClosed:
            logger.info("Yandex WebSocket closed (session=%s)", session_id)
        except Exception as exc:
            logger.error("yandex_to_browser error: %s", exc)

    tasks = []
    try:
        await browser_ws.send_json({
            "type": "app.session_id",
            "session_id": session_id,
            "tools": [] if model == TTS_MODEL else TOOLS,
        })
        tasks = [
            asyncio.create_task(browser_to_yandex()),
            asyncio.create_task(yandex_to_browser()),
        ]
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    except Exception as exc:
        logger.error("Session error: %s", exc)
    finally:
        sessions.pop(session_id, None)
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        try:
            await yandex_ws.close()
        except Exception:
            pass
        if browser_ws.client_state == browser_ws.application_state == WebSocketState.CONNECTED:
            try:
                await browser_ws.close()
            except WebSocketDisconnect:
                pass
        if not await _delete_rag(session, session.active):
            await _delete_rag(session, {})
        logger.info("Session ended (session=%s)", session_id)
