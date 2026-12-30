import { SCOPE_LABELS, SCOPES, type Scope } from '../../domain/apikeys.ts';
import type { CampaignPreview, CampaignView } from '../../domain/campaigns.ts';
import type { PreviewRow } from '../../domain/contacts.ts';
import { EVENT_LABELS, EVENT_TYPES } from '../../domain/events.ts';
import { WEEKDAYS } from '../../lib/time.ts';
import type { SubscriptionRow } from '../../domain/webhooks.ts';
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
  inr,
  linkButton,
  metric,
  pageHeader,
  statusBadge,
  table,
  tabs,
  time,
} from '../components.ts';
import { h, raw, type Safe } from '../html.ts';
import { icon } from '../icons.ts';

// ------------------------------------------------------------------ developers

export interface DevelopersData {
  tab: 'overview' | 'keys' | 'webhooks' | 'activity' | 'apps' | 'docs';
  csrf: string;
  canManage: boolean;
  baseUrl: string;
  keys: Array<{
    id: string;
    name: string;
    prefix: string;
    scopes: Scope[];
    expires_at: string;
    last_used_at: string | null;
    created_at: string;
    state: string;
  }>;
  newKey: { token: string; expiresAt: string } | null;
  subs: Array<
    SubscriptionRow & {
      secretMasked: string;
      health: { succeeded: number; failed: number; dead: number; pending: number };
    }
  >;
  newSecret: string | null;
  deliveries: Array<{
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
  }>;
  activity: Array<{
    id: string;
    channel: string;
    method: string;
    path: string;
    status: number;
    duration_ms: number;
    request_id: string;
    created_at: string;
    key_name: string | null;
  }>;
  activityFilter: string;
  agents: Array<{ id: string; name: string }>;
  tools: Array<{ name: string; description: string; scope: string; kind: string }>;
  notice: Safe;
  fields?: Record<string, string>;
  message?: string;
}

export function developersPage(d: DevelopersData): Safe {
  const t = (k: DevelopersData['tab'], label: string, count?: number) => ({
    key: k,
    label,
    href: `/app/developers?tab=${k}`,
    count,
  });
  const body = {
    overview: devOverview,
    keys: devKeys,
    webhooks: devWebhooks,
    activity: devActivity,
    apps: devApps,
    docs: devDocs,
  }[d.tab](d);
  return h`${pageHeader('Developers', { subtitle: 'Scoped API keys, signed webhooks with retries, request logs and an MCP endpoint. They use the same rules as the dashboard.' })}
${d.notice}${d.fields || d.message ? errorSummary(d.fields, d.message) : ''}
${tabs([t('overview', 'Quickstart'), t('keys', 'API keys', d.keys.filter((k) => k.state === 'active').length), t('webhooks', 'Webhooks', d.subs.length), t('activity', 'API activity'), t('apps', 'Connected apps (MCP)'), t('docs', 'API reference')], d.tab, 'Developer sections')}
${body}`;
}

function devOverview(d: DevelopersData): Safe {
  return h`<div class="grid grid-3 mb-3">
${metric('Active keys', String(d.keys.filter((k) => k.state === 'active').length), 'read-only by default, expire within 365 days', { iconName: 'lock', href: '/app/developers?tab=keys' })}
${metric('Webhook endpoints', String(d.subs.length), `${d.subs.reduce((n, s) => n + s.health.dead, 0)} dead-lettered deliveries`, { iconName: 'bolt', href: '/app/developers?tab=webhooks' })}
${metric('API requests (last 100)', String(d.activity.length), `${d.activity.filter((a) => a.status >= 400).length} errors`, { iconName: 'code', href: '/app/developers?tab=activity' })}
</div>
${card(
  'Quickstart',
  h`<ol class="steps">
<li><strong>Create a key</strong> with the smallest scope you need. Keys start read-only and expire.</li>
<li><strong>Call the API</strong> with the key as a bearer token:<pre class="code">curl -H "Authorization: Bearer cvk_…" ${d.baseUrl}/api/agents</pre></li>
<li><strong>Publish safely</strong>: <code>POST /api/agents/:id/publish</code> without <code>confirm</code> returns a preview and a 10-minute single-use <code>previewToken</code>. Send it back with <code>"confirm": true</code> to apply.</li>
<li><strong>Receive events</strong>: add a webhook endpoint, verify the <code>Codify-Signature</code> header, and deduplicate by <code>Codify-Event-Id</code>.</li>
</ol>
${alertBox('info', 'Simulation build', 'Every call created through the API is simulated. No real phone call is placed.')}`,
)}`;
}

