"""JSON logs with key- and pattern-based redaction. Logs never carry secrets or raw transcripts."""

from __future__ import annotations

import json
import logging
import re
import sys
from datetime import UTC, datetime
from typing import Any

_SENSITIVE = re.compile(
    r"pass(word)?|secret|token|authorization|cookie|signature|otp|api[_-]?key|transcript|phone|email", re.I
)
_PHONE = re.compile(r"\+?\d[\d\s-]{8,}\d")
_EMAIL = re.compile(r"[^\s@]+@[^\s@]+\.[^\s@]+")


def redact(value: Any, depth: int = 0) -> Any:
    if depth > 5:
        return "[depth]"
    if isinstance(value, str):
        return _EMAIL.sub("[email]", _PHONE.sub("[phone]", value))
    if isinstance(value, dict):
        return {
            k: "[redacted]" if _SENSITIVE.search(str(k)) else redact(v, depth + 1) for k, v in value.items()
        }
    if isinstance(value, list | tuple):
        return [redact(v, depth + 1) for v in value]
    return value


class JsonFormatter(logging.Formatter):
    def __init__(self, service: str) -> None:
        super().__init__()
        self.service = service

    def format(self, record: logging.LogRecord) -> str:
        fields = getattr(record, "fields", {})
        out: dict[str, Any] = {
            "t": datetime.fromtimestamp(record.created, UTC).isoformat(),
            "level": record.levelname.lower(),
            "service": self.service,
            "msg": redact(record.getMessage()),
            **(redact(fields) if isinstance(fields, dict) else {}),
        }
        if record.exc_info:
            out["error"] = redact(self.formatException(record.exc_info).splitlines()[-1])
        return json.dumps(out, default=str)


def configure(service: str, level: str = "INFO") -> None:
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(JsonFormatter(service))
    root = logging.getLogger()
    root.handlers[:] = [handler]
    root.setLevel(level)
