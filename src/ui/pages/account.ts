import type { AuditRow } from '../../domain/audit.ts';
import type { Balance, LedgerRow, RateVersion } from '../../domain/billing.ts';
import type { Connection } from '../../domain/connectors.ts';
import type { OrgSettings } from '../../domain/orgs.ts';
import {
  alertBox,
  badge,
  button,
  card,
  csrfField,
  dl,
  emptyState,
  errorSummary,
  field,
  gatedFeature,
  inr,
  metric,
  pageHeader,
  statusBadge,
  table,
  tabs,
  time,
} from '../components.ts';
import { h, type Safe } from '../html.ts';

export function billingPage(d: {
  balance: Balance;
  ledger: LedgerRow[];
  rate: RateVersion;
  usage: Array<{ mode: string; kind: string; n: number; amount: number }>;
  settings: OrgSettings;
  canManage: boolean;
  csrf: string;
  notice: Safe;
  error?: string;
}): Safe {
  const b = d.balance;
  return h`${pageHeader('Billing', { subtitle: 'Integer-paise ledger. Reservations hold budget during calls; charges are finalized once per call from deduplicated usage.' })}
${d.notice}${d.error ? alertBox('danger', d.error) : ''}
${alertBox('warning', 'Simulated money only', 'The balance is an illustrative demo credit. Rates are internal placeholders, not a price offer. GST/tax treatment, provider costs and payment processing have not been verified, so no tax is computed and top-ups are disabled.')}
<div class="grid grid-4">
${metric('Available balance', inr(b.availablePaise), 'ledger total minus active reservations', { variant: 'inverse', iconName: 'wallet' })}
${metric('Ledger total', inr(b.ledgerPaise), 'sum of immutable entries')}
${metric('Reserved now', inr(b.heldPaise), 'held for in-progress calls; not a charge')}
${metric('Spent today (UTC)', inr(b.spentTodayPaise), `alert at ${inr(d.settings.spend_alert_paise)} · hard stop at ${inr(d.settings.hard_limit_paise)}`)}
</div>
<div class="grid grid-2 mt-3">
${card(
  'Rate card',
  h`${dl([
    ['Version', d.rate.label],
    ['Inbound', `${inr(d.rate.inbound_paise_per_min)} / min`],
    ['Outbound', `${inr(d.rate.outbound_paise_per_min)} / min`],
    ['Billing increment', `${d.rate.billing_increment_sec} s, rounded up to the next paisa`],
    ['Unanswered calls', d.rate.unanswered_paise ? inr(d.rate.unanswered_paise) : 'Not charged'],
    ['Rehearsal turn (test only)', `${inr(d.rate.rehearsal_turn_paise)} — recorded, never debited`],
    ['Effective from', time(d.rate.effective_from)],
  ])}
<p class="hint mt-2">Example: a 61-second inbound call = 61 s × ₹1.50/60 s = ₹1.53 (152.5 paise rounded up).</p>`,
)}
${card(
  'Usage by mode',
  d.usage.length
    ? table(
        ['Mode', 'Kind', 'Events', 'Amount'],
        d.usage.map(
          (u) =>
            h`<tr><td>${u.mode === 'test' ? badge('Test', 'sim') : u.mode === 'simulated' ? badge('Simulated', 'sim') : badge('Live', 'success')}</td><td>${u.kind}</td><td class="num">${u.n}</td><td class="num">${inr(u.amount)}</td></tr>`,
        ),
        { caption: 'Usage summary' },
      )
    : emptyState('No usage yet', 'Rehearsals and simulated calls create usage events.'),
)}
</div>
${card(
  'Ledger',
  table(
    ['When', 'Kind', 'Amount', 'Description', 'Rate'],
    d.ledger.map(
      (l) =>
        h`<tr><td>${time(l.created_at)}</td><td>${l.kind}</td><td class="num">${inr(l.amount_paise)}</td><td>${l.description}${l.context_id ? h` · <a href="/app/results/conversations?open=${l.context_id}">call</a>` : ''}</td><td>${l.rate_version_id ?? '—'}</td></tr>`,
    ),
    { caption: 'Ledger entries', empty: emptyState('No entries', '') },
  ),
)}
<div class="grid grid-2 mt-3">
${card('Top up', h`<p>${badge('Not available', 'neutral')} No payment provider is integrated. Top-ups require a verified payment gateway, signed payment callbacks, invoices and GST review.</p>${button('Top up', { disabled: true, disabledReason: 'Payment integration is P2 and not configured.' })}`)}
${card('Invoices', emptyState('No invoices', 'Invoices are generated only for live, paid usage, which is not enabled.'))}
</div>
${d.canManage ? card('Record an adjustment (owner)', h`<form method="post" action="/app/billing/adjust">${csrfField(d.csrf)}<p class="hint">Adjustments are new immutable entries, never edits. Balance cannot go negative.</p><div class="form-grid">${field({ label: 'Amount (paise, negative to debit)', name: 'amountPaise', type: 'number', required: true })}${field({ label: 'Reason', name: 'reason', required: true })}</div>${button('Add adjustment', { confirm: 'Add this ledger adjustment? It cannot be edited later.' })}</form>`) : ''}`;
}