function devKeys(d: DevelopersData): Safe {
  return h`${d.newKey ? alertBox('warning', 'Copy this key now', h`<p>It is shown once and stored only as a hash. Expires ${time(d.newKey.expiresAt)}.</p><code class="secret" id="new-key">${d.newKey.token}</code><button class="btn btn-secondary" type="button" data-copy="new-key">Copy</button>`) : ''}
<div class="split"><div>
${table(
  ['Name', 'Prefix', 'Scopes', 'Status', 'Last used', 'Expires', ''],
  d.keys.map(
    (
      k,
    ) => h`<tr><td><strong>${k.name}</strong></td><td><code>cvk_${k.prefix}_…</code></td><td>${k.scopes.map((s) => badge(s, s === 'read' ? 'neutral' : 'accent'))}</td><td>${statusBadge(k.state === 'active' ? 'active' : k.state === 'expired' ? 'paused' : 'revoked', k.state)}</td><td>${time(k.last_used_at)}</td><td>${time(k.expires_at)}</td>
<td>${d.canManage && k.state === 'active' ? h`<form method="post" action="/app/developers/keys/${k.id}/revoke">${csrfField(d.csrf)}${button('Revoke', { variant: 'ghost', confirm: 'Revoke this key? Integrations using it stop working immediately.' })}</form>` : ''}</td></tr>`,
  ),
  { caption: 'API keys', empty: emptyState('No API keys yet', 'Create a read-only key to start.') },
)}
</div><div>
${
  d.canManage
    ? card(
        'Create key',
        h`<form method="post" action="/app/developers/keys" novalidate>${csrfField(d.csrf)}
${field({ label: 'Name', name: 'name', required: true, placeholder: 'Reporting dashboard', error: d.fields?.name })}
<fieldset><legend>Scopes</legend>${SCOPES.map((s) => raw(field({ label: `${s} — ${SCOPE_LABELS[s]}`, name: 'scopes', type: 'checkbox', checked: s === 'read' }).value.replace('value="on"', `value="${s}"`)))}</fieldset>
${field({
  label: 'Expires in',
  name: 'expiresInDays',
  type: 'select',
  value: '90',
  options: [
    ['7', '7 days'],
    ['30', '30 days'],
    ['90', '90 days (recommended)'],
    ['365', '1 year'],
  ],
})}
${field({ label: 'For calls:write: I confirm calls placed with this key only reach people who consented', name: 'callingConsentAttested', type: 'checkbox', error: d.fields?.callingConsentAttested })}
<p class="hint">Effect: the key acts with the lowest role that covers its scopes, never above yours. You can revoke it at any time.</p>
${button('Create key', { variant: 'primary' })}</form>`,
      )
    : alertBox('info', 'Admins and owners can create keys.')
}
</div></div>`;
}

