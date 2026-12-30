"""Pure unit tests (no services)."""

from __future__ import annotations

import json
import logging
import threading
from http.server import ThreadingHTTPServer

import httpx
import pytest

from codify_core.config import Settings
from codify_core.observability.logging import JsonFormatter, redact
from codify_core.outbox.processing import backoff_seconds
from codify_media import main as media


def test_redaction_removes_secrets_phones_and_emails() -> None:
    out = json.dumps(
        redact(
            {
                "password": "x",
                "token": "y",
                "note": "call +91 98765 43210 or a@b.co",
                "nested": {"api_key": "k"},
            }
        )
    )
    assert "98765" not in out and "a@b.co" not in out and '"x"' not in out and '"k"' not in out


def test_json_formatter_redacts_fields() -> None:
    rec = logging.LogRecord("t", logging.INFO, __file__, 1, "user a@b.co", None, None)
    rec.fields = {"secret": "s3cr3t", "count": 3}
    line = json.loads(JsonFormatter("test").format(rec))
    assert line["msg"] == "user [email]" and line["secret"] == "[redacted]" and line["count"] == 3


def test_production_settings_require_database_and_redis(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("CODIFY_DATABASE_URL", raising=False)
    monkeypatch.delenv("CODIFY_REDIS_URL", raising=False)
    with pytest.raises(ValueError, match="missing required production settings"):
        Settings(env="production")


def test_backoff_is_bounded() -> None:
    assert [backoff_seconds(n) for n in (1, 2, 3)] == [5, 10, 20]
    assert backoff_seconds(50) == 3600


def test_media_service_reports_simulated_and_not_ready_without_livekit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(media, "LIVEKIT_URL", "http://127.0.0.1:9")
    server = ThreadingHTTPServer(("127.0.0.1", 0), media.Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        h = httpx.get(f"{base}/healthz").json()
        assert h["provider_state"] == "simulated"
        assert httpx.get(f"{base}/readyz").status_code == 503
        assert httpx.get(f"{base}/other").status_code == 404
    finally:
        server.shutdown()
