"""Write the API's OpenAPI document (used to generate the web app's typed client).

python -m codify_api.openapi_export apps/web/src/api/openapi.json [--check]
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

from sqlalchemy import create_engine

from codify_api.main import create_app
from codify_core.config import Settings


def render() -> str:
    # No connections are opened: the engine is lazy and only the route table is inspected.
    app = create_app(
        Settings(env="test"), engine=create_engine("postgresql+psycopg://openapi@127.0.0.1:1/none")
    )
    return json.dumps(app.openapi(), indent=2, sort_keys=True) + "\n"


def main(argv: list[str]) -> int:
    target = Path(argv[0])
    target.parent.mkdir(parents=True, exist_ok=True)
    doc = render()
    if "--check" in argv[1:]:
        if not target.exists() or target.read_text() != doc:
            sys.stderr.write(f"{target} is out of date (python -m codify_api.openapi_export)\n")
            target.write_text(doc)
            return 1
        return 0
    target.write_text(doc)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