function devWebhooks(d: DevelopersData): Safe {
  return h`${d.newSecret ? alertBox('warning', 'Copy the signing secret now', h`<p>Used to verify <code>Codify-Signature</code>. Shown once.</p><code class="secret" id="wh-secret">${d.newSecret}</code><button class="btn btn-secondary" type="button" data-copy="wh-secret">Copy</button>`) : ''}
<div class="split"><div class="stack">
${
  d.subs.length
    ? d.subs.map((s) =>
        card(
          s.description || 'Endpoint',
          h`<p><code>${s.url}</code></p>
<p>${statusBadge(s.status === 'active' ? 'active' : 'paused', s.status)} ${JSON.parse(s.events_json).map((e: string) => badge(e === '*' ? 'all events' : e, 'neutral'))} ${s.include_transcript ? badge('Includes transcripts', 'warning') : badge('No transcripts', 'success')}</p>
${dl([
  ['Delivered', String(s.health.succeeded)],
  ['Retrying', String(s.health.failed + s.health.pending)],
  ['Dead-lettered', String(s.health.dead)],
  ['Max attempts', String(s.max_attempts)],
  ['Secret', s.secretMasked],
  [
    'Scope',
    s.agent_id ? (d.agents.find((a) => a.id === s.agent_id)?.name ?? 'One agent') : 'All agents',
  ],
])}
${
  d.canManage
    ? h`<div class="btn-row mt-2">
<form method="post" action="/app/developers/webhooks/${s.id}/test">${csrfField(d.csrf)}${button('Send signed test', { variant: 'secondary' })}</form>
<form method="post" action="/app/developers/webhooks/${s.id}/status">${csrfField(d.csrf)}<input type="hidden" name="status" value="${s.status === 'active' ? 'paused' : 'active'}">${button(s.status === 'active' ? 'Pause' : 'Resume', { variant: 'ghost' })}</form>
<form method="post" action="/app/developers/webhooks/${s.id}/rotate">${csrfField(d.csrf)}${button('Rotate secret', { variant: 'ghost', confirm: 'Rotate? Receivers must switch to the new secret immediately.' })}</form>
<form method="post" action="/app/developers/webhooks/${s.id}/delete">${csrfField(d.csrf)}${button('Delete', { variant: 'ghost', confirm: 'Delete this endpoint and its delivery history?' })}</form></div>`
    : ''
}`,
        ),
      )
    : emptyState('No webhook endpoints yet', 'Add an endpoint to receive signed events.')
}
${card(
  'Recent deliveries',
  table(
    ['When', 'Event', 'Status', 'Attempts', 'Last result', 'Next try', ''],
    d.deliveries.map(
      (
        x,
      ) => h`<tr><td>${time(x.created_at)}</td><td><code>${x.type}</code></td><td>${statusBadge(x.status === 'succeeded' ? 'completed' : x.status === 'dead' ? 'failed' : x.status === 'failed' ? 'no_answer' : 'queued', x.status)}</td><td class="num">${x.attempts}</td><td>${x.last_status_code ? `HTTP ${x.last_status_code}` : ''} ${x.last_error ?? ''}</td><td>${x.status === 'failed' || x.status === 'pending' ? time(x.next_attempt_at) : '—'}</td>
<td>${d.canManage && ['dead', 'failed', 'succeeded'].includes(x.status) ? h`<form method="post" action="/app/developers/deliveries/${x.id}/redeliver">${csrfField(d.csrf)}${button('Redeliver', { variant: 'ghost' })}</form>` : ''}</td></tr>`,
    ),
    {
      caption: 'Webhook deliveries',
      empty: emptyState(
        'No deliveries yet',
        'Deliveries appear when events occur or you send a test.',
      ),
    },
  ),
)}
</div><div class="stack">
${
  d.canManage
    ? card(
        'Add endpoint',
        h`<form method="post" action="/app/developers/webhooks" novalidate>${csrfField(d.csrf)}
${field({ label: 'URL (https)', name: 'url', required: true, placeholder: 'https://example.com/codify-events', error: d.fields?.url })}
${field({ label: 'Description', name: 'description', maxlength: 120 })}
<fieldset><legend>Events</legend>${raw(field({ label: 'All events, including future types', name: 'events', type: 'checkbox' }).value.replace('value="on"', 'value="*"'))}
${EVENT_TYPES.map((e) => raw(field({ label: `${e} — ${EVENT_LABELS[e]}`, name: 'events', type: 'checkbox', checked: e === 'call.completed' || e === 'lead.created' }).value.replace('value="on"', `value="${e}"`)))}
${d.fields?.events ? h`<p class="field-error">${d.fields.events}</p>` : ''}</fieldset>
${field({ label: 'Only for agent (optional)', name: 'agentId', type: 'select', value: '', options: [['', 'All agents'], ...d.agents.map((a) => [a.id, a.name] as [string, string])] })}
${field({ label: 'Include call transcripts (sends conversation text to this URL)', name: 'includeTranscript', type: 'checkbox', hint: 'Off by default. Only enable if the receiver is authorised to store transcripts.' })}
${field({ label: 'Max delivery attempts', name: 'maxAttempts', type: 'number', min: 1, max: 12, value: 8, hint: 'Backoff 30 s, 1, 2, 4… min (max 6 h), then dead-letter.' })}
${button('Add endpoint', { variant: 'primary' })}</form>`,
      )
    : ''
}
${card(
  'Verify signatures',
  h`<pre class="code">signed = timestamp + "." + rawBody
expected = "v1=" + hex(HMAC_SHA256(secret, signed))
compare(expected, header["Codify-Signature"])  // constant time
reject if |now - Codify-Timestamp| &gt; 300 s
dedupe on Codify-Event-Id</pre>`,
  { variant: 'subtle' },
)}
</div></div>`;
}

function devActivity(d: DevelopersData): Safe {
  return h`<form class="filters" method="get" action="/app/developers"><input type="hidden" name="tab" value="activity">${field(
    {
      label: 'Show',
      name: 'filter',
      type: 'select',
      value: d.activityFilter,
      options: [
        ['all', 'All requests'],
        ['ok', 'Succeeded'],
        ['error', 'Errors'],
      ],
    },
  )}${button('Filter')}</form>
${table(
  ['When', 'Key', 'Channel', 'Request', 'Status', 'Time', 'Request ID'],
  d.activity.map(
    (a) =>
      h`<tr><td>${time(a.created_at)}</td><td>${a.key_name ?? '—'}</td><td>${a.channel.toUpperCase()}</td><td><code>${a.method} ${a.path}</code></td><td>${a.status < 400 ? badge(String(a.status), 'success') : badge(String(a.status), 'danger')}</td><td class="num">${a.duration_ms} ms</td><td><code>${a.request_id.slice(0, 8)}</code></td></tr>`,
  ),
  {
    caption: 'API activity',
    empty: emptyState(
      'No requests yet',
      'Requests made with API keys appear here (paths only, no bodies).',
    ),
  },
)}`;
}

