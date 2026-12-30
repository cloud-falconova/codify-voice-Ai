export interface ServiceCheck {
  name: string;
  state: 'ok' | 'degraded' | 'unknown';
  detail: string;
}

/** Server-side readiness lookup. Never exposes internal URLs or error bodies to the page. */
export async function apiReadiness(baseUrl: string | undefined): Promise<ServiceCheck> {
  if (!baseUrl)
    return { name: 'API', state: 'unknown', detail: 'Not configured in this environment' };
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/readyz`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(2000),
    });
    return res.ok
      ? { name: 'API', state: 'ok', detail: 'Database, migrations, tenant role and queue ready' }
      : { name: 'API', state: 'degraded', detail: 'Not ready' };
  } catch {
    return { name: 'API', state: 'degraded', detail: 'Unreachable' };
  }
}
