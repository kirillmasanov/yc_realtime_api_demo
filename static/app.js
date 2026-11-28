// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
// Частота захвата, воспроизведения и PCM в настройках сессии.
const AUDIO_RATE = 44100;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let ws = null;
let audioContext = null;
let mediaStream = null;
let workletLoaded = false;
let captureNode = null;
let sourceNode = null;
let silentGain = null;
let isRecording = false;
let requestingMic = false;
let sentAudioSinceStart = false; // были ли отправлены аудио-чанки в текущей записи

// Playback scheduling
let playbackTime = 0;
let activeSources = [];

// Chat state
let currentAssistantBubble = null;
let currentAssistantTextEl = null;
let currentAssistantText = "";
let currentUserBubble = null;
let currentUserItemId = null;
let currentItemRawText = "";     // full raw transcript from Yandex for the current item
let lastCompletedFullText = "";  // full raw transcript of the last completed item

// Latency tracking
let lastUserQueryAt = null;
let firstDeltaAt = null;

// Reconnect
let reconnectAttempts = 0;
const MAX_RECONNECT_DELAY = 30000;

// Модель, с которой установлено текущее соединение (зашита в URL соединения).
let connectedModel = null;
let sessionReady = false;
let confirmedSettings = null;
let updateSequence = 0;
let pendingUpdateId = null;
let sendWhenReady = false;
let uploadSessionId = null;

// DOM
const chat = document.getElementById("chat");
const micBtn = document.getElementById("mic-btn");
const micStatus = document.getElementById("mic-status");
const statusEl = document.getElementById("status");
const textInput = document.getElementById("text-input");
const sendBtn = document.getElementById("send-btn");
const attachBtn = document.getElementById("attach-btn");
const fileInput = document.getElementById("file-input");
const fileStatusEl = document.getElementById("file-status");

// RAG state
let currentVectorStoreId = null;
let currentFilename = null;
let sessionId = null;

// Определения инструментов приходят с сервера в событии app.session_id —
// единственный источник правды (см. TOOLS в main.py).
let serverTools = [];

function buildSessionTools() {
  const tools = [...serverTools];
  if (currentVectorStoreId) {
    tools.push({
      type: "function",
      name: "file_search",
      description: currentVectorStoreId,
      parameters: {},
    });
  }
  return tools;
}

// Settings DOM
const settingsModal = document.getElementById("settings-modal");
const settingsBtn = document.getElementById("settings-btn");
const settingsClose = document.getElementById("settings-close");
const settingThreshold = document.getElementById("setting-threshold");
const settingThresholdVal = document.getElementById("threshold-val");
const settingSilence = document.getElementById("setting-silence");
const settingSilenceVal = document.getElementById("silence-val");
const settingInstructions = document.getElementById("setting-instructions");
const settingsApply = document.getElementById("settings-apply");

// Shared token tooltip (lives in <body>, positioned via JS to avoid overflow clipping)
const tokenTooltipEl = document.createElement("div");
tokenTooltipEl.id = "token-tooltip";
document.body.appendChild(tokenTooltipEl);

function showTokenTooltip(anchor, rows, title) {
  tokenTooltipEl.innerHTML = "";
  const titleEl = document.createElement("div");
  titleEl.className = "token-tooltip-title";
  titleEl.textContent = title;
  tokenTooltipEl.appendChild(titleEl);
  rows.forEach(({ label, value, indent }) => {
    const row = document.createElement("div");
    row.className = "token-tooltip-row" + (indent ? " token-tooltip-row--indent" : "");
    const lbl = document.createElement("span");
    lbl.textContent = label;
    const dots = document.createElement("span");
    dots.className = "token-tooltip-dots";
    const val = document.createElement("span");
    val.className = "token-tooltip-val";
    val.textContent = value;
    row.append(lbl, dots, val);
    tokenTooltipEl.appendChild(row);
  });

  tokenTooltipEl.classList.add("visible");

  const rect = anchor.getBoundingClientRect();
  const tw = tokenTooltipEl.offsetWidth;
  const th = tokenTooltipEl.offsetHeight;
  const gap = 10;

  let top = rect.top - th - gap;
  if (top < 8) top = rect.bottom + gap;   // flip below if not enough room above

  let left = rect.left;
  if (left + tw > window.innerWidth - 8) left = window.innerWidth - tw - 8;
  if (left < 8) left = 8;

  tokenTooltipEl.style.top = `${top}px`;
  tokenTooltipEl.style.left = `${left}px`;
}