export interface SettingsData {
  tab: 'profile' | 'organization' | 'members' | 'compliance' | 'connections' | 'audit';
  csrf: string;
  profile: { name: string; email: string; role: string };
  settings: OrgSettings;
  hoursText: string;
  members: Array<{
    user_id: string;
    name: string;
    email: string;
    role: string;
    created_at: string;
  }>;
  invitations: Array<{
    id: string;
    email: string;
    role: string;
    expires_at: string;
    accepted_at: string | null;
    revoked_at: string | null;
  }>;
  newInvite: string | null;
  suppressions: Array<{ id: string; phone_e164: string; reason: string; created_at: string }>;
  requests: Array<{
    id: string;
    kind: string;
    subject: string;
    status: string;
    created_at: string;
  }>;
  deletionPreview: {
    previewToken: string;
    effect: string[];
    counts: Record<string, number>;
    subjectType: string;
    subject: string;
  } | null;
  connections: Connection[];
  rotatedSecret: string | null;
  audit: AuditRow[];
  can: {
    settings: boolean;
    members: boolean;
    privacy: boolean;
    connectors: boolean;
    audit: boolean;
  };
  notice: Safe;
  fields?: Record<string, string>;
  message?: string;
}

export function settingsPage(d: SettingsData): Safe {
  const t = (k: SettingsData['tab'], label: string) => ({
    key: k,
    label,
    href: `/app/settings?tab=${k}`,
  });
  const body = {
    profile: profileTab,
    organization: orgTab,
    members: membersTab,
    compliance: complianceTab,
    connections: connectionsTab,
    audit: auditTab,
  }[d.tab](d);
  return h`${pageHeader('Settings', { subtitle: 'Changes apply to the active workspace only and are audited.' })}
${d.notice}${d.fields || d.message ? errorSummary(d.fields, d.message) : ''}
${tabs([t('profile', 'Profile'), t('organization', 'Organization'), t('members', 'Members & roles'), t('compliance', 'Consent, DNC & privacy'), t('connections', 'Connections'), t('audit', 'Audit log')], d.tab, 'Settings sections')}
${body}`;
}

function profileTab(d: SettingsData): Safe {
  return card(
    'Profile',
    h`${dl([
      ['Name', d.profile.name],
      ['Email', d.profile.email],
      ['Role in this workspace', d.profile.role],
    ])}<p class="hint mt-2">To change your password, sign out and use “Forgot password”. Email delivery is not configured in this build.</p>`,
  );
}

