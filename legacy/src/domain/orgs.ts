import { badRequest, conflict, notFound } from '../lib/errors.ts';
import { randomToken, sha256 } from '../lib/crypto.ts';
import { addSeconds } from '../lib/clock.ts';
import { newId } from '../lib/ids.ts';
import { defaultBusinessHours, isValidTimeZone, type BusinessHours } from '../lib/time.ts';
import { bool, int, obj, oneOf, parse, str } from '../lib/validate.ts';
import { audit } from './audit.ts';
import { json } from '../db/db.ts';
import type { Actor, Ctx, Role } from './context.ts';
import { nowIso } from './context.ts';
import { require } from './rbac.ts';
import { generateSigningSecret, storeSecret } from './secrets.ts';
import { DEMO_GRANT_PAISE, ILLUSTRATIVE_RATE_ID } from './billing.ts';

export const BUSINESS_TYPES = ['clinic', 'salon', 'repair_service', 'education', 'other'] as const;

export const onboardingSchema = obj({
  orgName: str({ min: 2, max: 80 }),
  businessType: oneOf(BUSINESS_TYPES),
  country: oneOf(['IN'] as const),
  timezone: str({ max: 64 }),
  acceptTerms: bool(),
  creationKey: str({ min: 8, max: 80 }),
});

/**
 * Create a workspace. Idempotent on creationKey (duplicate submits return the same org).
 * Seeds simulated provider connections, an illustrative demo credit and default settings.
 */