function devApps(d: DevelopersData): Safe {
  return h`<div class="split"><div class="stack">
${card(
  'Connect an AI assistant (MCP)',
  h`<p>Codify Voice exposes a Model Context Protocol endpoint. Assistants see only the tools your key's scopes allow; write tools always need a preview first and <code>confirm: true</code>.</p>
<p class="eyebrow mt-2">Server address</p><code class="secret" id="mcp-url">${d.baseUrl}/api/mcp</code><button class="btn btn-secondary mt-1" type="button" data-copy="mcp-url">Copy</button>
<p class="mt-2">Send header <code>Authorization: Bearer cvk_…</code>. Transport: JSON-RPC 2.0 over HTTP POST (no streaming).</p>`,
)}
${card(
  'Tools',
  table(
    ['Tool', 'Kind', 'Scope', 'What it does'],
    d.tools.map(
      (t) =>
        h`<tr><td><code>${t.name}</code></td><td>${badge(t.kind, t.kind === 'read' ? 'neutral' : 'accent')}</td><td><code>${t.scope}</code></td><td>${t.description}</td></tr>`,
    ),
    { caption: 'MCP tools' },
  ),
)}
</div><div>${card('Why fewer tools', h`<p>We expose a small set of tools that share the dashboard's tenant, consent, billing and audit rules, and add more as real usage requires. There is no destructive erase tool.</p>`, { variant: 'subtle' })}</div></div>`;
}

const ENDPOINTS: Array<[string, string, string, string]> = [
  ['GET', '/api/agents', 'read', 'List agents'],
  ['POST', '/api/agents', 'session', 'Create agent draft'],
  ['GET', '/api/agents/:id/draft', 'read', 'Draft + ETag "rev-N"'],
  [
    'PATCH',
    '/api/agents/:id/draft',
    'agents:write',
    'Save draft (If-Match or body.revision; 409 on conflict)',
  ],
  ['POST', '/api/agents/:id/validate', 'agents:write', 'Blockers and warnings'],
  [
    'POST',
    '/api/agents/:id/publish',
    'agents:write',
    'Preview (no confirm) → confirm:true + previewToken',
  ],
  ['POST', '/api/agents/:id/rollback', 'agents:write', 'Preview → confirm'],
  ['GET', '/api/agents/:id/versions', 'read', 'Immutable versions and deployments'],
  ['GET', '/api/agents/:id/readiness', 'read', 'Readiness checklist'],
  ['POST', '/api/rehearsals', 'agents:write', 'Start isolated rehearsal'],
  ['POST', '/api/rehearsals/:id/turn', 'agents:write', 'Send a caller turn'],
  ['GET', '/api/conversations', 'read', 'Cursor-paginated calls'],
  ['GET', '/api/conversations/:id', 'read', 'Transcript, actions, outcome, usage, timeline'],
  ['GET', '/api/leads', 'read', 'Leads'],
  ['POST', '/api/call-jobs', 'calls:write', 'Queue consented call (idempotencyKey required)'],
  ['PATCH', '/api/call-jobs/:id', 'calls:write', '{"action":"cancel"|"retry"}'],
  ['GET', '/api/metrics', 'read', 'Metrics with denominators'],
  ['GET', '/api/billing/balance', 'read', 'Balance in paise'],
  ['GET', '/api/campaigns', 'read', 'Campaigns'],
  ['POST', '/api/mcp', 'read+', 'MCP JSON-RPC'],
  [
    'POST',
    '/api/webhooks/sources/:sourceId',
    'signature',
    'Lead intake (HMAC, 300 s window, dedupe on event_id)',
  ],
];