function hideTokenTooltip() {
  tokenTooltipEl.classList.remove("visible");
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------
function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToArrayBuffer(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function scrollToBottom() {
  chat.scrollTop = chat.scrollHeight;
}

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const DEFAULT_INSTRUCTIONS =
  "Ты — голосовой ассистент-демонстратор возможностей Yandex Realtime API. " +
  "Отвечай кратко, дружелюбно и по существу. " +
  "Твои инструменты: " +
  "calculator (математические вычисления); " +
  "web_search (актуальная информация из интернета — новости, события, погода, курсы); " +
  "file_search — поиск по содержимому загруженного пользователем документа. " +
  "Если он есть в твоём списке инструментов, значит документ уже загружен и проиндексирован: " +
  "обязательно вызывай его для любых вопросов о содержимом приложенного файла, не отвечай по памяти. " +
  "Если же его нет в твоём списке — значит файл не загружен, так и сообщи пользователю. " +
  "Используй web_search для новостей, актуальных событий и любой информации, " +
  "которой у тебя может не быть в обучении. " +
  "ВАЖНО: перед вызовом функции ничего не говори — просто вызови функцию молча. " +
  "Ответ формируй только после получения результата функции. " +
  "Отвечай на том языке, на котором к тебе обращаются. " +
  "Никогда не используй markdown-разметку: никаких **, *, #, -, > и подобных символов — ответы озвучиваются вслух.";

settingInstructions.value = DEFAULT_INSTRUCTIONS;

function openSettings() {
  restoreSettings();
  settingsModal.hidden = false;
  settingsBtn.classList.add("active");
}

function closeSettings() {
  settingsModal.hidden = true;
  settingsBtn.classList.remove("active");
}

const modelSelect = document.getElementById("model-select");
const synthLangSelect = document.getElementById("lang-synth-select");
const recognitionSelect = document.getElementById("lang-recog-select");
const voiceSelect = document.getElementById("voice-select");
const roleSelect = document.getElementById("role-select");
const synthLanguages = Array.from(synthLangSelect.options, option => [option.value, option.text]);

function populateSelect(select, entries, preferred) {
  select.replaceChildren(...entries.map(([value, label]) => new Option(label, value)));
  if (entries.some(([value]) => value === preferred)) select.value = preferred;
}

function modelVoices() {
  return VOICE_CATALOG[modelSelect.selectedOptions[0].dataset.family];
}

function updateRoles(preferred) {
  const { roles } = modelVoices().find(voice => voice.id === voiceSelect.value);
  roleSelect.disabled = roles.length === 0;
  const entries = roles.length ? roles.map(role => [role, ROLE_LABELS[role]]) : [["", "Без амплуа"]];
  populateSelect(roleSelect, entries, preferred);
}

function updateVoices(preferredVoice, preferredRole) {
  const voices = modelVoices().filter(voice => voice.lang === synthLangSelect.value);
  populateSelect(voiceSelect, voices.map(voice => [voice.id, voice.label]), preferredVoice);
  updateRoles(preferredRole);
}

function updateModelOptions(lang, voice, role) {
  const model = modelSelect.selectedOptions[0];
  const languages = new Set(modelVoices().map(voice => voice.lang));
  populateSelect(synthLangSelect, synthLanguages.filter(([id]) => languages.has(id)), lang);
  synthLangSelect.disabled = languages.size === 1;
  updateVoices(voice, role);
  document.querySelectorAll("[data-dialog-only]").forEach(el => {
    el.hidden = model.hasAttribute("data-tts-only");
  });
}

function readSettings() {
  return {
    model: modelSelect.value,
    ttsOnly: modelSelect.selectedOptions[0].hasAttribute("data-tts-only"),
    synthLang: synthLangSelect.value,
    voice: voiceSelect.value,
    role: roleSelect.value,
    language: recognitionSelect.value,
    outputMode: document.querySelector('input[name="output-mode"]:checked').value,
    threshold: Number(settingThreshold.value),
    silence: Number(settingSilence.value),
    instructions: settingInstructions.value.trim(),
  };
}

function restoreSettings() {
  modelSelect.value = settings.model;
  updateModelOptions(settings.synthLang, settings.voice, settings.role);
  recognitionSelect.value = settings.language;
  document.querySelector(`input[name="output-mode"][value="${settings.outputMode}"]`).checked = true;
  settingThresholdVal.textContent = settingThreshold.value = settings.threshold;
  settingSilenceVal.textContent = settingSilence.value = settings.silence;
  settingInstructions.value = settings.instructions;
}

modelSelect.addEventListener("change", () => {
  const sameVoice = modelVoices().some(voice => voice.id === voiceSelect.value);
  const voice = sameVoice ? voiceSelect.value : modelSelect.selectedOptions[0].dataset.defaultVoice;
  updateModelOptions(synthLangSelect.value, voice, sameVoice ? roleSelect.value : undefined);
});
synthLangSelect.addEventListener("change", () => updateVoices());
voiceSelect.addEventListener("change", () => updateRoles());

updateModelOptions("ru-RU", modelSelect.selectedOptions[0].dataset.defaultVoice, "friendly");
if (typeof AudioContext !== "function") {
  document.getElementById("mode-text").checked = true;
  document.getElementById("mode-audio").disabled = true;
}
let settings = readSettings();

function getSessionSettings() {
  const format = { type: "audio/pcm", rate: AUDIO_RATE };
  const session = {
    type: "realtime",
    output_modalities: [settings.ttsOnly ? "audio" : settings.outputMode],
    audio: {
      output: {
        format,
        voice: settings.voice,
        ...(settings.role ? { role: settings.role } : {}),
      },
    },
  };
  if (settings.ttsOnly) return session;
  session.audio.input = {
    format,
    languages: [settings.language],
    turn_detection: {
      type: "server_vad",
      threshold: settings.threshold,
      silence_duration_ms: settings.silence,
    },
  };
  session.instructions = settings.instructions;
  if (currentVectorStoreId) {
    session.instructions += `\nИспользуй поиск по файлу «${currentFilename}» для вопросов о его содержимом.`;
  }
  session.tools = buildSessionTools();
  session.tool_choice = currentVectorStoreId ? { type: "function", name: "search_index" } : "auto";
  return session;
}

function updateControls() {
  const micUnavailable = microphoneUnavailableReason();
  const ttsUnavailable = settings.ttsOnly && typeof AudioContext !== "function";
  textInput.disabled = !sessionReady || ttsUnavailable;
  sendBtn.disabled = textInput.disabled;
  micBtn.disabled = !sessionReady || settings.ttsOnly || requestingMic || !!micUnavailable;
  attachBtn.disabled = !sessionReady || settings.ttsOnly || !!uploadSessionId;
  micBtn.hidden = attachBtn.hidden = settings.ttsOnly;
  textInput.placeholder = settings.ttsOnly ? "Введите текст для озвучивания…" : "Введите сообщение…";
  sendBtn.title = settings.ttsOnly ? "Озвучить" : "Отправить";
  sendBtn.setAttribute("aria-label", sendBtn.title);
  if (ttsUnavailable) micStatus.textContent = "Браузер не поддерживает воспроизведение звука. Выберите диалоговую модель для текстового ответа.";
  else if (settings.ttsOnly) micStatus.textContent = "Синтез речи из текста";
  else if (micUnavailable) micStatus.textContent = micUnavailable;
  else if (isRecording) micStatus.textContent = "Говорите…";
  else micStatus.textContent = sessionReady ? "Нажмите для начала записи" : "Подключение…";
}

function applySettings() {
  if (!ws || ws.readyState !== WebSocket.OPEN || settings.model !== connectedModel) return;
  if (isRecording) stopRecording();
  sessionReady = false;
  pendingUpdateId = `settings-${++updateSequence}`;
  updateStatus("Настройка сессии…", false);
  updateControls();
  ws.send(JSON.stringify({ type: "session.update", event_id: pendingUpdateId, session: getSessionSettings() }));
}

settingThreshold.addEventListener("input", () => {
  settingThresholdVal.textContent = settingThreshold.value;
});

settingSilence.addEventListener("input", () => {
  settingSilenceVal.textContent = settingSilence.value;
});

settingsBtn.addEventListener("click", openSettings);
settingsClose.addEventListener("click", closeSettings);

settingsModal.addEventListener("click", (e) => {
  if (e.target === settingsModal) closeSettings();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !settingsModal.hidden) closeSettings();
});

settingsApply.addEventListener("click", () => {
  const next = readSettings();
  // Отсутствующее поле role не сбрасывает значение, уже заданное в сессии.
  const needsReconnect = next.model !== connectedModel || (settings.role && !next.role);
  if (needsReconnect && (currentVectorStoreId || uploadSessionId) &&
      !confirm("Для этих настроек нужна новая сессия. Загруженный файл будет отвязан. Продолжить?")) {
    return;
  }
  settings = next;
  closeSettings();
  if (needsReconnect) {
    stopRecording(false);
    sessionReady = false;
    updateControls();
    if (ws && ws.readyState < WebSocket.CLOSING) ws.close();
  } else {
    applySettings();
  }
});

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------
function updateStatus(text, connected) {
  statusEl.textContent = text;
  statusEl.className = connected ? "connected" : "";
}

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------
function connect() {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = new URL("ws", document.baseURI);
  wsUrl.protocol = protocol;
  // Модель зашита в URL соединения с Yandex на сервере — передаём её query-параметром.
  connectedModel = settings.model;
  wsUrl.searchParams.set("model", connectedModel);
  ws = new WebSocket(wsUrl.href);

  ws.onopen = () => {
    updateStatus("Настройка сессии…", false);
  };

  ws.onclose = () => {
    sessionReady = false;
    pendingUpdateId = null;
    sendWhenReady = false;
    stopRecording(false);
    stopPlayback();
    finalizeAssistantMessage();
    lastCompletedFullText = currentItemRawText = "";
    currentUserBubble = currentUserItemId = null;
    lastUserQueryAt = firstDeltaAt = null;
    updateStatus("Отключено", false);
    uploadSessionId = null;
    updateControls();
    // Сбрасываем RAG — каждая сессия начинается с чистого листа
    sessionId = null;
    currentVectorStoreId = null;
    currentFilename = null;
    attachBtn.classList.remove("has-file");
    setFileStatus("", "");
    reconnect();
  };

  ws.onerror = () => {
    updateStatus("Ошибка подключения", false);
  };

  ws.onmessage = handleMessage;
}

function reconnect() {
  const delay = Math.min(1000 * 2 ** reconnectAttempts, MAX_RECONNECT_DELAY);
  reconnectAttempts++;
  setTimeout(connect, delay);
}

// ---------------------------------------------------------------------------
// Message handling
// ---------------------------------------------------------------------------
function handleMessage(event) {
  const msg = JSON.parse(event.data);
  const type = msg.type;

  switch (type) {
    case "app.session_id":
      sessionId = msg.session_id;
      serverTools = msg.tools || [];
      break;

    case "session.created":
      // Применяем пользовательские настройки поверх серверных defaults
      applySettings();
      break;

    case "session.updated": {
      // Провайдер присылает несколько обновлений, включая промежуточное со старым голосом.
      const output = msg.session?.audio?.output;
      const mode = settings.ttsOnly ? "audio" : settings.outputMode;
      if (connectedModel !== settings.model || output?.voice !== settings.voice ||
          (settings.role && output.role !== settings.role) ||
          !msg.session.output_modalities?.includes(mode)) break;
      sessionReady = true;
      confirmedSettings = settings;
      pendingUpdateId = null;
      reconnectAttempts = 0;
      updateStatus("Сессия активна", true);
      updateControls();
      if (sendWhenReady) {
        sendWhenReady = false;
        sendTextMessage();
      }
      break;
    }

    // Audio response chunks
    case "response.audio.delta":
    case "response.output_audio.delta":
      enqueueAudio(msg.delta);
      break;

    // Text transcript of assistant response
    case "response.audio_transcript.delta":
    case "response.output_audio_transcript.delta":
    case "response.text.delta":
    case "response.output_text.delta":
      appendAssistantText(msg.delta);
      break;

    // User speech transcription (may fire multiple times with growing text)
    case "conversation.item.input_audio_transcription.completed":
      if (msg.transcript) {
        upsertUserMessage(msg.item_id, msg.transcript);
      }
      break;

    // Tool call (custom event from server)
    case "tool_call":
      addToolCallMessage(msg.name, msg.arguments, msg.result);
      break;

    // User started speaking — new turn begins
    case "input_audio_buffer.speech_started":
      finalizeAssistantMessage(); // сбрасываем пузырёк: response.done мог не прийти при прерывании
      if (currentUserBubble) lastCompletedFullText = currentItemRawText || currentUserBubble.textContent || "";
      currentUserBubble = null;
      currentUserItemId = null;
      currentItemRawText = "";
      if (isRecording) stopPlayback();
      break;

    // Response complete
    case "response.done":
      if (msg.response?.status === "failed") {
        addSystemMessage("Ошибка ответа: " + (msg.response.status_details?.error?.message || "генерация прервана"));
      }
      finalizeAssistantMessage(msg.response?.usage);
      break;

    case "error": {
      const errMsg = msg.error?.message || "Unknown error";
      addSystemMessage("Ошибка: " + errMsg);
      if (pendingUpdateId && (!msg.error?.event_id || msg.error.event_id === pendingUpdateId)) {
        pendingUpdateId = null;
        sendWhenReady = false;
        if (confirmedSettings && settings !== confirmedSettings) {
          const reconnect = settings.model !== confirmedSettings.model || (settings.role && !confirmedSettings.role);
          if (reconnect && (currentVectorStoreId || uploadSessionId) &&
              !confirm("Для восстановления настроек нужна новая сессия. Загруженный файл будет отвязан. Продолжить?")) {
            updateStatus("Ошибка настройки сессии", false);
            openSettings();
            break;
          }
          settings = confirmedSettings;
          addSystemMessage("Возвращаю последние подтверждённые настройки.");
          if (reconnect) ws.close();
          else applySettings();
        } else {
          updateStatus("Ошибка настройки сессии", false);
          addSystemMessage("Откройте настройки, выберите параметры и нажмите «Применить».");
        }
      }
      break;
    }
  }
}

// ---------------------------------------------------------------------------
// Audio capture (push-to-talk)
// ---------------------------------------------------------------------------
function microphoneUnavailableReason() {
  if (window.isSecureContext === false) {
    return "Для микрофона откройте демо по HTTPS. При локальном запуске используйте localhost.";
  }
  if (typeof navigator.mediaDevices?.getUserMedia !== "function" || typeof AudioContext !== "function") {
    return "Запись с микрофона недоступна в этом браузере. Откройте демо в современном браузере.";
  }
  return "";
}

async function initAudioContext() {
  if (audioContext) return;
  audioContext = new AudioContext({ sampleRate: AUDIO_RATE });
}

async function initAudio() {
  await initAudioContext();
  if (audioContext.state === "suspended") await audioContext.resume();
  if (!workletLoaded && typeof audioContext.audioWorklet?.addModule === "function" &&
      typeof AudioWorkletNode === "function") {
    await audioContext.audioWorklet.addModule(new URL("static/pcm-worklet.js", document.baseURI).href);
    workletLoaded = true;
  }
  if (!workletLoaded && typeof audioContext.createScriptProcessor !== "function") {
    throw new Error("Браузер не поддерживает обработку звука с микрофона. Обновите браузер.");
  }
  return navigator.mediaDevices.getUserMedia({
    audio: {
      sampleRate: AUDIO_RATE,
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
    },
  });
}

function sendMicrophoneAudio(buffer) {
  if (!isRecording || !sessionReady || ws?.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio: arrayBufferToBase64(buffer) }));
  sentAudioSinceStart = true;
}

