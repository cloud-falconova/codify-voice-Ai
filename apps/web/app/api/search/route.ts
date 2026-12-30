import { cookies } from 'next/headers';
import { call, type Schemas } from '@/server/api';
import { SESSION_COOKIE, parseSession } from '@/server/session';

export const dynamic = 'force-dynamic';

/**
 * BFF search endpoint for the command palette. Same-origin GET with the HttpOnly session cookie;
 * the API applies workspace and role scoping. Responses are never cached.
 */
export async function GET(request: Request): Promise<Response> {
  const s = parseSession((await cookies()).get(SESSION_COOKIE)?.value);
  const headers = { 'cache-control': 'no-store', 'content-type': 'application/json' };
  if (!s || s.exp < Date.now()) {
    return new Response(JSON.stringify({ error: 'unauthenticated' }), { status: 401, headers });
  }
  const q = (new URL(request.url).searchParams.get('q') ?? '').trim().slice(0, 80);
  if (q.length < 2) return new Response(JSON.stringify({ results: [] }), { status: 200, headers });
  const r = await call<Schemas['SearchResultOut'][]>(
    'GET',
    `/v1/workspace/search?q=${encodeURIComponent(q)}`,
    { token: s.at },
  );
  if (!r.ok) {
    return new Response(JSON.stringify({ error: r.error.code }), { status: r.status, headers });
  }
  return new Response(JSON.stringify({ results: r.data }), { status: 200, headers });
}
