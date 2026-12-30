import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listMemberships, resolveSession } from '../domain/auth.ts';
import type { Ctx } from '../domain/context.ts';
import { randomToken, safeEqual } from '../lib/crypto.ts';
import { cookie, csrfFor, PRE_COOKIE, SESSION_COOKIE } from './cookies.ts';
import { AppError } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { log } from '../lib/log.ts';
import { tokensCss } from '../theme/tokens.ts';
import { registerApi } from './api.ts';
import { parseNested } from './forms.ts';
import { registerPages, renderErrorPage } from './pages.ts';
import { RateLimiter } from './ratelimit.ts';
import { jsonRes, Router, type Req, type Res } from './router.ts';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'public');
const MAX_BODY = 1024 * 1024;

const STATIC: Record<string, { type: string; body: () => string | Buffer }> = {
  '/assets/tokens.css': { type: 'text/css; charset=utf-8', body: () => tokensCss() },
  '/assets/app.css': {
    type: 'text/css; charset=utf-8',
    body: () => readFileSync(join(PUBLIC_DIR, 'app.css')),
  },
  '/assets/app.js': {
    type: 'text/javascript; charset=utf-8',
    body: () => readFileSync(join(PUBLIC_DIR, 'app.js')),
  },
  '/assets/favicon.svg': {
    type: 'image/svg+xml',
    body: () => readFileSync(join(PUBLIC_DIR, 'favicon.svg')),
  },
};

const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'; object-src 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'cross-origin-opener-policy': 'same-origin',
};

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new AppError(413, 'payload_too_large', 'Request body is too large.');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface AppServer {
  server: Server;
  router: Router;
  memberships: (userId: string) => Array<{ org_id: string; name: string; role: string }>;
}

