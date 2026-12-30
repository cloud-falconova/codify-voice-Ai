/**
 * Deterministic language detection for Telugu / English and code-switching (Tenglish).
 * This is a heuristic for the simulator and test model, not a production ASR language ID.
 */
const TELUGU_SCRIPT = /[\u0C00-\u0C7F]/g;
const ROMAN_TELUGU = new Set(
  (
    'naaku naku kavali kaavali undi unda unnaya ledu levu cheyandi cheyyandi cheppandi chepandi enti emiti ela ' +
    'eppudu ekkada repu ivala eroju ee roju avunu sare vaddu kaadu peru naa mee meeru meeku dhanyavadalu ' +
    'bagundi entha timings matladandi telugulo lo andi garu cheyali kaavalandi udayam sayantram madhyahnam ' +
    'raatri ellundi chestara chestaru pampandi pampistara'
  ).split(' '),
);
const ENGLISH = new Set(
  (
    'the a an is are i you me my your we please can could would like want need book booking appointment slot ' +
    'time tomorrow today available availability open hours price cost fee where location address when what how ' +
    'yes no okay ok thanks thank bye hello hi name doctor service services confirm cancel morning evening ' +
    'afternoon whatsapp message call person human speak english for at on in to of and or do does is it this that'
  ).split(' '),
);

export interface LanguageResult {
  /** Dominant language detected in the utterance. */
  detected: 'te' | 'en' | 'unknown';
  codeSwitch: boolean;
  scriptTelugu: boolean;
  romanTeluguHits: number;
  englishHits: number;
}

export function detectLanguage(text: string): LanguageResult {
  const teluguChars = (text.match(TELUGU_SCRIPT) ?? []).length;
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  const romanHits = words.filter((w) => ROMAN_TELUGU.has(w)).length;
  const englishHits = words.filter((w) => ENGLISH.has(w)).length;
  const telugu = teluguChars > 0 || romanHits > 0;
  const english = englishHits > 0;
  let detected: LanguageResult['detected'] = 'unknown';
  if (telugu) detected = 'te';
  else if (english || words.length > 0) detected = 'en';
  return {
    detected,
    codeSwitch: telugu && english,
    scriptTelugu: teluguChars > 0,
    romanTeluguHits: romanHits,
    englishHits,
  };
}

/** Explicit language switch requests take priority over detection. */
export function requestedLanguage(text: string): 'te' | 'en' | null {
  const t = text.toLowerCase();
  if (/\b(speak|talk|reply)\s+(in\s+)?english\b|english\s*lo\b|ఇంగ్లీష్/.test(t)) return 'en';
  if (/\b(speak|talk|reply)\s+(in\s+)?telugu\b|telugu\s*lo\b|తెలుగులో/.test(t)) return 'te';
  return null;
}
