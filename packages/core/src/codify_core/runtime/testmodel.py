"""Deterministic "test model": keyword intents, entity extraction and original reply templates.

It exists so every product flow can be rehearsed and tested without an external model. It is NOT
a language model; production replaces it behind the same engine interface (Phase 11). Date and time
wording matches the ICU output browsers use for en-IN and te-IN, without a runtime ICU dependency.
"""

from __future__ import annotations

import re
from datetime import date, datetime, timedelta
from typing import Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

Intent = Literal[
    "opt_out",
    "human",
    "whatsapp",
    "confirm",
    "deny",
    "book",
    "availability",
    "bye",
    "give_name",
    "silence",
    "question",
]
Loc = Literal["te-IN", "en-IN"]

# Letters (any script) and the Indic / combining-mark ranges Python's \w does not cover.
_L = r"[^\W\d_]"
_LM = r"(?:[^\W\d_]|[\u0300-\u036F\u0900-\u0DFF])"
_NAME_CH = r"(?:[^\W\d_]|[\u0300-\u036F\u0900-\u0DFF]|[.'\-])"


def _any(t: str, patterns: tuple[re.Pattern[str], ...]) -> bool:
    return any(p.search(t) for p in patterns)


_OPT_OUT = tuple(
    re.compile(p)
    for p in (r"\b(do ?n[o']?t|stop|never)\s+call", r"call\s+cheya(k|kk)andi", "కాల్ చేయకండి", r"\bunsubscribe\b")
)
_HUMAN = tuple(
    re.compile(p)
    for p in (
        r"\b(human|real person|a person|manager|staff|someone|receptionist)\b",
        r"\bmanishi",
        "మనిషి",
        r"\bspeak to\b",
    )
)
_WHATSAPP = (re.compile(r"whats\s?app"), re.compile("వాట్సాప్"))
_BOOK = (
    re.compile(r"\b(book|booking|appointment|schedule|reserve)\b"),
    re.compile("అపాయింట్"),
    re.compile("బుక్"),
)
_CONFIRM = (
    re.compile(r"^(yes|yeah|yep|confirm|ok|okay|sure|correct|please do|go ahead)\b"),
    re.compile(r"^(avunu|sare|ok andi)\b"),
    re.compile("^(అవును|సరే|ఓకే)"),
)
_DENY = (
    re.compile(r"^(no|nope|don'?t|not now)\b"),
    re.compile(r"^(vaddu|kaadu|ledu)\b"),
    re.compile("^(వద్దు|కాదు|లేదు)"),
)
# Answers to a readback ("Shall I book it?"). Consent must be a plain yes: a request to wait, a hedge,
# a question or a yes mixed with a no never counts (requirements v1.1 V4; legacy runtime parity).
_PAUSE = (
    re.compile(
        r"\b(wait|hold on|hang on|(one|a) (moment|minute|min|second|sec)|let me (check|think|see|confirm)"
        r"|not yet)\b"
    ),
    re.compile(r"\b(aagandi|aagu|okka nimisham|oka nimisham|konchem aagandi|undandi|kaasepu)\b"),
    re.compile("ఆగండి|ఆగు|ఒక్క నిమిషం|ఒక నిమిషం|ఉండండి|కాసేపు"),
)
_HEDGE = re.compile(
    r"\?|\b(but|actually|instead|change|different|another|maybe|perhaps|not sure|i think|or|kani|kaani|emo)\b"
    r"|కానీ|మార్చ|వేరే|బదులు|ఏమో|లేదా"
)
_NEGATION = re.compile(
    r"\b(no|not|nope|don'?t|do not|never|cancel|stop|vaddu|kaadu|ledu)\b|వద్దు|కాదు|లేదు|రద్దు"
)
_NO_IDIOM = re.compile(r"\bno (problem|worries)\b")
_AFFIRM = re.compile(
    r"\b(book it|go ahead|please do|please book|confirm it|book cheyandi)\b|బుక్ చేయండి|బుక్ చెయ్యండి"
)
_EXPLICIT_NAME = re.compile(r"\b(my name is|name is|naa peru)\b|నా పేరు")
ReadbackReply = Literal["yes", "no", "pause", "unclear"]


def is_pause(raw: str) -> bool:
    """The caller asks the agent to wait ("wait a minute", "ఒక్క నిమిషం ఆగండి")."""
    return _any(raw.lower(), _PAUSE)


