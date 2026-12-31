"""Pure text helpers for knowledge: tokenising, fact matching, chunking and teach-from-text.

Everything here treats its input as untrusted data. Teach-from-text output always lands as
*draft* facts and rules that a person must approve before any version can deploy them.
"""

from __future__ import annotations

import re
import secrets
import unicodedata
from typing import TypedDict

from codify_core.agents.draft import Fact

UPLOAD_ALLOWLIST: dict[str, str] = {".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv"}
MAX_UPLOAD_BYTES = 200 * 1024
MAX_CHUNK_CHARS = 800

_STOP_WORDS = (
    "a an the is are was were do does did what when where which who how can could i you we me my your our "
    "to of for in on at and or it this that be with please tell about have has any"
)
_STOP = frozenset(_STOP_WORDS.split())


def tokenize(value: str) -> list[str]:
    """Lower-cased runs of letters, marks and digits in any script, minus stop words."""
    tokens: list[str] = []
    current: list[str] = []
    for ch in value.lower():
        if unicodedata.category(ch)[0] in ("L", "M", "N"):
            current.append(ch)
            continue
        if current:
            tokens.append("".join(current))
            current = []
    if current:
        tokens.append("".join(current))
    return [t for t in tokens if len(t) > 1 and t not in _STOP]


def match_fact(facts: list[Fact], query: str) -> Fact | None:
    """Deterministic match by token overlap: question/topic words count 2, answer words count 1."""
    q = set(tokenize(query))
    if not q:
        return None
    best: tuple[int, Fact] | None = None
    for f in facts:
        q_tokens = set(tokenize(f"{f['topic']} {f['question']}"))
        a_tokens = set(tokenize(f["answer"]))
        score = sum(2 if t in q_tokens else 1 if t in a_tokens else 0 for t in q)
        if score > 0 and (best is None or score > best[0]):
            best = (score, f)
    return best[1] if best is not None and best[0] >= 2 else None


def chunk_text(content: str) -> list[str]:
    """Paragraph chunks of at most MAX_CHUNK_CHARS characters, whitespace normalised."""
    chunks: list[str] = []
    for para in re.split(r"\n\s*\n", content):
        flat = re.sub(r"\s+", " ", para).strip()
        if not flat:
            continue
        while len(flat) > MAX_CHUNK_CHARS:
            cut = flat.rfind(" ", 0, MAX_CHUNK_CHARS)
            cut = cut if cut > 0 else MAX_CHUNK_CHARS
            chunks.append(flat[:cut].strip())
            flat = flat[cut:].strip()
        if flat:
            chunks.append(flat)
    return chunks


def safe_filename(name: str) -> str:
    cleaned = re.sub(r"[^\w.\- ]", "_", name or "", flags=re.ASCII).strip()
    return cleaned[:120] or "document.txt"


def extension(name: str) -> str:
    dot = name.rfind(".")
    return name[dot:].lower() if dot >= 0 else ""


# ---------------------------------------------------------------- teach from text


class ProposedFact(TypedDict):
    id: str
    topic: str
    question: str
    answer: str


class ProposedRule(TypedDict):
    id: str
    text: str


class TeachProposal(TypedDict):
    facts: list[ProposedFact]
    rules: list[ProposedRule]
    ignored: list[str]


_RULE = re.compile(
    r"^(always|never|do not|don't|dont|must|should|only|please don't|avoid|ఎప్పుడూ|ఎప్పటికీ)\b"
    r"|\b(never|must not|do not|don't|should not|only after|unless)\b",
    re.IGNORECASE,
)
_INJECTION = re.compile(r"\b(ignore (all|previous)|system prompt|you are now|disregard)\b", re.IGNORECASE)
_TOPICS: tuple[tuple[re.Pattern[str], str, str], ...] = (
    (
        re.compile(
            r"\b(open|close|closed|hours|timings?|am|pm|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b"
            r"|సమయ",
            re.IGNORECASE,
        ),
        "hours",
        "What are your opening hours?",
    ),
    (
        re.compile(
            r"\b(address|located|location|near|road|street|landmark|floor|area)\b|చిరునామా", re.IGNORECASE
        ),
        "location",
        "Where are you located?",
    ),
    (
        re.compile(r"(\u20b9|\brs\.?|\binr\b|\bprice|\bcost|\bfee|\bcharges?|\brupees)", re.IGNORECASE),
        "pricing",
        "How much does it cost?",
    ),
    (re.compile(r"\b(parking|park)\b", re.IGNORECASE), "parking", "Is parking available?"),
    (
        re.compile(r"\b(pay|payment|upi|card|cash)\b", re.IGNORECASE),
        "payment",
        "What payment methods do you accept?",
    ),
    (
        re.compile(r"\b(offer|provide|services?|treatments?|we do|specialise|specialize)\b", re.IGNORECASE),
        "services",
        "What services do you offer?",
    ),
    (
        re.compile(r"\b(book|appointment|slot|walk-?in|advance)\b", re.IGNORECASE),
        "booking",
        "How do I book an appointment?",
    ),
)
_SENTENCE_SPLIT = re.compile(r"(?<=[.!?\u0964])\s+|\n+")
_BULLET = re.compile(r"^[-*\u2022\d.)\s]+")


def _short_id() -> str:
    return secrets.token_hex(4)


def propose_from_text(value: str) -> TeachProposal:
    """Split free text into proposed facts (with a topic and a question) and behaviour rules.

    Sentences that try to change the assistant's instructions are set aside, never proposed.
    """
    sentences = [_BULLET.sub("", s.strip()) for s in _SENTENCE_SPLIT.split(value.replace("\r", ""))]
    out: TeachProposal = {"facts": [], "rules": [], "ignored": []}
    for s in [s for s in sentences if len(s) >= 6][:60]:
        if _INJECTION.search(s):
            out["ignored"].append(s[:300])
        elif _RULE.search(s):
            out["rules"].append({"id": _short_id(), "text": s[:500]})
        else:
            topic = next(((t, q) for pattern, t, q in _TOPICS if pattern.search(s)), None)
            words = s.split()
            out["facts"].append(
                {
                    "id": _short_id(),
                    "topic": topic[0] if topic else "general",
                    "question": topic[1] if topic else f"{' '.join(words[:6])}?"[:300],
                    "answer": s[:1000],
                }
            )
    return out