export function createAppServer(ctx: Ctx): AppServer {
  const router = new Router();
  registerApi(router);
  registerPages(router);
  const authLimiter = new RateLimiter(20, 60_000);
  const webhookLimiter = new RateLimiter(300, 60_000);
  const writeLimiter = new RateLimiter(240, 60_000);

  const handle = async (raw: IncomingMessage, out: ServerResponse): Promise<void> => {
    const requestId = newId();
    const started = Date.now();
    const url = new URL(raw.url ?? '/', 'http://localhost');
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
    const method = (raw.method ?? 'GET').toUpperCase();
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(raw.headers))
      headers[k] = Array.isArray(v) ? v.join(', ') : v;
    const isApi = path.startsWith('/api/');
    let res: Res;
    const extraCookies: string[] = [];
    const send = (r: Res) => {
      const h: Record<string, string | string[]> = {
        ...SECURITY_HEADERS,
        'x-request-id': requestId,
        ...r.headers,
      };
      if (
        path.startsWith('/app') ||
        path.startsWith('/api') ||
        path === '/onboarding' ||
        path === '/login'
      )
        h['cache-control'] = 'no-store';
      const setCookie = ([] as string[]).concat(
        (h['set-cookie'] as string[] | string | undefined) ?? [],
        extraCookies,
      );
      if (setCookie.length) h['set-cookie'] = setCookie;
      out.writeHead(r.status, h);
      out.end(method === 'HEAD' ? undefined : r.body);
      log('info', 'request', {
        method,
        path: path.replace(/[0-9a-f-]{36}/g, ':id'),
        status: r.status,
        ms: Date.now() - started,
        requestId,
      });
    };
    try {
      if (method === 'GET' && STATIC[path]) {
        const s = STATIC[path];
        return send({
          status: 200,
          headers: { 'content-type': s.type, 'cache-control': 'public, max-age=300' },
          body: s.body(),
        });
      }
      if (path === '/healthz') return send(jsonRes({ ok: true }));
      if (path === '/readyz') {
        ctx.db.get('SELECT 1');
        return send(jsonRes({ ok: true, db: 'ok', mode: 'simulation' }));
      }
      const matched = router.match(method, path);
      if (matched === null) throw new AppError(404, 'not_found', 'Not found.');
      if (matched === 'method')
        throw new AppError(405, 'method_not_allowed', 'Method not allowed.');

      const rawBody = method === 'GET' || method === 'HEAD' ? '' : await readBody(raw);
      const ctype = headers['content-type'] ?? '';
      let body: Record<string, unknown> = {};
      if (rawBody && ctype.includes('application/json')) {
        try {
          const parsed: unknown = JSON.parse(rawBody);
          body =
            parsed && typeof parsed === 'object' && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>)
              : {};
        } catch {
          throw new AppError(400, 'bad_json', 'Request body is not valid JSON.');
        }
      } else if (rawBody && ctype.includes('application/x-www-form-urlencoded'))
        body = parseNested(new URLSearchParams(rawBody));

      const cookies = parseCookies(headers.cookie);
      const auth = resolveSession(ctx, cookies[SESSION_COOKIE]);
      let pre = cookies[PRE_COOKIE];
      if (!auth && !pre) {
        pre = randomToken(16);
        extraCookies.push(cookie(ctx, PRE_COOKIE, pre, 60 * 60 * 2));
      }
      const csrfToken = csrfFor(ctx, auth ? auth.csrfSecret : pre);
      const ip = (raw.socket.remoteAddress ?? 'unknown').replace(/^::ffff:/, '');
      const req: Req = {
        raw,
        method,
        path,
        query: url.searchParams,
        params: matched.params,
        headers,
        cookies,
        rawBody,
        body,
        isApi,
        wantsJson: isApi || (headers.accept ?? '').includes('application/json'),
        requestId,
        ip,
        auth,
        csrfToken,
      };

      const selfAuthenticated =
        path.startsWith('/api/webhooks/') || path.startsWith('/api/internal/');
      if (method !== 'GET' && method !== 'HEAD') {
        if (selfAuthenticated) {
          if (!webhookLimiter.allow(`${ip}:${path}`))
            throw new AppError(429, 'rate_limited', 'Too many requests.');
        } else {
          const origin = headers.origin;
          if (origin && headers.host && new URL(origin).host !== headers.host)
            throw new AppError(403, 'bad_origin', 'Cross-site request blocked.');
          const sent =
            headers['x-csrf-token'] ?? (typeof body._csrf === 'string' ? body._csrf : '');
          if (!sent || !safeEqual(String(sent), csrfToken))
            throw new AppError(
              403,
              'csrf_failed',
              'Your session form expired. Reload the page and try again.',
            );
          const authPath = ['/login', '/signup', '/forgot-password', '/reset-password'].includes(
            path,
          );
          if (authPath && !authLimiter.allow(`${ip}:${path}`))
            throw new AppError(
              429,
              'rate_limited',
              'Too many attempts. Wait a minute and try again.',
            );
          if (auth && !writeLimiter.allow(auth.userId))
            throw new AppError(429, 'rate_limited', 'Too many requests. Slow down.');
        }
      }
      res = await matched.handler(ctx, req);
      return send(res);
    } catch (e) {
      const err =
        e instanceof AppError
          ? e
          : (log('error', 'unhandled_error', {
              requestId,
              error: e instanceof Error ? e.message : String(e),
              stack: e instanceof Error ? e.stack?.split('\n').slice(0, 4).join(' | ') : '',
            }),
            new AppError(
              500,
              'internal_error',
              'Something went wrong on our side. Nothing was changed by this request unless stated.',
            ));
      const wantsJson = isApi || (headers.accept ?? '').includes('application/json');
      if (wantsJson) {
        return send(
          jsonRes(
            {
              error: {
                code: err.code,
                message: err.message,
                fields: err.fields,
                details: err.details,
                request_id: requestId,
              },
            },
            err.status,
            err.status === 429 ? { 'retry-after': '60' } : {},
          ),
        );
      }
      return send({
        status: err.status,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: renderErrorPage(err, requestId),
      });
    }
  };

  const server = createHttpServer((rq, rs) => {
    handle(rq, rs).catch((e) => {
      log('error', 'response_failed', { error: e instanceof Error ? e.message : String(e) });
      if (!rs.headersSent) rs.writeHead(500);
      rs.end();
    });
  });
  return { server, router, memberships: (u) => listMemberships(ctx, u) };
}