function orgTab(d: SettingsData): Safe {
  const s = d.settings;
  const f = d.fields ?? {};
  return h`<form method="post" action="/app/settings/organization" novalidate>${csrfField(d.csrf)}
<fieldset ${d.can.settings ? '' : 'disabled'}><legend>Organization</legend><div class="form-grid">
${field({ label: 'Name', name: 'name', value: s.name, required: true, error: f.name })}
${field({ label: 'Time zone (IANA)', name: 'timezone', value: s.timezone, error: f.timezone })}</div></fieldset>
<fieldset ${d.can.settings ? '' : 'disabled'}><legend>Business hours</legend>
${field({ label: 'Hours (one line per day: "mon 09:00-18:00", comma for split shifts, "closed")', name: 'hours', type: 'textarea', rows: 8, value: d.hoursText, error: f.hours })}</fieldset>
<fieldset ${d.can.settings ? '' : 'disabled'}><legend>Retention and recording</legend><div class="form-grid">
${field({ label: 'Transcript retention (days)', name: 'retentionDays', type: 'number', min: 1, max: 3650, value: s.retention_days, error: f.retentionDays, hint: 'Older transcripts are redacted by the worker. Ledger and audit are retained.' })}
${field({
  label: 'Recording policy',
  name: 'recordingPolicy',
  type: 'select',
  value: s.recording_policy,
  options: [
    ['off', 'Off'],
    ['with_notice', 'With notice (live calls only, P1)'],
  ],
})}</div></fieldset>
<fieldset ${d.can.settings ? '' : 'disabled'}><legend>Outbound and spend limits</legend><div class="form-grid">
${field({ label: 'Recent-contact window (hours)', name: 'recentContactHours', type: 'number', min: 0, max: 720, value: s.outbound_recent_contact_hours, error: f.recentContactHours })}
${field({ label: 'Daily outbound cap', name: 'dailyOutboundCap', type: 'number', min: 0, max: 10000, value: s.daily_outbound_cap, error: f.dailyOutboundCap })}
${field({ label: 'Spend alert (paise/day)', name: 'spendAlertPaise', type: 'number', min: 0, value: s.spend_alert_paise, error: f.spendAlertPaise })}
${field({ label: 'Hard stop (paise/day)', name: 'hardLimitPaise', type: 'number', min: 0, value: s.hard_limit_paise, error: f.hardLimitPaise, hint: 'New calls are blocked once today’s charges plus reservations would exceed this.' })}</div></fieldset>
${d.can.settings ? button('Save settings', { variant: 'primary' }) : alertBox('info', 'Read-only', 'Your role cannot change workspace settings.')}
</form>`;
}

function membersTab(d: SettingsData): Safe {
  return h`${card(
    'Members',
    table(
      ['Name', 'Email', 'Role', 'Joined', ''],
      d.members.map(
        (m) =>
          h`<tr><td>${m.name}</td><td>${m.email}</td><td>${statusBadge('neutral', m.role)}</td><td>${time(m.created_at)}</td><td>${d.can.members ? h`<form method="post" action="/app/settings/members/${m.user_id}/role" class="btn-row">${csrfField(d.csrf)}<label class="sr-only" for="role-${m.user_id}">Role for ${m.name}</label><select id="role-${m.user_id}" name="role">${['owner', 'admin', 'operator', 'viewer'].map((r) => h`<option value="${r}"${r === m.role ? h` selected` : ''}>${r}</option>`)}</select>${button('Change', { variant: 'ghost' })}</form>` : ''}</td></tr>`,
      ),
      { caption: 'Members' },
    ),
  )}
${card('Roles', h`<ul><li><strong>Owner</strong>: everything, including members, billing adjustments and privacy requests.</li><li><strong>Admin</strong>: build/publish agents, routes, sources, settings, exports.</li><li><strong>Operator</strong>: rehearse, simulate calls, manage the call queue, review leads, see full numbers.</li><li><strong>Viewer</strong>: read-only; phone numbers masked.</li></ul>`, { variant: 'subtle' })}
${
  d.can.members
    ? card(
        'Invite',
        h`${d.newInvite ? alertBox('warning', 'Copy this invite link now', h`<p>Email delivery is not configured. Share it securely; it works once, for that email only, for 7 days.</p><code class="secret" id="invite-link">${d.newInvite}</code><button class="btn btn-secondary" type="button" data-copy="invite-link">Copy</button>`) : ''}
<form method="post" action="/app/settings/members/invite">${csrfField(d.csrf)}<div class="form-grid">${field({ label: 'Email', name: 'email', type: 'email', required: true })}${field(
          {
            label: 'Role',
            name: 'role',
            type: 'select',
            value: 'operator',
            options: [
              ['admin', 'Admin'],
              ['operator', 'Operator'],
              ['viewer', 'Viewer'],
            ],
          },
        )}</div>${button('Create invite link', { variant: 'primary' })}</form>
${
  d.invitations.length
    ? table(
        ['Email', 'Role', 'Status', 'Expires'],
        d.invitations.map(
          (i) =>
            h`<tr><td>${i.email}</td><td>${i.role}</td><td>${i.accepted_at ? badge('Accepted', 'success') : i.revoked_at ? badge('Revoked', 'neutral') : badge('Pending', 'info')}</td><td>${time(i.expires_at)}</td></tr>`,
        ),
        { caption: 'Invitations' },
      )
    : ''
}`,
      )
    : ''
}`;
}