function startRecording(stream) {
  mediaStream = stream;
  sourceNode = audioContext.createMediaStreamSource(stream);
  if (workletLoaded) {
    captureNode = new AudioWorkletNode(audioContext, "pcm-processor");
    captureNode.port.onmessage = event => sendMicrophoneAudio(event.data);
  } else {
    // В некоторых браузерах доступ к микрофону есть, а AudioWorklet отсутствует.
    captureNode = audioContext.createScriptProcessor(4096, 1, 1);
    captureNode.onaudioprocess = event => {
      const samples = event.inputBuffer.getChannelData(0);
      const pcm = Int16Array.from(samples, sample => {
        const s = Math.max(-1, Math.min(1, sample));
        return s < 0 ? s * 0x8000 : s * 0x7fff;
      });
      sendMicrophoneAudio(pcm.buffer);
    };
  }

  // Тихий выход поддерживает обработку аудио без эха в динамиках.
  silentGain = audioContext.createGain();
  silentGain.gain.value = 0;
  sourceNode.connect(captureNode);
  captureNode.connect(silentGain);
  silentGain.connect(audioContext.destination);

  isRecording = true;
  sentAudioSinceStart = false;
  micBtn.classList.add("recording");
  micStatus.textContent = "Говорите...";
}

function stopRecording(commit = true) {
  mediaStream?.getTracks().forEach(track => track.stop());
  mediaStream = null;
  isRecording = false;

  if (captureNode) {
    if (captureNode.port) captureNode.port.onmessage = null;
    else captureNode.onaudioprocess = null;
    captureNode.disconnect();
    captureNode = null;
  }
  if (sourceNode) {
    sourceNode.disconnect();
    sourceNode = null;
  }
  if (silentGain) {
    silentGain.disconnect();
    silentGain = null;
  }

  // Commit audio buffer — только если реально что-то отправили,
  // иначе Yandex ответит ошибкой на пустой commit
  if (commit && sentAudioSinceStart && ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
  }
  sentAudioSinceStart = false;

  micBtn.classList.remove("recording");
  micStatus.textContent = "Нажмите для начала записи";
}