export function createOrganization(
  ctx: Ctx,
  userId: string,
  input: unknown,
): { orgId: string; created: boolean } {
  const data = parse(onboardingSchema, input);
  if (!data.acceptTerms)
    throw badRequest('Accept the terms to continue.', { acceptTerms: 'Required.' });
  if (!isValidTimeZone(data.timezone))
    throw badRequest('Invalid time zone.', { timezone: 'Use an IANA name like Asia/Kolkata.' });
  const prior = ctx.db.get<{ id: string; created_by: string }>(
    'SELECT id, created_by FROM organizations WHERE creation_key = ?',
    data.creationKey,
  );
  if (prior) {
    if (prior.created_by !== userId) throw conflict('This setup link was already used.');
    return { orgId: prior.id, created: false };
  }
  const orgId = newId();
  const now = nowIso(ctx);
  ctx.db.tx(() => {
    ctx.db.run(
      `INSERT INTO organizations (id, name, business_type, country, timezone, created_by, creation_key, terms_accepted_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      orgId,
      data.orgName,
      data.businessType,
      data.country,
      data.timezone,
      userId,
      data.creationKey,
      now,
      now,
    );
    ctx.db.run(
      "INSERT INTO org_members (org_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)",
      orgId,
      userId,
      now,
    );
    ctx.db.run(
      'INSERT INTO org_settings (org_id, business_hours_json, updated_at) VALUES (?, ?, ?)',
      orgId,
      JSON.stringify(defaultBusinessHours()),
      now,
    );
    ctx.db.run(
      "INSERT INTO billing_accounts (org_id, mode, rate_version_id, created_at) VALUES (?, 'simulated', ?, ?)",
      orgId,
      ILLUSTRATIVE_RATE_ID,
      now,
    );
    ctx.db.run(
      `INSERT INTO ledger_entries (id, org_id, entry_key, kind, amount_paise, description, created_by, created_at)
       VALUES (?, ?, ?, 'grant', ?, 'Illustrative demo credit (simulated money, not redeemable)', 'system', ?)`,
      newId(),
      orgId,
      `grant:demo:${orgId}`,
      DEMO_GRANT_PAISE,
      now,
    );
    seedConnections(ctx, orgId, now);
    ctx.db.run('DELETE FROM onboarding_state WHERE user_id = ?', userId);
  });
  audit(ctx, { orgId, userId, source: 'web' }, 'org.created', { type: 'organization', id: orgId });
  return { orgId, created: true };
}

function seedConnections(ctx: Ctx, orgId: string, now: string): void {
  const add = (
    kind: string,
    provider: string,
    simulated: boolean,
    status: string,
    caps: string[],
    reason: string | null,
    secretRef: string | null = null,
  ) =>
    ctx.db.run(
      `INSERT INTO provider_connections (id, org_id, kind, provider, is_simulated, status, capabilities_json, secret_ref, verified_at, status_reason, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      newId(),
      orgId,
      kind,
      provider,
      simulated ? 1 : 0,
      status,
      JSON.stringify(caps),
      secretRef,
      status === 'verified' ? now : null,
      reason,
      now,
      now,
    );
  const telSecret = storeSecret(ctx, orgId, generateSigningSecret());
  add(
    'telephony',
    'fake',
    true,
    'verified',
    ['inbound', 'outbound', 'signed_webhooks'],
    'Simulator only; places no real calls',
    telSecret,
  );
  add(
    'calendar',
    'fake_calendar',
    true,
    'verified',
    ['availability', 'booking'],
    'Simulator only; no real calendar',
  );
  add('messaging', 'whatsapp', false, 'unconfigured', ['send_template'], 'Not integrated in P0');
  add(
    'telephony',
    'exotel',
    false,
    'unconfigured',
    ['inbound', 'outbound'],
    'P1: needs account, KYC, verified docs and launch approval',
  );
  add(
    'synthesis',
    'elevenlabs',
    false,
    'unconfigured',
    ['tts'],
    'P1: needs API key and current terms review',
  );
  add(
    'llm',
    'deterministic_test',
    true,
    'verified',
    ['structured_decisions'],
    'Rule-based test model; no external LLM',
  );
}

export function saveOnboardingProgress(
  ctx: Ctx,
  userId: string,
  step: string,
  data: Record<string, unknown>,
): void {
  const safe = { ...data };
  delete safe.creationKey;
  ctx.db.run(
    `INSERT INTO onboarding_state (user_id, step, data_json, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET step = excluded.step, data_json = excluded.data_json, updated_at = excluded.updated_at`,
    userId,
    step,
    JSON.stringify(safe),
    nowIso(ctx),
  );
}

export function getOnboardingProgress(ctx: Ctx, userId: string): Record<string, unknown> {
  const row = ctx.db.get<{ data_json: string }>(
    'SELECT data_json FROM onboarding_state WHERE user_id = ?',
    userId,
  );
  return json(row?.data_json, {});
}

export interface OrgSettings {
  org_id: string;
  businessHours: BusinessHours;
  retention_days: number;
  recording_policy: 'off' | 'with_notice';
  outbound_recent_contact_hours: number;
  daily_outbound_cap: number;
  spend_alert_paise: number;
  hard_limit_paise: number;
  notify_email: number;
  timezone: string;
  name: string;
  business_type: string;
}

export function getOrg(ctx: Ctx, orgId: string): OrgSettings {
  const row = ctx.db.get<Record<string, unknown>>(
    `SELECT s.*, o.timezone, o.name, o.business_type FROM org_settings s JOIN organizations o ON o.id = s.org_id WHERE s.org_id = ?`,
    orgId,
  );
  if (!row) throw notFound();
  return {
    ...(row as unknown as OrgSettings),
    businessHours: json(row.business_hours_json, defaultBusinessHours()),
  };
}

export const settingsSchema = obj({
  name: str({ min: 2, max: 80 }),
  timezone: str({ max: 64 }),
  retentionDays: int({ min: 1, max: 3650 }),
  recordingPolicy: oneOf(['off', 'with_notice'] as const),
  recentContactHours: int({ min: 0, max: 720 }),
  dailyOutboundCap: int({ min: 0, max: 10000 }),
  spendAlertPaise: int({ min: 0, max: 100_000_000 }),
  hardLimitPaise: int({ min: 0, max: 100_000_000 }),
});

export function updateSettings(ctx: Ctx, actor: Actor, input: unknown, hours: BusinessHours): void {
  require(actor, 'settings.manage');
  const d = parse(settingsSchema, input);
  if (!isValidTimeZone(d.timezone))
    throw badRequest('Invalid time zone.', { timezone: 'Use an IANA name like Asia/Kolkata.' });
  if (d.hardLimitPaise < d.spendAlertPaise)
    throw badRequest('Hard limit must be ≥ alert.', { hardLimitPaise: 'Must be ≥ spend alert.' });
  ctx.db.tx(() => {
    ctx.db.run(
      'UPDATE organizations SET name = ?, timezone = ? WHERE id = ?',
      d.name,
      d.timezone,
      actor.orgId,
    );
    ctx.db.run(
      `UPDATE org_settings SET business_hours_json = ?, retention_days = ?, recording_policy = ?, outbound_recent_contact_hours = ?,
       daily_outbound_cap = ?, spend_alert_paise = ?, hard_limit_paise = ?, updated_at = ? WHERE org_id = ?`,
      JSON.stringify(hours),
      d.retentionDays,
      d.recordingPolicy,
      d.recentContactHours,
      d.dailyOutboundCap,
      d.spendAlertPaise,
      d.hardLimitPaise,
      nowIso(ctx),
      actor.orgId,
    );
  });
  audit(
    ctx,
    actor,
    'settings.updated',
    { type: 'organization', id: actor.orgId },
    { metadata: { fields: Object.keys(d) } },
  );
}

export function listMembers(
  ctx: Ctx,
  orgId: string,
): Array<{ user_id: string; name: string; email: string; role: Role; created_at: string }> {
  return ctx.db.all(
    `SELECT m.user_id, u.name, u.email, m.role, m.created_at FROM org_members m JOIN users u ON u.id = m.user_id
     WHERE m.org_id = ? ORDER BY m.created_at`,
    orgId,
  );
}

export function createInvitation(
  ctx: Ctx,
  actor: Actor,
  emailRaw: string,
  role: string,
): { token: string; id: string } {
  require(actor, 'members.manage');
  const d = parse(
    obj({
      email: str({ max: 254, pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/ }),
      role: oneOf(['admin', 'operator', 'viewer'] as const),
    }),
    { email: emailRaw, role },
  );
  const token = randomToken();
  const id = newId();
  ctx.db.run(
    `INSERT INTO invitations (id, org_id, email, role, token_hash, invited_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    actor.orgId,
    d.email.toLowerCase(),
    d.role,
    sha256(token),
    actor.userId,
    nowIso(ctx),
    addSeconds(ctx.clock.now(), 7 * 86400).toISOString(),
  );
  audit(ctx, actor, 'member.invited', { type: 'invitation', id }, { metadata: { role: d.role } });
  return { token, id };
}

export function listInvitations(
  ctx: Ctx,
  orgId: string,
): Array<{
  id: string;
  email: string;
  role: string;
  expires_at: string;
  accepted_at: string | null;
  revoked_at: string | null;
}> {
  return ctx.db.all(
    'SELECT id, email, role, expires_at, accepted_at, revoked_at FROM invitations WHERE org_id = ? ORDER BY created_at DESC',
    orgId,
  );
}

/** Accept requires a signed-in user whose email matches the invitation. */
export function acceptInvitation(ctx: Ctx, userId: string, token: string): string | null {
  const inv = ctx.db.get<{
    id: string;
    org_id: string;
    email: string;
    role: Role;
    expires_at: string;
    accepted_at: string | null;
    revoked_at: string | null;
  }>('SELECT * FROM invitations WHERE token_hash = ?', sha256(String(token ?? '')));
  const user = ctx.db.get<{ email: string }>('SELECT email FROM users WHERE id = ?', userId);
  if (
    !inv ||
    !user ||
    inv.accepted_at ||
    inv.revoked_at ||
    inv.expires_at <= nowIso(ctx) ||
    inv.email !== user.email.toLowerCase()
  )
    return null;
  ctx.db.tx(() => {
    ctx.db.run('UPDATE invitations SET accepted_at = ? WHERE id = ?', nowIso(ctx), inv.id);
    ctx.db.run(
      'INSERT OR IGNORE INTO org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)',
      inv.org_id,
      userId,
      inv.role,
      nowIso(ctx),
    );
  });
  audit(ctx, { orgId: inv.org_id, userId, source: 'web' }, 'member.joined', {
    type: 'user',
    id: userId,
  });
  return inv.org_id;
}

export function changeRole(ctx: Ctx, actor: Actor, userId: string, role: string): void {
  require(actor, 'members.manage');
  const r = parse(oneOf(['owner', 'admin', 'operator', 'viewer'] as const), role);
  const member = ctx.db.get<{ role: Role }>(
    'SELECT role FROM org_members WHERE org_id = ? AND user_id = ?',
    actor.orgId,
    userId,
  );
  if (!member) throw notFound();
  if (member.role === 'owner' && r !== 'owner') {
    const owners = ctx.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM org_members WHERE org_id = ? AND role = 'owner'",
      actor.orgId,
    )!.n;
    if (owners <= 1) throw conflict('A workspace needs at least one owner.');
  }
  ctx.db.run(
    'UPDATE org_members SET role = ? WHERE org_id = ? AND user_id = ?',
    r,
    actor.orgId,
    userId,
  );
  audit(
    ctx,
    actor,
    'member.role_changed',
    { type: 'user', id: userId },
    { metadata: { from: member.role, to: r } },
  );
}