def readback_reply(raw: str) -> ReadbackReply:
    """How the caller answered a readback. Only an unambiguous yes is "yes"."""
    t = _NO_IDIOM.sub("", raw.lower()).strip(" ,.!")
    if not t:
        return "unclear"
    if _any(t, _PAUSE):
        return "pause"
    if _any(t, _DENY):
        return "no"
    yes = _any(t, _CONFIRM) or bool(_AFFIRM.search(t))
    no = bool(_NEGATION.search(t))
    if no and not yes:
        return "no"
    if yes and not no and not _HEDGE.search(t):
        return "yes"
    return "unclear"


def explicit_name(raw: str) -> str | None:
    """A name stated outright ("my name is …", "నా పేరు …"). Phrases such as "I'm sure" are not names."""
    return extract_name(raw) if _EXPLICIT_NAME.search(raw.lower()) else None


_GIVE_NAME = (
    re.compile(rf"\b(my name is|i am|i'm|this is)\s+{_L}"),
    re.compile(r"\bnaa peru\b"),
    re.compile("నా పేరు"),
)
_BYE = (
    re.compile(r"\b(bye|goodbye|that'?s all|nothing else)\b"),
    re.compile(r"^(thanks|thank you)\W*$"),
    re.compile("dhanyavadalu"),
    re.compile("ధన్యవాదాలు"),
)
_SLOTS = (re.compile(r"\b(free slots?|open slots?|slots?|availability)\b"), re.compile("ఖాళీ"))
_AVAILABLE = re.compile(r"\bavailable\b")
_WHEN = re.compile(
    r"\b(today|tomorrow|time|slot|appointment|morning|evening|monday|tuesday|wednesday|thursday|friday"
    r"|saturday|sunday)\b"
)


def classify(raw: str) -> Intent:  # noqa: PLR0911 - one return per intent reads best
    t = raw.lower().strip()
    if not t:
        return "silence"
    if _any(t, _OPT_OUT):
        return "opt_out"
    if _any(t, _HUMAN):
        return "human"
    if _any(t, _WHATSAPP):
        return "whatsapp"
    if len(t.split()) > 4 and _any(t, _BOOK):
        return "book"
    if _any(t, _CONFIRM):
        return "confirm"
    if _any(t, _DENY):
        return "deny"
    if _any(t, _GIVE_NAME):
        return "give_name"
    if _any(t, _BYE):
        return "bye"
    if _any(t, _BOOK):
        return "book"
    # "available" alone is not enough ("is parking available?"); it must refer to time or slots.
    if _any(t, _SLOTS) or (_AVAILABLE.search(t) and _WHEN.search(t)):
        return "availability"
    return "question"


_NAME = re.compile(
    rf"\b(?:my name is|i am|i'm|this is|naa peru)\s+({_L}{_NAME_CH}{{1,30}}(?:\s+{_L}{_NAME_CH}{{1,30}})?)",
    re.IGNORECASE,
)
_NAME_TE = re.compile(rf"నా పేరు\s+({_LM}{{2,30}})")
_NAME_TAIL = re.compile(r"\s+(andi|garu|here|speaking)$", re.IGNORECASE)
_BARE = re.compile(rf"^{_LM}{_NAME_CH}{{1,30}}(\s+{_LM}{_NAME_CH}{{1,30}})?$")
_NOT_NAMES = frozenset({"yes", "no", "ok", "okay", "sure", "avunu", "sare", "vaddu", "hello", "hi"})


def extract_name(raw: str) -> str | None:
    m = _NAME.search(raw) or _NAME_TE.search(raw)
    if not m:
        return None
    name = _NAME_TAIL.sub("", m.group(1)).strip()
    return name[:40] if len(name) >= 2 else None


def bare_name(raw: str) -> str | None:
    """Accept a bare name when the agent has just asked for it."""
    t = raw.strip().rstrip(".!")
    if _BARE.match(t) and not re.search(r"[0-9]", t) and t.lower() not in _NOT_NAMES:
        return t[:40]
    return None


_TIME = re.compile(r"\b([0-9]{1,2})(?:[:.]([0-9]{2}))?\s*(am|pm|a\.m\.|p\.m\.)?")
_PM_HINT = re.compile("(pm|p\\.m\\.|evening|afternoon|sayantram|madhyahnam|సాయంత్రం|మధ్యాహ్నం)")
_AM_HINT = re.compile("(am|a\\.m\\.|morning|udayam|ఉదయం)")