// ---------------------------------------------------------------------------
// Audio playback
// ---------------------------------------------------------------------------
async function enqueueAudio(base64Delta) {
  if (!audioContext) return;
  if (audioContext.state === "suspended") {
    await audioContext.resume();
  }

  const arrayBuffer = base64ToArrayBuffer(base64Delta);
  const int16Array = new Int16Array(arrayBuffer);
  const float32Array = new Float32Array(int16Array.length);

  for (let i = 0; i < int16Array.length; i++) {
    float32Array[i] = int16Array[i] / 0x8000;
  }

  const audioBuffer = audioContext.createBuffer(1, float32Array.length, AUDIO_RATE);
  audioBuffer.getChannelData(0).set(float32Array);

  const source = audioContext.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(audioContext.destination);

  const now = audioContext.currentTime;
  if (playbackTime < now) playbackTime = now;
  source.start(playbackTime);
  playbackTime += audioBuffer.duration;

  activeSources.push(source);
  source.onended = () => {
    const idx = activeSources.indexOf(source);
    if (idx !== -1) activeSources.splice(idx, 1);
  };
}

function stopPlayback() {
  for (const src of activeSources) {
    try {
      src.stop();
    } catch {}
  }
  activeSources = [];
  playbackTime = 0;
}

// ---------------------------------------------------------------------------
// Chat UI
// ---------------------------------------------------------------------------
function upsertUserMessage(itemId, text) {
  currentItemRawText = text;

  // Strip prefix already shown in a previous turn (Yandex sends cumulative transcripts)
  let displayText = text;
  if (!currentUserBubble && lastCompletedFullText && text.startsWith(lastCompletedFullText) && text.length > lastCompletedFullText.length) {
    displayText = text.substring(lastCompletedFullText.length).trimStart();
  }

  if (currentUserBubble && currentUserItemId === itemId) {
    currentUserBubble.textContent = displayText;
  } else {
    const div = document.createElement("div");
    div.className = "message user";
    div.textContent = displayText;
    chat.appendChild(div);
    currentUserBubble = div;
    currentUserItemId = itemId;
    lastUserQueryAt = performance.now();
    firstDeltaAt = null;
  }
  scrollToBottom();
}

