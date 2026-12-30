/**
 * The browser's address, taken from X-Forwarded-For only as far as our own proxies vouch for it.
 * With CODIFY_TRUSTED_PROXY_HOPS = N, the N-th entry from the right is the address the outermost
 * trusted proxy saw; anything to its left was written by the client and is ignored. With 0 (the
 * default) no address is forwarded and the API applies per-account limits only.
 */
export function clientIpFrom(xff: string | null, hops: number): string | undefined {
  if (!xff || hops < 1) return undefined;
  const parts = xff
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  const ip = parts[parts.length - hops];
  return ip && /^[0-9a-fA-F:.]{2,45}$/.test(ip) ? ip : undefined;
}
