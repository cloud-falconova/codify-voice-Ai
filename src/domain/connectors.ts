import { json } from '../db/db.ts';
import { notFound } from '../lib/errors.ts';
import type { Actor, Ctx } from './context.ts';
import { nowIso } from './context.ts';
import { audit } from './audit.ts';
import { require } from './rbac.ts';
import type { ConnectorStatus } from './publishValidation.ts';
import { generateSigningSecret, maskedSecret, storeSecret } from './secrets.ts';

export interface Connection {
  id: string;
  kind: string;
  provider: string;
  is_simulated: number;
  status: 'unconfigured' | 'validating' | 'verified' | 'invalid' | 'revoked';
  capabilities: string[];
  secretMasked: string;
  verified_at: string | null;
  status_reason: string | null;
  updated_at: string;
}

interface ConnRow {
  id: string;
  kind: string;
  provider: string;
  is_simulated: number;
  status: Connection['status'];
  capabilities_json: string;
  secret_ref: string | null;
  verified_at: string | null;
  status_reason: string | null;
  updated_at: string;
}

/** Masked metadata only. Secrets never leave the service layer. */
export function listConnections(ctx: Ctx, orgId: string): Connection[] {
  return ctx.db
    .all<ConnRow>(
      'SELECT * FROM provider_connections WHERE org_id = ? ORDER BY kind, provider',
      orgId,
    )
    .map((r) => ({
      id: r.id,
      kind: r.kind,
      provider: r.provider,
      is_simulated: r.is_simulated,
      status: r.status,
      capabilities: json(r.capabilities_json, []),
      secretMasked: maskedSecret(ctx, orgId, r.secret_ref),
      verified_at: r.verified_at,
      status_reason: r.status_reason,
      updated_at: r.updated_at,
    }));
}

export function connectorStatus(ctx: Ctx, orgId: string): ConnectorStatus {
  const get = (kind: string, provider: string) =>
    ctx.db.get<{ status: ConnectorStatus['calendar'] }>(
      'SELECT status FROM provider_connections WHERE org_id = ? AND kind = ? AND provider = ?',
      orgId,
      kind,
      provider,
    )?.status ?? 'unconfigured';
  return { calendar: get('calendar', 'fake_calendar'), messaging: get('messaging', 'whatsapp') };
}

export function getConnection(ctx: Ctx, orgId: string, id: string): ConnRow {
  const r = ctx.db.get<ConnRow>(
    'SELECT * FROM provider_connections WHERE org_id = ? AND id = ?',
    orgId,
    id,
  );
  if (!r) throw notFound();
  return r;
}

/**
 * "Test connection". Simulated connectors verify locally. Real providers are not integrated,
 * so the honest result is a failure explaining what is missing; nothing is contacted.
 */
export function testConnection(
  ctx: Ctx,
  actor: Actor,
  id: string,
): { ok: boolean; message: string } {
  require(actor, 'connectors.manage');
  const c = getConnection(ctx, actor.orgId, id);
  let result: { ok: boolean; message: string };
  if (c.is_simulated) {
    ctx.db.run(
      "UPDATE provider_connections SET status = 'verified', verified_at = ?, updated_at = ? WHERE id = ?",
      nowIso(ctx),
      nowIso(ctx),
      id,
    );
    result = {
      ok: true,
      message: 'Simulator responded locally. No external system was contacted.',
    };
  } else {
    result = {
      ok: false,
      message: `${c.provider} is not integrated in this build. Required: credentials in a secrets manager, current official docs/terms review and launch approval.`,
    };
  }
  audit(
    ctx,
    actor,
    'connector.tested',
    { type: 'provider_connection', id },
    { metadata: { ok: result.ok } },
  );
  return result;
}

/** Disconnect a simulated connector (e.g. to verify blocked-publish behaviour). */
export function setSimulatedConnector(ctx: Ctx, actor: Actor, id: string, enabled: boolean): void {
  require(actor, 'connectors.manage');
  const c = getConnection(ctx, actor.orgId, id);
  if (!c.is_simulated) throw notFound();
  ctx.db.run(
    'UPDATE provider_connections SET status = ?, verified_at = ?, status_reason = ?, updated_at = ? WHERE id = ?',
    enabled ? 'verified' : 'revoked',
    enabled ? nowIso(ctx) : null,
    enabled ? 'Simulator only' : 'Disconnected by user',
    nowIso(ctx),
    id,
  );
  audit(ctx, actor, enabled ? 'connector.enabled' : 'connector.disconnected', {
    type: 'provider_connection',
    id,
  });
}

/** Rotate the simulated telephony webhook signing secret. Old secret stops working immediately. */
export function rotateSecret(ctx: Ctx, actor: Actor, id: string): { secret: string } {
  require(actor, 'connectors.manage');
  const c = getConnection(ctx, actor.orgId, id);
  if (!c.secret_ref) throw notFound();
  const secret = generateSigningSecret();
  const ref = storeSecret(ctx, actor.orgId, secret, c.secret_ref);
  ctx.db.run(
    'UPDATE provider_connections SET secret_ref = ?, updated_at = ? WHERE id = ?',
    ref,
    nowIso(ctx),
    id,
  );
  audit(ctx, actor, 'connector.secret_rotated', { type: 'provider_connection', id });
  return { secret };
}