function addUserMessage(text) {
  currentUserBubble = null;
  currentUserItemId = null;
  upsertUserMessage(null, text);
}

function appendAssistantText(delta) {
  if (!currentAssistantBubble) {
    currentAssistantBubble = document.createElement("div");
    currentAssistantBubble.className = "message assistant";
    currentAssistantTextEl = document.createElement("span");
    currentAssistantTextEl.className = "message-text";
    currentAssistantBubble.appendChild(currentAssistantTextEl);
    chat.appendChild(currentAssistantBubble);
    if (lastUserQueryAt !== null && firstDeltaAt === null) {
      firstDeltaAt = performance.now();
    }
  }
  currentAssistantText += delta;
  currentAssistantTextEl.textContent = currentAssistantText;
  scrollToBottom();
}

function buildTokenMeta(usage) {
  const inp = usage.input_tokens ?? 0;
  const out = usage.output_tokens ?? 0;
  const inDet = usage.input_token_details || {};
  const outDet = usage.output_token_details || {};

  const rows = [{ label: "Входящие", value: inp, indent: false }];
  if (inDet.text_tokens) rows.push({ label: "Текстовые", value: inDet.text_tokens, indent: true });
  if (inDet.cached_tokens) rows.push({ label: "Кэшированные", value: inDet.cached_tokens, indent: true });
  rows.push({ label: "Исходящие", value: out, indent: false });
  if (outDet.text_tokens) rows.push({ label: "Текстовые", value: outDet.text_tokens, indent: true });
  if (outDet.audio_tokens) rows.push({ label: "Аудио", value: outDet.audio_tokens, indent: true });

  const wrapper = document.createElement("span");
  wrapper.className = "token-meta";

  const summary = document.createElement("span");
  summary.className = "token-summary";
  summary.innerHTML =
    `Токены <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>` +
    ` ↓ ${inp} ↑ ${out}`;
  wrapper.appendChild(summary);

  wrapper.addEventListener("mouseenter", () => showTokenTooltip(wrapper, rows, "Потреблённые токены"));
  wrapper.addEventListener("mouseleave", hideTokenTooltip);

  return wrapper;
}

