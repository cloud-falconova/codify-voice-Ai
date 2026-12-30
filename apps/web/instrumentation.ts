/**
 * Startup checks for the web server (runs once per server process).
 * In production the BFF must know how many trusted proxies sit in front of it; otherwise it cannot
 * forward real client addresses and every browser request would share the API's fallback bucket.
 */
export function register(): void {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.CODIFY_ENV !== 'production') return;
  const hops = Number.parseInt(process.env.CODIFY_TRUSTED_PROXY_HOPS ?? '0', 10);
  const missing = [
    !process.env.CODIFY_WEB_SESSION_KEY && 'CODIFY_WEB_SESSION_KEY',
    !process.env.CODIFY_BFF_SHARED_SECRET && 'CODIFY_BFF_SHARED_SECRET',
    !process.env.CODIFY_API_URL && 'CODIFY_API_URL',
    !(hops >= 1) && 'CODIFY_TRUSTED_PROXY_HOPS (>= 1)',
  ].filter(Boolean);
  if (missing.length) {
    throw new Error(`Refusing to start in production without: ${missing.join(', ')}`);
  }
}