def extract_time(raw: str) -> str | None:
    t = raw.lower()
    m = _TIME.search(t)
    if not m:
        return None
    h = int(m.group(1))
    minute = int(m.group(2) or 0)
    if h > 23 or minute > 59:
        return None
    suffix = m.group(3) or ""
    if suffix.startswith("p") or (not suffix and _PM_HINT.search(t)):
        if h < 12:
            h += 12
    elif suffix.startswith("a") or _AM_HINT.search(t):
        if h == 12:
            h = 0
    elif 1 <= h <= 7:
        h += 12  # "at 3" during business hours most plausibly means 3 pm
    return f"{h:02d}:{minute:02d}"


_WEEKDAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")
_TODAY = re.compile(r"\b(today|ivala|ee roju|eroju)\b|ఈరోజు|ఇవాళ|ఈ రోజు")
_DAY_AFTER = re.compile(r"\b(day after tomorrow|ellundi)\b|ఎల్లుండి")
_TOMORROW = re.compile(r"\b(tomorrow|repu)\b|రేపు")
_WEEKDAY_RE = tuple(re.compile(rf"\b{d}\b") for d in _WEEKDAYS)


def zone(name: str) -> ZoneInfo:
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        return ZoneInfo("Asia/Kolkata")


def extract_date(raw: str, now: datetime, tz: str) -> str | None:
    """Resolve a relative day to YYYY-MM-DD in the business time zone."""
    t = raw.lower()
    today = now.astimezone(zone(tz)).date()

    def plus(n: int) -> str:
        return (today + timedelta(days=n)).isoformat()

    if _TODAY.search(t):
        return plus(0)
    if _DAY_AFTER.search(t):
        return plus(2)
    if _TOMORROW.search(t):
        return plus(1)
    for i, pattern in enumerate(_WEEKDAY_RE):
        if pattern.search(t):
            return plus((i - today.weekday()) % 7 or 7)
    return None


_EN_DAYS = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
_EN_MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sept", "Oct", "Nov", "Dec")
_TE_DAYS = ("సోమ", "మంగళ", "బుధ", "గురు", "శుక్ర", "శని", "ఆది")
_TE_MONTHS = ("జన", "ఫిబ్ర", "మార్చి", "ఏప్రి", "మే", "జూన్", "జులై", "ఆగ", "సెప్టెం", "అక్టో", "నవం", "డిసెం")


def format_date(iso: str, loc: Loc) -> str:
    d = date.fromisoformat(iso)
    if loc == "te-IN":
        return f"{d.day} {_TE_MONTHS[d.month - 1]}, {_TE_DAYS[d.weekday()]}"
    return f"{_EN_DAYS[d.weekday()]}, {d.day} {_EN_MONTHS[d.month - 1]}"


def format_time(hhmm: str, loc: Loc) -> str:
    h, m = (int(x) for x in hhmm.split(":"))
    suffix = ("PM" if h >= 12 else "AM") if loc == "te-IN" else ("pm" if h >= 12 else "am")
    return f"{h % 12 or 12}:{m:02d} {suffix}"


def list_join(items: list[str], loc: Loc) -> str:
    word = "లేదా" if loc == "te-IN" else "or"
    if len(items) <= 1:
        return "".join(items)
    return f"{', '.join(items[:-1])} {word} {items[-1]}"