function finalizeAssistantMessage(usage = null) {
  // Если пузырька нет — это был только function_call без текста.
  // Сохраняем lastUserQueryAt, чтобы измерить latency финального ответа после тула.
  if (!currentAssistantBubble) return;

  if (lastUserQueryAt !== null && firstDeltaAt !== null) {
    const ttfr = Math.round(firstDeltaAt - lastUserQueryAt);
    const meta = document.createElement("div");
    meta.className = "message-meta";
    const timeSpan = document.createElement("span");
    timeSpan.textContent = `${ttfr} мс`;
    meta.appendChild(timeSpan);
    if (usage) meta.appendChild(buildTokenMeta(usage));
    currentAssistantBubble.appendChild(meta);
  }
  currentAssistantBubble = null;
  currentAssistantTextEl = null;
  currentAssistantText = "";
  lastUserQueryAt = null;
  firstDeltaAt = null;
}

function addToolCallMessage(name, args, result) {
  const div = document.createElement("div");
  div.className = "message tool";

  let parsedArgs, parsedResult;
  try { parsedArgs = JSON.stringify(JSON.parse(args), null, 2); } catch { parsedArgs = args; }
  try { parsedResult = JSON.stringify(JSON.parse(result), null, 2); } catch { parsedResult = result; }

  div.innerHTML =
    `<div class="tool-header">${escapeHtml(name)}</div>` +
    `<pre class="tool-args">${escapeHtml(parsedArgs)}</pre>` +
    `<pre class="tool-result">${escapeHtml(parsedResult)}</pre>`;
  chat.appendChild(div);
  scrollToBottom();
}


