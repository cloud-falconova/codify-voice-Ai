import type { IncomingMessage } from 'node:http';
import type { AuthState } from '../domain/auth.ts';
import type { KeyPrincipal } from '../domain/apikeys.ts';
import type { Actor, Ctx } from '../domain/context.ts';

export interface Req {
  raw: IncomingMessage;
  method: string;
  path: string;
  query: URLSearchParams;
  params: Record<string, string>;
  headers: Record<string, string | undefined>;
  cookies: Record<string, string>;
  rawBody: string;
  body: Record<string, unknown>;
  isApi: boolean;
  wantsJson: boolean;
  requestId: string;
  ip: string;
  auth: AuthState | null;
  /** Set when the request authenticated with a developer API key instead of a session. */
  apiKey: KeyPrincipal | null;
  csrfToken: string;
}

export interface Res {
  status: number;
  headers: Record<string, string | string[]>;
  body: string | Buffer;
}

export type Handler = (ctx: Ctx, req: Req) => Promise<Res> | Res;

interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
}

export class Router {
  private routes: Route[] = [];

  add(method: string, path: string, handler: Handler): void {
    const keys: string[] = [];
    const pattern = new RegExp(
      '^' +
        path.replace(/:([a-zA-Z]+)/g, (_, k: string) => {
          keys.push(k);
          return '([^/]+)';
        }) +
        '/?$',
    );
    this.routes.push({ method, pattern, keys, handler });
  }

  get(p: string, h: Handler) {
    this.add('GET', p, h);
  }
  post(p: string, h: Handler) {
    this.add('POST', p, h);
  }
  patch(p: string, h: Handler) {
    this.add('PATCH', p, h);
  }
  delete(p: string, h: Handler) {
    this.add('DELETE', p, h);
  }

  match(
    method: string,
    path: string,
  ): { handler: Handler; params: Record<string, string> } | 'method' | null {
    let pathMatched = false;
    for (const r of this.routes) {
      const m = r.pattern.exec(path);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method && !(method === 'HEAD' && r.method === 'GET')) continue;
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => {
        params[k] = decodeURIComponent(m[i + 1]);
      });
      return { handler: r.handler, params };
    }
    return pathMatched ? 'method' : null;
  }
}

export const html = (body: string, status = 200, headers: Res['headers'] = {}): Res => ({
  status,
  headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
  body,
});
export const jsonRes = (data: unknown, status = 200, headers: Res['headers'] = {}): Res => ({
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  body: JSON.stringify(data),
});
export const redirect = (location: string, headers: Res['headers'] = {}): Res => ({
  status: 303,
  headers: { location, ...headers },
  body: '',
});

export function actorOf(req: Req): Actor {
  if (req.apiKey) return req.apiKey.actor;
  const a = req.auth!;
  return { userId: a.userId, orgId: a.orgId!, role: a.role!, source: req.isApi ? 'api' : 'web' };
}
