"""Field-level differences between two agent documents (publish preview, rollback, history)."""

from __future__ import annotations

import json
from typing import Any, TypedDict


class DiffEntry(TypedDict):
    path: str
    before: Any
    after: Any


def _flatten(value: Any, prefix: str, out: dict[str, Any]) -> None:
    if isinstance(value, list):
        if not value:
            out[prefix] = []
        for i, v in enumerate(value):
            _flatten(v, f"{prefix}[{i}]", out)
    elif isinstance(value, dict):
        if not value and prefix:
            out[prefix] = {}
        for k, v in value.items():
            _flatten(v, f"{prefix}.{k}" if prefix else str(k), out)
    else:
        out[prefix] = value


def flatten(value: Any) -> dict[str, Any]:
    out: dict[str, Any] = {}
    _flatten(value if value is not None else {}, "", out)
    return out


def _canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


MISSING = None


def diff(before: Any, after: Any) -> list[DiffEntry]:
    """Changed leaf paths in sorted order. A path present on one side only shows ``None`` on the other."""
    a = flatten(before)
    b = flatten(after)
    keys = sorted(set(a) | set(b))
    return [
        {"path": k, "before": a.get(k, MISSING), "after": b.get(k, MISSING)}
        for k in keys
        if k not in a or k not in b or _canonical(a[k]) != _canonical(b[k])
    ]


def canonical_json(value: Any) -> str:
    return _canonical(value)