function addSystemMessage(text) {
  const div = document.createElement("div");
  div.className = "message system";
  div.textContent = text;
  chat.appendChild(div);
  scrollToBottom();
}

// ---------------------------------------------------------------------------
// Toggle-to-talk event handlers
// ---------------------------------------------------------------------------
async function handleMicToggle(e) {
  e.preventDefault();
  if (isRecording) {
    stopRecording();
    return;
  }
  if (requestingMic || !sessionReady || settings.ttsOnly || microphoneUnavailableReason()) return;
  const socket = ws;
  requestingMic = true;
  updateControls();
  try {
    const stream = await initAudio();
    if (!sessionReady || settings.ttsOnly || socket !== ws || ws.readyState !== WebSocket.OPEN) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    startRecording(stream);
  } catch (err) {
    stopRecording(false);
    addSystemMessage("Не удалось получить доступ к микрофону: " + err.message);
  } finally {
    requestingMic = false;
    updateControls();
  }
}

micBtn.addEventListener("click", handleMicToggle);

// ---------------------------------------------------------------------------
// Text input
// ---------------------------------------------------------------------------
async function sendTextMessage() {
  const text = textInput.value.trim();
  if (!text || !sessionReady || !ws || ws.readyState !== WebSocket.OPEN) return;

  const socket = ws;

  // Init AudioContext for playback (requires user gesture — button click satisfies it)
  if (settings.ttsOnly || settings.outputMode === "audio") {
    try {
      await initAudioContext();
      if (audioContext.state === "suspended") await audioContext.resume();
    } catch {
      if (ws !== socket || socket.readyState !== WebSocket.OPEN || !sessionReady) return;
      if (settings.ttsOnly) {
        addSystemMessage("Браузер не смог включить звук. Разрешите воспроизведение или выберите диалоговую модель для текстового ответа.");
      } else {
        addSystemMessage("Браузер не смог включить звук. Переключаю ответ на текст.");
        settings = { ...settings, outputMode: "text" };
        sendWhenReady = true;
        applySettings();
      }
      return;
    }
  }
  if (ws !== socket || socket.readyState !== WebSocket.OPEN || !sessionReady) return;
  textInput.value = "";
  addUserMessage(text);

  ws.send(JSON.stringify({
    type: "conversation.item.create",
    item: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text }],
    },
  }));
  ws.send(JSON.stringify({ type: "response.create" }));
}

