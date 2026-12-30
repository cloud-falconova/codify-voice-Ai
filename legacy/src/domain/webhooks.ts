import { checkEgressUrl } from '../adapters/webhookTransport.ts';
import { json } from '../db/db.ts';
import { addSeconds } from '../lib/clock.ts';
import { hmac } from '../lib/crypto.ts';
import { badRequest, conflict, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { log } from '../lib/log.ts';
import { arrayOf, bool, int, obj, oneOf, parse, str } from '../lib/validate.ts';
import { audit } from './audit.ts';
import type { Actor, Ctx } from './context.ts';
import { nowIso } from './context.ts';
import { EVENT_TYPES, emitEvent } from './events.ts';
import { require } from './rbac.ts';
import { generateSigningSecret, maskedSecret, readSecret, storeSecret } from './secrets.ts';

export interface SubscriptionRow {
  id: string;
  url: string;
  description: string | null;
  events_json: string;
  agent_id: string | null;
  include_transcript: number;
  secret_ref: string;
  status: 'active' | 'paused' | 'disabled';
  max_attempts: number;
  created_at: string;
  updated_at: string;
}

export const subscriptionSchema = obj({
  url: str({ min: 8, max: 500 }),
  description: str({ max: 120, optional: true }),
  events: arrayOf(oneOf(['*', ...EVENT_TYPES] as const), { max: 20 }),
  agentId: str({ max: 64, optional: true }),
  includeTranscript: bool({ optional: true }),
  maxAttempts: int({ min: 1, max: 12, optional: true }),
});

const policy = (ctx: Ctx) => ({
  allowInsecureHttp: ctx.config.allowInsecureEgress,
  allowPrivateNetworks: ctx.config.allowPrivateEgress,
});

/** Create a subscription. Transcripts are excluded by default (least disclosure). */
export async function createSubscription(
  ctx: Ctx,
  actor: Actor,
  input: unknown,
): Promise<{ id: string; secret: string }> {
  require(actor, 'developers.manage');
  const d = parse(subscriptionSchema, input);
  if (d.events.length === 0)
    throw badRequest('Pick at least one event.', { events: 'Pick at least one event.' });
  const urlProblem = await checkEgressUrl(d.url, policy(ctx));
  if (urlProblem) throw badRequest(urlProblem, { url: urlProblem });
  if (
    d.agentId &&
    !ctx.db.get('SELECT 1 FROM agents WHERE org_id = ? AND id = ?', actor.orgId, d.agentId)
  )
    throw notFound();
  const secret = generateSigningSecret();
  const id = newId();
  ctx.db.run(
    `INSERT INTO webhook_subscriptions (id, org_id, url, description, events_json, agent_id, include_transcript, secret_ref, status, max_attempts, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
    id,
    actor.orgId,
    d.url,
    d.description ?? null,
    JSON.stringify(d.events),
    d.agentId || null,
    d.includeTranscript ? 1 : 0,
    storeSecret(ctx, actor.orgId, secret),
    d.maxAttempts ?? 8,
    actor.userId,
    nowIso(ctx),
    nowIso(ctx),
  );
  audit(
    ctx,
    actor,
    'webhook.created',
    { type: 'webhook_subscription', id },
    { metadata: { events: d.events, includeTranscript: !!d.includeTranscript } },
  );
  return { id, secret };
}

export function listSubscriptions(
  ctx: Ctx,
  actor: Actor,
): Array<
  SubscriptionRow & {
    secretMasked: string;
    health: { succeeded: number; failed: number; dead: number; pending: number };
  }
> {
  require(actor, 'developers.read');
  return ctx.db
    .all<SubscriptionRow>(
      'SELECT * FROM webhook_subscriptions WHERE org_id = ? ORDER BY created_at',
      actor.orgId,
    )
    .map((s) => {
      const rows = ctx.db.all<{ status: string; n: number }>(
        'SELECT status, COUNT(*) n FROM webhook_deliveries WHERE subscription_id = ? GROUP BY status',
        s.id,
      );
      const c = (k: string) => rows.find((r) => r.status === k)?.n ?? 0;
      return {
        ...s,
        secretMasked: maskedSecret(ctx, actor.orgId, s.secret_ref),
        health: {
          succeeded: c('succeeded'),
          failed: c('failed'),
          dead: c('dead'),
          pending: c('pending') + c('delivering'),
        },
      };
    });
}

function sub(ctx: Ctx, orgId: string, id: string): SubscriptionRow {
  const s = ctx.db.get<SubscriptionRow>(
    'SELECT * FROM webhook_subscriptions WHERE org_id = ? AND id = ?',
    orgId,
    String(id),
  );
  if (!s) throw notFound();
  return s;
}

export function setSubscriptionStatus(
  ctx: Ctx,
  actor: Actor,
  id: string,
  status: 'active' | 'paused',
): void {
  require(actor, 'developers.manage');
  sub(ctx, actor.orgId, id);
  ctx.db.run(
    'UPDATE webhook_subscriptions SET status = ?, updated_at = ? WHERE id = ?',
    status,
    nowIso(ctx),
    id,
  );
  audit(ctx, actor, `webhook.${status}`, { type: 'webhook_subscription', id });
}

export function deleteSubscription(ctx: Ctx, actor: Actor, id: string): void {
  require(actor, 'developers.manage');
  sub(ctx, actor.orgId, id);
  ctx.db.run('DELETE FROM webhook_subscriptions WHERE org_id = ? AND id = ?', actor.orgId, id);
  audit(ctx, actor, 'webhook.deleted', { type: 'webhook_subscription', id });
}

export function rotateSubscriptionSecret(ctx: Ctx, actor: Actor, id: string): { secret: string } {
  require(actor, 'developers.manage');
  const s = sub(ctx, actor.orgId, id);
  const secret = generateSigningSecret();
  ctx.db.run(
    'UPDATE webhook_subscriptions SET secret_ref = ?, updated_at = ? WHERE id = ?',
    storeSecret(ctx, actor.orgId, secret, s.secret_ref),
    nowIso(ctx),
    id,
  );
  audit(ctx, actor, 'webhook.secret_rotated', { type: 'webhook_subscription', id });
  return { secret };
}

/** Signed test event to this subscription only. Delivered by the worker like any event. */
export function sendTestEvent(ctx: Ctx, actor: Actor, id: string): string {
  require(actor, 'developers.manage');
  sub(ctx, actor.orgId, id);
  const evId = emitEvent(
    ctx,
    actor.orgId,
    'webhook.test',
    `test:${newId()}`,
    { message: 'Test delivery from Codify Voice', simulated: true },
    { onlySubscription: id },
  );
  audit(ctx, actor, 'webhook.test_sent', { type: 'webhook_subscription', id });
  return evId!;
}

/** Manual redelivery by permission: replays the stable event; never re-runs tools or calls. */
export function redeliver(ctx: Ctx, actor: Actor, deliveryId: string): void {
  require(actor, 'developers.manage');
  const r = ctx.db.run(
    "UPDATE webhook_deliveries SET status = 'pending', attempts = 0, next_attempt_at = ?, last_error = NULL WHERE org_id = ? AND id = ? AND status IN ('dead','failed','succeeded')",
    nowIso(ctx),
    actor.orgId,
    deliveryId,
  );
  if (r.changes === 0) throw conflict('Only finished deliveries can be redelivered.');
  audit(ctx, actor, 'webhook.redelivered', { type: 'webhook_delivery', id: deliveryId });
}

export function listDeliveries(
  ctx: Ctx,
  actor: Actor,
  subscriptionId?: string,
): Array<{
  id: string;
  subscription_id: string;
  event_id: string;
  type: string;
  status: string;
  attempts: number;
  last_status_code: number | null;
  last_error: string | null;
  next_attempt_at: string;
  last_attempt_at: string | null;
  created_at: string;
}> {
  require(actor, 'developers.read');
  const base = `SELECT d.*, e.type FROM webhook_deliveries d JOIN domain_events e ON e.id = d.event_id WHERE d.org_id = ?`;
  return subscriptionId
    ? ctx.db.all(
        `${base} AND d.subscription_id = ? ORDER BY d.created_at DESC LIMIT 100`,
        actor.orgId,
        subscriptionId,
      )
    : ctx.db.all(`${base} ORDER BY d.created_at DESC LIMIT 100`, actor.orgId);
}

export function backoffSeconds(attempt: number): number {
  return Math.min(6 * 3600, 30 * 2 ** Math.max(0, attempt - 1));
}

export function signWebhook(secret: string, timestamp: string, body: string): string {
  return `v1=${hmac(secret, `${timestamp}.${body}`)}`;
}

/**
 * Worker step: deliver due webhooks. At-least-once with stable event ids (receivers dedupe),
 * exponential backoff, dead-letter after max_attempts. 2xx = success; anything else retries.
 */
export async function deliverDueWebhooks(ctx: Ctx, limit = 20): Promise<number> {
  const due = ctx.db.all<{
    id: string;
    org_id: string;
    subscription_id: string;
    event_id: string;
    attempts: number;
  }>(
    "SELECT id, org_id, subscription_id, event_id, attempts FROM webhook_deliveries WHERE status IN ('pending','failed') AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ?",
    nowIso(ctx),
    limit,
  );
  let done = 0;
  for (const d of due) {
    const claimed = ctx.db.run(
      "UPDATE webhook_deliveries SET status = 'delivering' WHERE id = ? AND status IN ('pending','failed')",
      d.id,
    );
    if (claimed.changes === 0) continue;
    const s = ctx.db.get<SubscriptionRow>(
      'SELECT * FROM webhook_subscriptions WHERE id = ?',
      d.subscription_id,
    );
    const e = ctx.db.get<{
      id: string;
      type: string;
      payload_json: string;
      transcript_json: string | null;
      created_at: string;
      agent_id: string | null;
    }>('SELECT * FROM domain_events WHERE id = ?', d.event_id);
    if (!s || !e || s.status !== 'active') {
      ctx.db.run(
        "UPDATE webhook_deliveries SET status = 'pending', next_attempt_at = ? WHERE id = ?",
        addSeconds(ctx.clock.now(), 300).toISOString(),
        d.id,
      );
      continue;
    }
    const body = JSON.stringify({
      id: e.id,
      type: e.type,
      created_at: e.created_at,
      agent_id: e.agent_id,
      data: json(e.payload_json, {}),
      ...(s.include_transcript && e.transcript_json
        ? { transcript: json(e.transcript_json, []) }
        : {}),
    });
    const ts = String(Math.floor(ctx.clock.now().getTime() / 1000));
    const attempt = d.attempts + 1;
    let status = 0;
    let error: string | null = null;
    const problem = await checkEgressUrl(s.url, policy(ctx));
    if (problem) error = `Blocked by egress policy: ${problem}`;
    else {
      try {
        const r = await ctx.adapters.webhooks.post(
          s.url,
          {
            'content-type': 'application/json',
            'user-agent': 'CodifyVoice-Webhooks/1',
            'codify-event-id': e.id,
            'codify-event-type': e.type,
            'codify-timestamp': ts,
            'codify-delivery-attempt': String(attempt),
            'codify-signature': signWebhook(readSecret(ctx, d.org_id, s.secret_ref), ts, body),
          },
          body,
          5000,
        );
        status = r.status;
        if (status < 200 || status >= 300) error = `HTTP ${status}`;
      } catch (err) {
        error = err instanceof Error ? err.message.slice(0, 200) : 'network error';
      }
    }
    if (!error) {
      ctx.db.run(
        "UPDATE webhook_deliveries SET status = 'succeeded', attempts = ?, last_status_code = ?, last_error = NULL, last_attempt_at = ? WHERE id = ?",
        attempt,
        status,
        nowIso(ctx),
        d.id,
      );
    } else {
      const dead = attempt >= s.max_attempts;
      ctx.db.run(
        'UPDATE webhook_deliveries SET status = ?, attempts = ?, last_status_code = ?, last_error = ?, last_attempt_at = ?, next_attempt_at = ? WHERE id = ?',
        dead ? 'dead' : 'failed',
        attempt,
        status || null,
        error,
        nowIso(ctx),
        addSeconds(ctx.clock.now(), backoffSeconds(attempt)).toISOString(),
        d.id,
      );
      if (dead) log('warn', 'webhook_dead_lettered', { deliveryId: d.id, subscriptionId: s.id });
    }
    done++;
  }
  return done;
}
