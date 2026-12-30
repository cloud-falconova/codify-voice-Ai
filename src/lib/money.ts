/** All money is integer paise. Never use floats for amounts. */
export function assertPaise(value: number): number {
  if (!Number.isSafeInteger(value)) throw new Error(`Invalid paise amount: ${value}`);
  return value;
}

/** Format paise as Indian rupees, e.g. 123456 → "₹1,234.56". Negative values keep their sign. */
export function formatInr(paise: number): string {
  assertPaise(paise);
  const sign = paise < 0 ? '−' : '';
  const abs = Math.abs(paise);
  const rupees = Math.floor(abs / 100);
  const rem = abs % 100;
  const grouped = new Intl.NumberFormat('en-IN').format(rupees);
  return `${sign}₹${grouped}.${String(rem).padStart(2, '0')}`;
}

/** Round a duration up to the billing increment. 0s stays 0. */
export function billableSeconds(durationSec: number, incrementSec: number): number {
  if (!Number.isInteger(durationSec) || durationSec < 0) throw new Error('durationSec must be ≥ 0');
  if (!Number.isInteger(incrementSec) || incrementSec <= 0)
    throw new Error('increment must be > 0');
  return Math.ceil(durationSec / incrementSec) * incrementSec;
}

/**
 * Charge for a connected call. Rate is paise per minute; result is rounded UP to the
 * next whole paisa so the customer-facing rounding rule is explicit and deterministic.
 */
export function callChargePaise(
  durationSec: number,
  paisePerMin: number,
  incrementSec: number,
): number {
  const secs = billableSeconds(durationSec, incrementSec);
  return Math.ceil((secs * paisePerMin) / 60);
}