function devDocs(d: DevelopersData): Safe {
  return h`${card('Conventions', h`<ul><li>Base URL <code>${d.baseUrl}</code>. JSON in and out; responses are <code>{"data": …, "request_id": …}</code>.</li><li>Errors: <code>{"error": {"code", "message", "fields", "request_id"}}</code>. 400 typed field errors · 401 bad key · 403 scope · 404 not found (also for other workspaces' ids) · 409 conflict/stale preview · 429 rate limit (120/min/key, <code>Retry-After</code>).</li><li>Money is integer paise. Times are UTC ISO-8601.</li></ul>`)}
${card(
  'Endpoints',
  table(
    ['Method', 'Path', 'Scope', 'Notes'],
    ENDPOINTS.map(
      ([m, p, s, n]) =>
        h`<tr><td><code>${m}</code></td><td><code>${p}</code></td><td><code>${s}</code></td><td>${n}</td></tr>`,
    ),
    { caption: 'API endpoints' },
  ),
)}
${card('Call lifecycle', h`<p><strong>Job</strong>: queued → leased → dialing → connected → completed · or no_answer / busy / failed / canceled / blocked. Retries only for no_answer and busy, within max attempts, after eligibility re-check.</p><p><strong>Session</strong>: initializing → ringing → answered → conversation → terminated → finalizing → finalized. Late or duplicate provider events never move a session backwards or charge twice.</p>`, { variant: 'subtle' })}
${card(
  'Events',
  table(
    ['Type', 'Meaning'],
    EVENT_TYPES.map((e) => h`<tr><td><code>${e}</code></td><td>${EVENT_LABELS[e]}</td></tr>`),
    { caption: 'Event types' },
  ),
)}`;
}

// ------------------------------------------------------------------ contacts

export interface ContactsData {
  csrf: string;
  canManage: boolean;
  lists: Array<{
    id: string;
    name: string;
    members: number;
    consented: number;
    created_at: string;
  }>;
  open: { id: string; name: string } | null;
  members: Array<{
    id: string;
    name: string;
    phone: string;
    consent: boolean;
    suppressed: boolean;
    added_at: string;
  }>;
  preview: {
    importId: string;
    rows: PreviewRow[];
    accepted: number;
    rejected: number;
    duplicates: number;
    withConsent: number;
  } | null;
  importTab: string;
  notice: Safe;
  fields?: Record<string, string>;
  message?: string;
}

export function contactsPage(d: ContactsData): Safe {
  return h`${pageHeader(d.open ? d.open.name : 'Contacts & lists', {
    crumbs: d.open
      ? [
          ['Contacts', '/app/contacts'],
          [d.open.name, null],
        ]
      : undefined,
    subtitle:
      'Import, validate and deduplicate contacts. Only contacts with recorded consent can be called by campaigns.',
  })}
${d.notice}${d.fields || d.message ? errorSummary(d.fields, d.message) : ''}
${d.open ? listDetail(d) : listIndex(d)}`;
}

function listIndex(d: ContactsData): Safe {
  return h`<div class="split"><div>${table(
    ['List', 'Contacts', 'With consent', 'Created'],
    d.lists.map(
      (l) =>
        h`<tr><td><a href="/app/contacts?list=${l.id}"><strong>${l.name}</strong></a></td><td class="num">${l.members}</td><td class="num">${l.consented ?? 0}</td><td>${time(l.created_at)}</td></tr>`,
    ),
    {
      caption: 'Contact lists',
      empty: emptyState('No lists yet', 'Create a list, then add contacts by hand, paste or CSV.'),
    },
  )}</div>
<div>${d.canManage ? card('New list', h`<form method="post" action="/app/contacts/lists">${csrfField(d.csrf)}${field({ label: 'List name', name: 'name', required: true, error: d.fields?.name })}${button('Create list', { variant: 'primary' })}</form>`) : ''}</div></div>`;
}

function listDetail(d: ContactsData): Safe {
  const l = d.open!;
  const it = d.importTab;
  const tabHref = (k: string) => `/app/contacts?list=${l.id}&add=${k}`;
  return h`<div class="split"><div class="stack">
${d.preview ? importPreview(d) : ''}
${table(
  ['Name', 'Phone', 'Consent', 'DNC', 'Added', ''],
  d.members.map(
    (m) =>
      h`<tr><td>${m.name}</td><td class="tabular">${m.phone}</td><td>${m.consent ? badge('Recorded', 'success') : badge('None — will be skipped', 'warning')}</td><td>${m.suppressed ? badge('Do not call', 'danger') : '—'}</td><td>${time(m.added_at)}</td><td>${d.canManage ? h`<form method="post" action="/app/contacts/lists/${l.id}/remove">${csrfField(d.csrf)}<input type="hidden" name="contactId" value="${m.id}">${button('Remove', { variant: 'ghost' })}</form>` : ''}</td></tr>`,
  ),
  {
    caption: `${l.name} members`,
    empty: emptyState('This list is empty', 'Add contacts with the form on the right.'),
  },
)}
</div><div class="stack">${
    d.canManage
      ? card(
          'Add contacts',
          h`${tabs(
            [
              { key: 'single', label: 'Add one', href: tabHref('single') },
              { key: 'paste', label: 'Paste', href: tabHref('paste') },
              { key: 'csv', label: 'CSV', href: tabHref('csv') },
            ],
            it,
            'Add method',
          )}
<form method="post" action="/app/contacts/lists/${l.id}/preview" novalidate>${csrfField(d.csrf)}<input type="hidden" name="source" value="${it}">
${
  it === 'single'
    ? h`${field({ label: 'Name', name: 'name', required: true })}${field({ label: 'Phone', name: 'phone', type: 'tel', required: true, inputmode: 'tel' })}${field({ label: 'Consent wording the person agreed to (leave empty if none)', name: 'consentText', type: 'textarea', rows: 2 })}${field({ label: 'Consent captured at (ISO date/time)', name: 'consentAt', placeholder: '2025-01-15T10:30:00+05:30' })}`
    : it === 'paste'
      ? field({
          label: 'One contact per line: name, phone',
          name: 'text',
          type: 'textarea',
          rows: 8,
          required: true,
          hint: 'Pasted contacts have no consent evidence, so campaigns will skip them until consent is recorded.',
          error: d.fields?.text,
        })
      : h`<div class="field"><label for="csvfile">CSV file</label><input id="csvfile" type="file" accept=".csv,text/csv" data-file-to="csvtext"></div>${raw(
          field({
            label: 'CSV content',
            name: 'text',
            type: 'textarea',
            rows: 8,
            required: true,
            hint: 'Header row required: name, phone, consent_text, consent_captured_at. Max 5,000 rows.',
            error: d.fields?.text,
          })
            .value.replace(/id="f-text-\d+"/, 'id="csvtext"')
            .replace(/for="f-text-\d+"/, 'for="csvtext"'),
        )}`
}
${button('Preview import', { variant: 'primary' })}<p class="hint">Nothing is saved until you confirm the preview.</p></form>`,
        )
      : ''
  }</div></div>`;
}

function importPreview(d: ContactsData): Safe {
  const p = d.preview!;
  return card(
    'Import preview',
    h`<div class="grid grid-4 mb-3">${metric('Will add', String(p.accepted))}${metric('With valid consent', String(p.withConsent))}${metric('Duplicates', String(p.duplicates))}${metric('Rejected', String(p.rejected))}</div>
${table(
  ['Line', 'Name', 'Phone', 'Result', 'Consent', 'DNC'],
  p.rows
    .slice(0, 100)
    .map(
      (r) =>
        h`<tr><td class="num">${r.line}</td><td>${r.name}</td><td class="tabular">${r.phone ?? r.rawPhone}</td><td>${r.status === 'accepted' ? badge('Add', 'success') : r.status === 'duplicate' ? badge(r.reason ?? 'Duplicate', 'neutral') : badge(r.reason ?? 'Rejected', 'danger')}</td><td>${r.consentProblem ? badge(r.consentProblem.replace(/_/g, ' '), 'warning') : badge('Valid', 'success')}</td><td>${r.suppressed ? badge('On DNC', 'danger') : '—'}</td></tr>`,
    ),
  { caption: 'Import preview rows' },
)}
${p.rows.length > 100 ? h`<p class="muted">Showing 100 of ${p.rows.length} rows.</p>` : ''}
<form method="post" action="/app/contacts/imports/${p.importId}/commit" class="mt-3">${csrfField(d.csrf)}<input type="hidden" name="listId" value="${d.open!.id}">${button(`Add ${p.accepted} contact(s)`, { variant: 'primary', disabled: p.accepted === 0, disabledReason: p.accepted === 0 ? 'No new valid rows.' : undefined })} <a class="btn btn-ghost" href="/app/contacts?list=${d.open!.id}">Discard</a></form>`,
    { variant: 'subtle' },
  );
}

// ------------------------------------------------------------------ campaigns

export interface CampaignsData {
  csrf: string;
  canManage: boolean;
  canLaunch: boolean;
  campaigns: CampaignView[];
  open: CampaignView | null;
  preview: CampaignPreview | null;
  editing: boolean;
  agents: Array<{ id: string; name: string; outbound: boolean }>;
  lists: Array<{ id: string; name: string; members: number; consented: number }>;
  values: Record<string, unknown> | null;
  notice: Safe;
  fields?: Record<string, string>;
  message?: string;
}

export function campaignsPage(d: CampaignsData): Safe {
  if (d.editing) return campaignForm(d);
  if (d.open) return campaignDetail(d);
  return h`${pageHeader('Campaigns', { subtitle: 'Bulk outbound calling to consented contacts with schedule, capacity, retries and an explicit launch gate.', actions: d.canManage ? linkButton('New campaign', '/app/campaigns?new=1', 'primary', 'megaphone') : undefined })}
${d.notice}
${alertBox('info', 'Simulated calling', 'Campaign calls are placed by the simulator. No real phone call is made in this build.')}
${table(
  ['Campaign', 'Agent', 'List', 'Status', 'Progress', 'Created'],
  d.campaigns.map(
    (c) =>
      h`<tr><td><a href="/app/campaigns?open=${c.id}"><strong>${c.name}</strong></a></td><td>${c.agent_name}</td><td>${c.list_name ?? '—'}</td><td>${statusBadge(c.status === 'running' ? 'active' : c.status === 'scheduled' ? 'queued' : c.status, c.status)}</td><td>${progressText(c)}</td><td>${time(c.created_at)}</td></tr>`,
  ),
  {
    caption: 'Campaigns',
    empty: emptyState(
      'No campaigns yet',
      'Create a list of consented contacts first, then a campaign.',
      d.canManage ? linkButton('New campaign', '/app/campaigns?new=1', 'primary') : undefined,
    ),
  },
)}`;
}

function progressText(c: CampaignView): string {
  const p = c.progress;
  const total = Object.entries(p)
    .filter(([k]) => k !== 'blocked_at_launch')
    .reduce((n, [, v]) => n + v, 0);
  if (!total) return c.status === 'draft' || c.status === 'validated' ? 'Not launched' : '—';
  return `${p.completed ?? 0} completed · ${(p.queued ?? 0) + (p.leased ?? 0) + (p.dialing ?? 0)} pending · ${(p.no_answer ?? 0) + (p.busy ?? 0) + (p.failed ?? 0)} unreached · ${p.canceled ?? 0} canceled`;
}

function campaignForm(d: CampaignsData): Safe {
  const v = d.values ?? {};
  const cfg = (v.config ?? {}) as Record<string, unknown>;
  const f = d.fields ?? {};
  const days = (cfg.days as string[]) ?? ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const isEdit = !!d.open;
  return h`${pageHeader(isEdit ? `Edit ${d.open!.name}` : 'New campaign', {
    crumbs: [
      ['Campaigns', '/app/campaigns'],
      [isEdit ? 'Edit' : 'New', null],
    ],
    subtitle: 'Draft only. Nothing is queued until you preview and confirm the launch.',
  })}
${d.fields || d.message ? errorSummary(d.fields, d.message) : ''}
<form method="post" action="${isEdit ? `/app/campaigns/${d.open!.id}/edit` : '/app/campaigns'}" class="stack maxw-form" novalidate>${csrfField(d.csrf)}${isEdit ? h`<input type="hidden" name="revision" value="${d.open!.revision}">` : ''}
<fieldset><legend>1 · Who</legend>
${field({ label: 'Campaign name', name: 'name', value: String(v.name ?? ''), required: true, error: f.name })}
${field({ label: 'Agent', name: 'agentId', type: 'select', value: String(v.agentId ?? d.agents[0]?.id ?? ''), options: d.agents.map((a) => ({ value: a.id, label: `${a.name}${a.outbound ? '' : ' (outbound not enabled in live version)'}` })) })}
${field({ label: 'Contact list', name: 'listId', type: 'select', value: String(v.listId ?? ''), options: [['', 'Choose a list'], ...d.lists.map((l) => [l.id, `${l.name} · ${l.members} contacts, ${l.consented ?? 0} with consent`] as [string, string])], hint: 'Manage lists under Contacts.' })}
</fieldset>
<fieldset><legend>2 · Purpose</legend>${field({ label: 'Why are you calling?', name: 'config[purpose]', type: 'textarea', rows: 2, value: String(cfg.purpose ?? 'Follow up on appointment enquiries from consented contacts.'), error: f['config.purpose'], hint: 'Shown in the launch review and audit log. Must match what contacts agreed to.' })}</fieldset>
<fieldset><legend>3 · When</legend><div class="form-grid">
${field({ label: 'Time zone', name: 'config[timezone]', value: String(cfg.timezone ?? 'Asia/Kolkata'), error: f['config.timezone'] })}
${field({ label: 'Window starts', name: 'config[windowStart]', value: String(cfg.windowStart ?? '10:00'), error: f['config.windowStart'] })}
${field({ label: 'Window ends', name: 'config[windowEnd]', value: String(cfg.windowEnd ?? '18:00'), error: f['config.windowEnd'] })}
${field({ label: 'Start no earlier than (optional)', name: 'config[startAt]', value: String(cfg.startAt ?? ''), placeholder: '2025-02-01T10:00:00+05:30', error: f['config.startAt'] })}</div>
<p class="field-label">Calling days</p><div class="btn-row">${WEEKDAYS.map((w) => raw(field({ label: w.toUpperCase(), name: 'config[days]', type: 'checkbox', checked: days.includes(w) }).value.replace('value="on"', `value="${w}"`)))}</div>${f['config.days'] ? h`<p class="field-error">${f['config.days']}</p>` : ''}
${field({ label: 'Holidays — never call on (YYYY-MM-DD, comma separated)', name: 'holidaysText', value: ((cfg.holidays as string[]) ?? []).join(', '), error: f['config.holidays'] })}
${field({ label: 'Skip numbers called in the last (hours)', name: 'config[skipRecentHours]', type: 'number', min: 0, max: 720, value: Number(cfg.skipRecentHours ?? 24) })}</fieldset>
<fieldset><legend>4 · Capacity and retries</legend><div class="form-grid">
${field({ label: 'Calls at once', name: 'config[maxConcurrent]', type: 'number', min: 1, max: 20, value: Number(cfg.maxConcurrent ?? 2), hint: 'Instant leads are always served first; inbound lines have separate capacity.' })}
${field({ label: 'Attempts per contact', name: 'config[maxAttempts]', type: 'number', min: 1, max: 3, value: Number(cfg.maxAttempts ?? 2), hint: 'Retries only after no answer or busy.' })}
${field({ label: 'Retry after (minutes)', name: 'config[retryAfterMin]', type: 'number', min: 15, max: 1440, value: Number(cfg.retryAfterMin ?? 60) })}</div></fieldset>
<div class="btn-row">${button(isEdit ? 'Save draft' : 'Create draft', { variant: 'primary' })}<a class="btn btn-ghost" href="/app/campaigns">Cancel</a></div></form>`;
}

function campaignDetail(d: CampaignsData): Safe {
  const c = d.open!;
  const p = d.preview;
  const cfg = c.config;
  const draft = c.status === 'draft' || c.status === 'validated';
  return h`${pageHeader(c.name, {
    crumbs: [
      ['Campaigns', '/app/campaigns'],
      [c.name, null],
    ],
    subtitle: cfg.purpose,
    actions: h`${statusBadge(c.status === 'running' ? 'active' : c.status === 'scheduled' ? 'queued' : c.status, c.status)} ${draft && d.canManage ? linkButton('Edit', `/app/campaigns?open=${c.id}&edit=1`, 'secondary') : ''}`,
  })}
${d.notice}${d.message ? errorSummary(d.fields, d.message) : ''}
<div class="split"><div class="stack">
${
  draft && p
    ? card(
        'Launch review',
        h`
<div class="grid grid-3 mb-3">${metric('Eligible contacts', String(p.eligible), `of ${p.total} in the list`, { variant: 'inverse' })}${metric('Cost bound', inr(p.costBoundPaise), `${inr(p.costPerCallMaxPaise)} max per call × ${p.eligible} × ${cfg.maxAttempts} attempts`)}${metric('Available balance', inr(p.availablePaise), 'simulated')}</div>
${Object.keys(p.blocked).length ? h`<p><strong>Will be skipped:</strong> ${Object.entries(p.blocked).map(([k, n]) => badge(`${k}: ${n}`, 'warning'))}</p>` : ''}
<h3 class="mt-3">Prerequisites</h3><ul class="checklist">${p.prerequisites.map((x) => h`<li class="${x.ok ? 'done' : 'todo'}">${icon(x.ok ? 'check' : 'x')}<span>${x.label}${!x.ok && x.detail ? h` <span class="muted">(${x.detail})</span>` : ''}</span><span class="sr-only">${x.ok ? ' (met)' : ' (not met)'}</span></li>`)}</ul>
<p class="mt-2">First calling window: ${p.firstWindow ? time(p.firstWindow, cfg.timezone) : '—'} (${cfg.timezone}).</p>
${
  p.canLaunch && p.previewToken && d.canLaunch
    ? h`<form method="post" action="/app/campaigns/${c.id}/launch" class="mt-3">${csrfField(d.csrf)}<input type="hidden" name="previewToken" value="${p.previewToken}">
${field({ label: `I confirm all ${p.eligible} eligible contacts consented to be called for: “${cfg.purpose}”`, name: 'consentAttested', type: 'checkbox', error: d.fields?.consentAttested })}
${button(`Launch campaign (${p.eligible} calls, simulated)`, { variant: 'primary', icon: 'play' })}<p class="hint">The review expires in 10 minutes and becomes invalid if the campaign changes.</p></form>`
    : alertBox(
        'warning',
        'Not ready to launch',
        d.canLaunch
          ? 'Resolve the unmet prerequisites above.'
          : 'Only admins and owners can launch campaigns.',
      )
}
${
  p.sample.length
    ? table(
        ['Contact', 'Decision'],
        p.sample.map(
          (s) =>
            h`<tr><td>${s.name}</td><td>${s.eligible ? badge('Will call', 'success') : badge(s.reason?.replace(/_/g, ' ') ?? 'Skipped', 'warning')}</td></tr>`,
        ),
        { caption: 'Audience sample' },
      )
    : ''
}`,
      )
    : ''
}
${!draft ? card('Progress', h`<p>${progressText(c)}</p>${dl(Object.entries(c.progress).map(([k, v]) => [k.replace(/_/g, ' '), String(v)] as [string, string]))}<p class="mt-2"><a href="/app/calling/instant?tab=queue">Open the call queue</a> · <a href="/app/results/conversations?direction=outbound">Outbound conversations</a></p>`) : ''}
</div><div class="stack">
${card(
  'Settings',
  dl([
    ['Agent', c.agent_name],
    ['List', c.list_name ?? '—'],
    ['Window', `${cfg.windowStart}–${cfg.windowEnd} ${cfg.timezone}`],
    ['Days', cfg.days.join(', ')],
    ['Holidays', cfg.holidays.join(', ') || 'None'],
    ['Calls at once', String(cfg.maxConcurrent)],
    ['Attempts', String(cfg.maxAttempts)],
    ['Retry after', `${cfg.retryAfterMin} min`],
    ['Skip recently called', `${cfg.skipRecentHours} h`],
  ]),
  { variant: 'subtle' },
)}
${
  d.canManage && !['completed', 'canceled'].includes(c.status)
    ? card(
        'Controls',
        h`<div class="stack">
${c.status === 'running' || c.status === 'scheduled' ? h`<form method="post" action="/app/campaigns/${c.id}/pause">${csrfField(d.csrf)}${button('Pause', { icon: 'pause' })}<p class="hint">Stops new dial attempts immediately; calls in progress finish.</p></form>` : ''}
${c.status === 'paused' ? h`<form method="post" action="/app/campaigns/${c.id}/resume">${csrfField(d.csrf)}${button('Resume', { icon: 'play' })}</form>` : ''}
<form method="post" action="/app/campaigns/${c.id}/cancel">${csrfField(d.csrf)}${button('Cancel campaign', { variant: 'danger', confirm: 'Cancel? All queued calls are canceled. This cannot be undone.' })}</form></div>`,
      )
    : ''
}
</div></div>`;
}
