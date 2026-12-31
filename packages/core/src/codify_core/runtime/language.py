"""Deterministic Telugu / English language detection, including code-switching (Tenglish).

A heuristic for the simulator and the deterministic test model, not a production speech language
identifier.
"""

from __future__ import annotations

import re
from typing import Literal, TypedDict

_TELUGU_SCRIPT = re.compile(r"[\u0C00-\u0C7F]")
_LATIN_WORD = re.compile(r"[a-z]+")
_ROMAN_TELUGU_WORDS = (
    "naaku naku kavali kaavali undi unda unnaya ledu levu cheyandi cheyyandi cheppandi chepandi enti "
    "emiti ela eppudu ekkada repu ivala eroju ee roju avunu sare vaddu kaadu peru naa mee meeru meeku "
    "dhanyavadalu bagundi entha timings matladandi telugulo lo andi garu cheyali kaavalandi udayam "
    "sayantram madhyahnam raatri ellundi chestara chestaru pampandi pampistara"
)
_ROMAN_TELUGU = frozenset(_ROMAN_TELUGU_WORDS.split())
_ENGLISH_WORDS = (
    "the a an is are i you me my your we please can could would like want need book booking appointment "
    "slot time tomorrow today available availability open hours price cost fee where location address "
    "when what how yes no okay ok thanks thank bye hello hi name doctor service services confirm cancel "
    "morning evening afternoon whatsapp message call person human speak english for at on in to of and "
    "or do does it this that"
)
_ENGLISH = frozenset(_ENGLISH_WORDS.split())


class LanguageResult(TypedDict):
    detected: Literal["te", "en", "unknown"]
    code_switch: bool
    script_telugu: bool
    roman_telugu_hits: int
    english_hits: int


def detect_language(text: str) -> LanguageResult:
    telugu_chars = len(_TELUGU_SCRIPT.findall(text))
    words = _LATIN_WORD.findall(text.lower())
    roman = sum(1 for w in words if w in _ROMAN_TELUGU)
    english = sum(1 for w in words if w in _ENGLISH)
    telugu = telugu_chars > 0 or roman > 0
    detected: Literal["te", "en", "unknown"] = "unknown"
    if telugu:
        detected = "te"
    elif english or words:
        detected = "en"
    return {
        "detected": detected,
        "code_switch": telugu and english > 0,
        "script_telugu": telugu_chars > 0,
        "roman_telugu_hits": roman,
        "english_hits": english,
    }


_WANT_EN = re.compile(r"\b(speak|talk|reply)\s+(in\s+)?english\b|english\s*lo\b|ఇంగ్లీష్")
_WANT_TE = re.compile(r"\b(speak|talk|reply)\s+(in\s+)?telugu\b|telugu\s*lo\b|తెలుగులో")


def requested_language(text: str) -> Literal["te", "en"] | None:
    """Explicit switch requests take priority over detection."""
    t = text.lower()
    if _WANT_EN.search(t):
        return "en"
    if _WANT_TE.search(t):
        return "te"
    return None
