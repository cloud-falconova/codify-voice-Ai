import { hmac } from '../lib/crypto.ts';

/** Provider-neutral telephony interface. FakeTelephony is the only implementation in P0. */
export interface DialResult {
  externalKey: string;
  outcome: 'answered' | 'no_answer' | 'busy' | 'failed';
}

export interface TelephonyAdapter {
  readonly provider: string;
  readonly simulated: boolean;
  /** Idempotent: the same key returns the same call, never dials twice. */
  dial(idempotencyKey: string, from: string, to: string): Promise<DialResult>;
  lookup(idempotencyKey: string): Promise<DialResult | null>;
  sign(secret: string, timestamp: string, body: string): string;
}

/**
 * Deterministic fake. Outcome is derived from the destination's last digit so tests can
 * exercise every branch: …0 → no_answer, …9 → busy, …8 → failed, else answered.
 * It makes no network calls.
 */
export class FakeTelephony implements TelephonyAdapter {
  readonly provider = 'fake';
  readonly simulated = true;
  private calls = new Map<string, DialResult>();
  private seq = 0;
  dialCount = 0;

  async dial(idempotencyKey: string, _from: string, to: string): Promise<DialResult> {
    const existing = this.calls.get(idempotencyKey);
    if (existing) return existing;
    this.dialCount++;
    const last = to.slice(-1);
    const outcome: DialResult['outcome'] =
      last === '0' ? 'no_answer' : last === '9' ? 'busy' : last === '8' ? 'failed' : 'answered';
    const result = { externalKey: `SIM-OUT-${++this.seq}-${idempotencyKey.slice(0, 8)}`, outcome };
    this.calls.set(idempotencyKey, result);
    return result;
  }

  async lookup(idempotencyKey: string): Promise<DialResult | null> {
    return this.calls.get(idempotencyKey) ?? null;
  }

  sign(secret: string, timestamp: string, body: string): string {
    return hmac(secret, `${timestamp}.${body}`);
  }
}