function complianceTab(d: SettingsData): Safe {
  return h`${alertBox('warning', 'Compliance controls are not a compliance guarantee', 'These controls support consent and DNC handling. Before any live calling, get current professional review of TRAI commercial communication rules, DPDP obligations, provider terms and recording rules for your deployment.')}
<div class="grid grid-2">
${card(
  'Do-not-call list',
  h`${d.can.settings ? h`<form method="post" action="/app/settings/dnc">${csrfField(d.csrf)}<div class="form-grid">${field({ label: 'Phone', name: 'phone', type: 'tel', required: true })}${field({ label: 'Reason', name: 'reason', value: 'Requested by contact' })}</div>${button('Add to DNC')}<p class="hint">Adding a number revokes consent and cancels queued calls immediately.</p></form>` : ''}
${table(
  ['Number', 'Reason', 'Added', ''],
  d.suppressions.map(
    (s) =>
      h`<tr><td class="tabular">${s.phone_e164}</td><td>${s.reason}</td><td>${time(s.created_at)}</td><td>${d.can.settings ? h`<form method="post" action="/app/settings/dnc/${s.id}/remove" class="btn-row">${csrfField(d.csrf)}<label class="sr-only" for="dr-${s.id}">Reason for removal</label><input id="dr-${s.id}" name="reason" placeholder="Reason (required)" required>${button('Remove', { variant: 'ghost', confirm: 'Remove this number from the DNC list?' })}</form>` : ''}</td></tr>`,
  ),
  {
    caption: 'DNC list',
    empty: emptyState(
      'DNC list is empty',
      'Numbers are added when callers opt out or you add them here.',
    ),
  },
)}`,
)}
${card(
  'Deletion requests',
  h`${
    d.can.privacy
      ? d.deletionPreview
        ? h`<p><strong>Preview</strong> for ${d.deletionPreview.subjectType}: ${d.deletionPreview.subject}</p>${dl(Object.entries(d.deletionPreview.counts).map(([k, v]) => [k, String(v)] as [string, string]))}<ul>${d.deletionPreview.effect.map((e) => h`<li>${e}</li>`)}</ul>
<form method="post" action="/app/settings/privacy/delete">${csrfField(d.csrf)}<input type="hidden" name="previewToken" value="${d.deletionPreview.previewToken}"><input type="hidden" name="subjectType" value="${d.deletionPreview.subjectType}"><input type="hidden" name="subject" value="${d.deletionPreview.subject}"><input type="hidden" name="confirm" value="1">
${field({ label: 'Type REQUEST DELETION to confirm', name: 'ownerConfirmPhrase', required: true })}${button('Submit deletion request', { variant: 'danger' })} <a href="/app/settings?tab=compliance">Cancel</a></form>`
        : h`<form method="post" action="/app/settings/privacy/delete">${csrfField(d.csrf)}<div class="form-grid">${field(
            {
              label: 'Subject',
              name: 'subjectType',
              type: 'select',
              value: 'phone',
              options: [
                ['phone', 'A phone number'],
                ['workspace', 'This whole workspace'],
              ],
            },
          )}${field({ label: 'Phone (or workspace name)', name: 'subject', required: true })}</div>${button('Preview deletion request')}</form>`
      : h`<p class="muted">Only owners can file deletion requests.</p>`
  }
${table(
  ['Created', 'Kind', 'Subject', 'Status'],
  d.requests.map(
    (r) =>
      h`<tr><td>${time(r.created_at)}</td><td>${r.kind}</td><td>${r.subject}</td><td>${statusBadge(r.status)}</td></tr>`,
  ),
  { caption: 'Compliance requests', empty: emptyState('No requests', '') },
)}`,
)}
</div>
${card('Data exports', h`<p>Export conversations or leads from their result pages. Exports respect your role (numbers masked for viewers), are audited and expire after 10 minutes.</p>`, { variant: 'subtle' })}`;
}