TEMPLATES: dict[str, dict[Loc, str]] = {
    "unknown": {
        "en-IN": "I don't have verified information about that. I can take a message so the team can call "
        "you back. Would you like that?",
        "te-IN": "క్షమించండి, దాని గురించి నా దగ్గర ధృవీకరించిన సమాచారం లేదు. టీమ్ మీకు తిరిగి కాల్ చేసేలా మెసేజ్ తీసుకోనా?",
    },
    "unknown_no_message": {
        "en-IN": "I don't have verified information about that. Please call back during business hours to "
        "speak with the team.",
        "te-IN": "క్షమించండి, దాని గురించి నా దగ్గర ధృవీకరించిన సమాచారం లేదు. దయచేసి పని వేళల్లో టీమ్‌తో మాట్లాడండి.",
    },
    "ask_day": {"en-IN": "Which day would you like the appointment?", "te-IN": "ఏ రోజు అపాయింట్‌మెంట్ కావాలి?"},
    "offer_slots": {
        "en-IN": "On {date}, open times are {list}. Which time suits you?",
        "te-IN": "{date} న ఖాళీ సమయాలు: {list}. మీకు ఏ సమయం సరిపోతుంది?",
    },
    "no_slots": {
        "en-IN": "There are no open times on {date}. Would another day work?",
        "te-IN": "{date} న ఖాళీ సమయాలు లేవు. వేరే రోజు చూడమంటారా?",
    },
    "slot_taken": {
        "en-IN": "{time} isn't open on {date}. Open times are {list}.",
        "te-IN": "{date} న {time} ఖాళీ లేదు. ఖాళీ సమయాలు: {list}.",
    },
    "ask_name": {"en-IN": "May I have your name for the booking?", "te-IN": "బుకింగ్ కోసం మీ పేరు చెప్తారా?"},
    "confirm_booking": {
        "en-IN": "To confirm: an appointment on {date} at {time} for {name}. Shall I book it?",
        "te-IN": "నిర్ధారణ కోసం: {date} న {time} కి {name} పేరు మీద అపాయింట్‌మెంట్. బుక్ చేయమంటారా?",
    },
    "booked": {
        "en-IN": "Done. Your appointment is booked for {date} at {time}. Reference {ref}.",
        "te-IN": "అయిపోయింది. మీ అపాయింట్‌మెంట్ {date} న {time} కి బుక్ అయింది. రిఫరెన్స్ {ref}.",
    },
    "book_failed": {
        "en-IN": "I couldn't complete the booking, so nothing is confirmed. I can take a message for the "
        "team. Would you like that?",
        "te-IN": "బుకింగ్ పూర్తి కాలేదు, అందుకే ఏదీ నిర్ధారించలేదు. టీమ్ కోసం మెసేజ్ తీసుకోనా?",
    },
    "book_denied": {
        "en-IN": "I can't book that slot ({reason}), so nothing is confirmed. "
        "Would you like a different time?",
        "te-IN": "ఆ సమయం బుక్ చేయలేను ({reason}), అందుకే ఏదీ నిర్ధారించలేదు. వేరే సమయం చూడమంటారా?",
    },
    "book_unknown": {
        "en-IN": "I didn't receive a confirmation from the calendar, so I can't confirm this booking. The "
        "team will check and call you back.",
        "te-IN": "క్యాలెండర్ నుండి నిర్ధారణ రాలేదు, అందుకే ఈ బుకింగ్‌ను నేను నిర్ధారించలేను. టీమ్ చెక్ చేసి మీకు తిరిగి కాల్ చేస్తారు.",
    },
    "availability_failed": {
        "en-IN": "I can't check availability right now, so I can't offer or confirm a time. I can take a "
        "message for the team. Would you like that?",
        "te-IN": "ప్రస్తుతం ఖాళీ సమయాలు చూడలేకపోతున్నాను, అందుకే సమయం ఇవ్వలేను లేదా నిర్ధారించలేను. టీమ్ కోసం మెసేజ్ తీసుకోనా?",
    },
    "booking_unavailable": {
        "en-IN": "I can't book appointments on this line right now. I can take a message so the team can "
        "call you back. Would you like that?",
        "te-IN": "ఈ లైన్‌లో ఇప్పుడు అపాయింట్‌మెంట్ బుక్ చేయలేను. టీమ్ మీకు కాల్ చేసేలా మెసేజ్ తీసుకోనా?",
    },
    "whatsapp_unavailable": {
        "en-IN": "I'm not able to send WhatsApp messages from here, so I won't promise one.",
        "te-IN": "ఇక్కడి నుండి వాట్సాప్ మెసేజ్ పంపలేను, అందుకే పంపుతానని చెప్పలేను.",
    },
    "note_reference": {
        "en-IN": "Please note your reference {ref}.",
        "te-IN": "దయచేసి మీ రిఫరెన్స్ {ref} గుర్తుంచుకోండి.",
    },
    "not_booked": {
        "en-IN": "Okay, I haven't booked anything. Is there anything else?",
        "te-IN": "సరే, ఏదీ బుక్ చేయలేదు. ఇంకేమైనా సహాయం కావాలా?",
    },
    "hold_booking": {
        "en-IN": "Sure, take your time. Nothing is booked yet. When you're ready, shall I book {date} at "
        "{time} for {name}?",
        "te-IN": "సరే, నిదానంగా చెప్పండి. ఇంకా ఏదీ బుక్ చేయలేదు. మీరు సిద్ధమైనప్పుడు, "
        "{date} న {time} కి {name} పేరు మీద బుక్ చేయమంటారా?",
    },
    "confirm_again": {
        "en-IN": "I want to be sure before booking anything: {date} at {time} for {name}. Shall I book it? "
        "Please say yes or no.",
        "te-IN": "బుక్ చేసే ముందు నిర్ధారించుకోవాలి: {date} న {time} కి {name} పేరు మీద. "
        "బుక్ చేయమంటారా? దయచేసి అవును లేదా వద్దు అని చెప్పండి.",
    },
    "hold_message": {
        "en-IN": "Sure, take your time. Shall I take a message so the team can call you back?",
        "te-IN": "సరే, నిదానంగా చెప్పండి. టీమ్ మీకు తిరిగి కాల్ చేసేలా మెసేజ్ తీసుకోనా?",
    },
    "message_again": {
        "en-IN": "Just to be sure: shall I take a message so the team can call you back? "
        "Please say yes or no.",
        "te-IN": "నిర్ధారణ కోసం: టీమ్ మీకు తిరిగి కాల్ చేసేలా మెసేజ్ తీసుకోనా? దయచేసి అవును లేదా వద్దు అని చెప్పండి.",
    },
    "message_taken": {
        "en-IN": "I've noted your request. The team will call you back during business hours.",
        "te-IN": "మీ అభ్యర్థనను నమోదు చేశాను. టీమ్ పని వేళల్లో మీకు తిరిగి కాల్ చేస్తారు.",
    },
    "message_failed": {
        "en-IN": "I couldn't save your message, so please call back during business hours.",
        "te-IN": "మీ మెసేజ్ సేవ్ కాలేదు, దయచేసి పని వేళల్లో మళ్లీ కాల్ చేయండి.",
    },
    "human_offer": {
        "en-IN": "I can't transfer you right now, but I can ask a team member to call you back. Shall I do "
        "that?",
        "te-IN": "ఇప్పుడు కనెక్ట్ చేయలేను, కానీ టీమ్ సభ్యులు మీకు తిరిగి కాల్ చేసేలా చేయగలను. చేయమంటారా?",
    },
    "opt_out": {
        "en-IN": "Understood. We won't call you again. Goodbye.",
        "te-IN": "అర్థమైంది. మేము మీకు మళ్లీ కాల్ చేయము. నమస్కారం.",
    },
    "bye": {"en-IN": "Thank you for calling. Goodbye.", "te-IN": "కాల్ చేసినందుకు ధన్యవాదాలు. నమస్కారం."},
    "silence": {"en-IN": "Are you still there?", "te-IN": "మీరు లైన్‌లో ఉన్నారా?"},
    "silence_end": {
        "en-IN": "I'll end the call now. Please call again anytime.",
        "te-IN": "ఇప్పుడు కాల్ ముగిస్తున్నాను. ఎప్పుడైనా మళ్లీ కాల్ చేయండి.",
    },
    "anything_else": {"en-IN": "Is there anything else I can help with?", "te-IN": "ఇంకేమైనా సహాయం కావాలా?"},
    "max_duration": {
        "en-IN": "We've reached the time limit for this call. The team can call you back if needed. Goodbye.",
        "te-IN": "ఈ కాల్ సమయ పరిమితి ముగిసింది. అవసరమైతే టీమ్ మీకు తిరిగి కాల్ చేస్తారు. నమస్కారం.",
    },
    "welcome_back": {"en-IN": "Welcome back{name}.", "te-IN": "మళ్లీ కాల్ చేసినందుకు ధన్యవాదాలు{name}."},
    "interrupted": {"en-IN": "Sorry, go ahead.", "te-IN": "క్షమించండి, చెప్పండి."},
}

_SLOT = re.compile(r"\{(\w+)\}")


def say(key: str, loc: Loc, **values: str) -> str:
    return _SLOT.sub(lambda m: values.get(m.group(1), ""), TEMPLATES[key][loc])
