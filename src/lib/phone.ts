/**
 * Normalize to E.164. Defaults to India (+91) for 10-digit national numbers.
 * Returns null for anything that is not a plausible number. Indian mobiles start 6–9;
 * landlines are accepted with their STD code when given with +91.
 */
export function normalizePhone(input: string, defaultCountry = '91'): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!/^[+\d][\d\s\-().]{6,20}$/.test(trimmed)) return null;
  let digits = trimmed.replace(/[^\d]/g, '');
  if (trimmed.startsWith('+')) {
    // already international
  } else if (digits.startsWith('00')) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith('0')) {
    digits = defaultCountry + digits.slice(1);
  } else if (digits.length === 10) {
    digits = defaultCountry + digits;
  }
  if (digits.startsWith('91')) {
    const national = digits.slice(2);
    if (national.length !== 10 || national.startsWith('0')) return null;
  }
  if (digits.length < 8 || digits.length > 15) return null;
  return `+${digits}`;
}

/** Mask all but the last 4 digits for display to roles without contact access. */
export function maskPhone(e164: string | null | undefined): string {
  if (!e164) return '—';
  return `${e164.slice(0, 3)}••••••${e164.slice(-4)}`;
}
