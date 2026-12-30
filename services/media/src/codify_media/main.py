"""Media service process.

Phase 1 runs no voice sessions. It reports its provider state honestly (``simulated``) and checks
that the LiveKit server is reachable. It holds no database credentials by design.
"""

from __future__ import annotations

import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx

LIVEKIT_URL = os.environ.get("CODIFY_LIVEKIT_URL", "http://livekit:7880")
VERSION = os.environ.get("CODIFY_VERSION", "0.2.0")


def livekit_reachable(url: str = LIVEKIT_URL) -> bool:
    try:
        return httpx.get(url, timeout=2.0).status_code < 500
    except httpx.HTTPError:
        return False


class Handler(BaseHTTPRequestHandler):
    server_version = "codify-media"

    def _send(self, status: int, body: dict[str, object]) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.send_header("x-content-type-options", "nosniff")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        if self.path == "/healthz":
            self._send(
                200, {"status": "ok", "service": "media", "version": VERSION, "provider_state": "simulated"}
            )
        elif self.path == "/readyz":
            ok = livekit_reachable()
            self._send(
                200 if ok else 503,
                {
                    "status": "ready" if ok else "not_ready",
                    "checks": {"livekit": "ok" if ok else "unreachable"},
                },
            )
        else:
            self._send(404, {"error": {"code": "not_found", "message": "Not found."}})

    def log_message(self, format: str, *args: object) -> None:
        return


def main() -> None:
    port = int(os.environ.get("CODIFY_MEDIA_PORT", "8090"))
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()  # noqa: S104 - container-internal bind


if __name__ == "__main__":
    main()