function connectionsTab(d: SettingsData): Safe {
  return h`${d.rotatedSecret ? alertBox('warning', 'New simulator signing secret', h`<p>Copy it now; it will not be shown again.</p><code class="secret" id="rot">${d.rotatedSecret}</code><button class="btn btn-secondary" type="button" data-copy="rot">Copy</button>`) : ''}
${table(
  ['Provider', 'Kind', 'Status', 'Capabilities', 'Secret', ''],
  d.connections.map(
    (
      c,
    ) => h`<tr><td><strong>${c.provider}</strong> ${c.is_simulated ? badge('Simulator', 'sim') : ''}</td><td>${c.kind}</td><td>${statusBadge(c.status)}<br><span class="muted">${c.status_reason ?? ''}</span></td><td>${c.capabilities.join(', ')}</td><td class="tabular">${c.secretMasked}</td>
<td>${d.can.connectors ? h`<div class="btn-row"><form method="post" action="/app/settings/connections/${c.id}/test">${csrfField(d.csrf)}${button('Test connection', { variant: 'ghost' })}</form>${c.is_simulated && c.kind !== 'llm' ? h`<form method="post" action="/app/settings/connections/${c.id}/toggle">${csrfField(d.csrf)}<input type="hidden" name="enabled" value="${c.status === 'verified' ? '0' : '1'}">${button(c.status === 'verified' ? 'Disconnect' : 'Reconnect', { variant: 'ghost' })}</form>` : ''}${c.secretMasked !== 'Not set' ? h`<form method="post" action="/app/settings/connections/${c.id}/rotate">${csrfField(d.csrf)}${button('Rotate secret', { variant: 'ghost', confirm: 'Rotate? The old secret stops working immediately.' })}</form>` : ''}</div>` : ''}</td></tr>`,
  ),
  { caption: 'Provider connections' },
)}
${card('What live providers need', h`<ul><li><strong>Telephony (e.g. Exotel)</strong>: account, KYC, verified webhook signature scheme from official docs, approved test number, launch approval.</li><li><strong>Speech (e.g. ElevenLabs or equivalent)</strong>: API key in a secrets manager, current terms review, latency/quality evaluation in Telugu and English.</li><li><strong>WhatsApp</strong>: approved business account, templates, opt-in evidence.</li></ul>`, { variant: 'subtle' })}`;
}

function auditTab(d: SettingsData): Safe {
  if (!d.can.audit) return alertBox('info', 'Admins and owners can view the audit log.');
  return table(
    ['When', 'Actor', 'Source', 'Action', 'Target', 'Reason'],
    d.audit.map(
      (a) =>
        h`<tr><td>${time(a.created_at)}</td><td class="muted">${(a.actor_user_id ?? 'system').slice(0, 8)}</td><td>${a.actor_source}</td><td>${a.action}</td><td>${a.target_type}${a.target_id ? h` <code>${a.target_id.slice(0, 8)}</code>` : ''}</td><td>${a.reason ?? '—'}</td></tr>`,
    ),
    { caption: 'Audit log', empty: emptyState('No audit events', '') },
  );
}