sendBtn.addEventListener("click", sendTextMessage);

textInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendTextMessage();
  }
});

// ---------------------------------------------------------------------------
// RAG — загрузка файла
// ---------------------------------------------------------------------------
function setFileStatus(text, state) {
  fileStatusEl.textContent = text;
  fileStatusEl.className = state;
  fileStatusEl.hidden = !text;
}

async function handleFileUpload(e) {
  const file = e.target.files[0];
  if (!file || !sessionReady || settings.ttsOnly || uploadSessionId) return;
  const targetSession = sessionId;
  uploadSessionId = targetSession;
  fileInput.value = "";

  setFileStatus(`Загрузка ${file.name}…`, "loading");
  attachBtn.disabled = true;
  attachBtn.classList.remove("has-file");

  try {
    const formData = new FormData();
    formData.append("file", file);
    formData.append("session_id", targetSession);

    const resp = await fetch("api/upload", { method: "POST", body: formData });

    if (!resp.ok) {
      const err = await resp.json().catch(() => ({ detail: resp.statusText }));
      throw new Error(err.detail || "Ошибка загрузки");
    }

    const data = await resp.json();
    if (sessionId !== targetSession) return;
    currentVectorStoreId = data.vector_store_id;
    currentFilename = data.filename;

    // Обновляем конфиг сессии: tools + instructions с упоминанием файла
    applySettings();

    // Инжектируем факт загрузки прямо в историю диалога, чтобы модель
    // гарантированно "видела" файл в своём контексте, не полагаясь только
    // на session.update
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [{
            type: "input_text",
            text: `[Системный контекст: файл «${data.filename}» загружен и проиндексирован. Инструмент search_index ДОСТУПЕН. ОБЯЗАТЕЛЬНО вызывай search_index для любых вопросов об этом файле — отвечать без вызова инструмента ЗАПРЕЩЕНО.]`,
          }],
        },
      }));
    }

    setFileStatus(`✓ ${data.filename}`, "ready");
    attachBtn.classList.add("has-file");
    addSystemMessage(`RAG активирован: «${data.filename}». Задавайте вопросы по документу.`);
  } catch (err) {
    if (sessionId !== targetSession) return;
    setFileStatus(`Ошибка: ${err.message}`, "error");
    attachBtn.classList.toggle("has-file", !!currentVectorStoreId);
  } finally {
    if (uploadSessionId === targetSession) {
      uploadSessionId = null;
      updateControls();
    }
  }
}

attachBtn.addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", handleFileUpload);

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------
connect();
