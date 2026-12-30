import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export interface WebhookResponse {
  status: number;
}

/** Outbound HTTP for webhook delivery. Real network egress lives only here. */
export interface WebhookTransport {
  post(
    url: string,
    headers: Record<string, string>,
    body: string,
    timeoutMs: number,
  ): Promise<WebhookResponse>;
}

const PRIVATE_V4 = [
  /^10\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^0\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
];

export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) return PRIVATE_V4.some((r) => r.test(ip));
  const v = ip.toLowerCase();
  return (
    v === '::1' ||
    v === '::' ||
    v.startsWith('fc') ||
    v.startsWith('fd') ||
    v.startsWith('fe80') ||
    v.startsWith('::ffff:127.') ||
    v.startsWith('::ffff:10.') ||
    v.startsWith('::ffff:192.168.')
  );
}

export interface EgressPolicy {
  allowInsecureHttp: boolean;
  allowPrivateNetworks: boolean;
}

/** SSRF guard: https only (unless allowed), no credentials in URL, no private/loopback targets. */
export async function checkEgressUrl(raw: string, policy: EgressPolicy): Promise<string | null> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'URL is not valid.';
  }
  if (u.protocol !== 'https:' && !(policy.allowInsecureHttp && u.protocol === 'http:'))
    return 'Use an https:// URL.';
  if (u.username || u.password) return 'Do not put credentials in the URL.';
  if (raw.length > 500) return 'URL is too long.';
  if (policy.allowPrivateNetworks) return null;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal'))
    return 'Private or local hosts are not allowed.';
  const addrs = isIP(host)
    ? [host]
    : (await lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
  if (addrs.length === 0) return 'Host could not be resolved.';
  if (addrs.some(isPrivateAddress)) return 'Private or local network addresses are not allowed.';
  return null;
}

export class FetchTransport implements WebhookTransport {
  async post(
    url: string,
    headers: Record<string, string>,
    body: string,
    timeoutMs: number,
  ): Promise<WebhookResponse> {
    const r = await fetch(url, {
      method: 'POST',
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    await r.arrayBuffer().catch(() => undefined);
    return { status: r.status };
  }
}