export function supportPage(
  diagnosticsId: string,
  deadJobs: Array<{ id: string; kind: string; last_error: string | null }>,
  csrf: string,
  counts: Record<string, number>,
): Safe {
  return h`${pageHeader('Support', { subtitle: 'Setup guides and diagnostics. Support never needs raw audio or contact details.' })}
<div class="grid grid-2">
${card(
  'Guides',
  h`<ol>
<li><strong>Build an agent</strong>: Agents → New. Add approved facts (hours, location, services), keep booking actions with caller confirmation.</li>
<li><strong>Rehearse</strong>: try the sample inputs, the calendar timeout scenario and the evaluation suite.</li>
<li><strong>Publish</strong>: Preview publish shows blockers, exact changes and what gets deployed. Confirm creates an immutable version.</li>
<li><strong>Simulate inbound</strong>: add a simulated number, route it, run a call. Try “replay” and “late events” to see deduplication.</li>
<li><strong>Instant leads</strong>: create a source, send a signed test event, watch the queue. Repeat the same event ID to see dedupe.</li>
<li><strong>Review results</strong>: open a conversation drawer for transcript, actions, usage and timeline.</li></ol>`,
)}
${card(
  'Diagnostics',
  h`${dl([
    ['Diagnostics ID', diagnosticsId],
    ['Status page', 'Not published for this deployment'],
    ['Mode', 'Simulation'],
  ])}
<h3 class="mt-2">Anonymized support export</h3><p class="hint">Counts only, no names, numbers or transcripts.</p><pre class="code">${JSON.stringify(counts, null, 2)}</pre>`,
  { variant: 'subtle' },
)}
</div>
${card(
  'Background jobs needing repair',
  deadJobs.length
    ? table(
        ['Job', 'Kind', 'Last error', ''],
        deadJobs.map(
          (j) =>
            h`<tr><td><code>${j.id.slice(0, 8)}</code></td><td>${j.kind}</td><td>${j.last_error ?? ''}</td><td><form method="post" action="/app/support/jobs/${j.id}/requeue">${csrfField(csrf)}${button('Requeue', { variant: 'ghost' })}</form></td></tr>`,
        ),
        { caption: 'Dead-letter jobs' },
      )
    : h`<p>${badge('None', 'success')} No dead-lettered jobs.</p>`,
)}`;
}

export const GATED: Record<
  string,
  { title: string; phase: string; missing: string[]; body: string }
> = {
  campaigns: {
    title: 'Campaigns',
    phase: 'P2',
    body: 'Bulk outbound campaigns with audience snapshots, schedules, capacity and retries.',
    missing: [
      'Verified live telephony provider and pilot results',
      'Reviewed TRAI commercial-communication and consent obligations for bulk calling',
      'Audience snapshot, server-side preview of eligible/blocked counts and cost bounds',
      'Explicit launch authorization with signed preview token',
      'Fair scheduling that cannot starve inbound capacity',
    ],
  },
  contacts: {
    title: 'Contacts & lists',
    phase: 'P2',
    body: 'CSV import with mapping, validation, deduplication and consent status.',
    missing: [
      'Import preview with row-level rejection report',
      'Consent evidence capture per imported contact',
      'Role-gated export of contact lists',
    ],
  },
  developers: {
    title: 'Developers: API keys, webhooks and MCP',
    phase: 'P2',
    body: 'Scoped, revocable API keys and a single signed webhook delivery pipeline with retries, dead-letter and redelivery.',
    missing: [
      'Hashed, scoped API keys with rotation and revocation',
      'Outbound webhook engine (signed payloads, stable event IDs, bounded backoff, dead-letter, delivery-health UI)',
      'Read-only MCP tools sharing the same domain service layer, then reviewed write tools with preview/confirm',
    ],
  },
};

export function gatedPage(key: keyof typeof GATED): Safe {
  const g = GATED[key];
  return h`${pageHeader(g.title, { subtitle: `${g.phase} feature` })}${gatedFeature(g.title, g.phase, g.missing, g.body)}`;
}

export function searchPage(
  q: string,
  results: Array<{ kind: string; label: string; href: string }>,
): Safe {
  return h`${pageHeader('Search', { subtitle: q ? `Results for “${q}”` : 'Type in the search box above.' })}
${results.length ? h`<ul class="issue-list">${results.map((r) => h`<li>${badge(r.kind, 'neutral')} <a href="${r.href}">${r.label}</a></li>`)}</ul>` : emptyState('No results', q ? 'Try a different term. Search covers agents, lead names, conversation IDs and pages.' : '')}`;
}
