import unittest
from functools import partial
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

import main


class RagCleanupTests(unittest.TestCase):
    def test_clear_retries_only_resources_that_failed(self):
        session = main.RagSession(
            model=main.DEFAULT_MODEL,
            active={"vector_store_id": "store-test", "file_id": "file-test"},
        )
        calls = []
        responses = iter([204, 503, 404])

        def delete_resource(request):
            self.assertEqual(request.method, "DELETE")
            calls.append(request.url.path)
            return httpx.Response(next(responses))

        test_client = partial(httpx.AsyncClient, transport=httpx.MockTransport(delete_resource))
        with (
            patch.dict(main.sessions, {"test-session": session}),
            patch.object(main, "yandex_rest_headers", return_value={}),
            patch.object(main.httpx, "AsyncClient", test_client),
            TestClient(main.app) as client,
        ):
            url = "/api/rag/clear?session_id=test-session"
            self.assertEqual(client.delete(url).status_code, 502)
            self.assertEqual(client.delete(url).status_code, 200)
            self.assertEqual(client.delete(url).json()["message"], "Nothing to clear")

        self.assertEqual(calls, ["/v1/vector_stores/store-test", "/v1/files/file-test", "/v1/files/file-test"])
