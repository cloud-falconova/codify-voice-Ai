import type { NumberRow, RouteRow, RouteStatus, SimulationResult } from '../../domain/inbound.ts';
import type { JobView, SourceRow } from '../../domain/instant.ts';
import { REJECTION_TEXT } from '../../domain/instant.ts';
import type { ConversationListRow } from '../../domain/conversations.ts';
import type { Metrics } from '../../domain/metrics.ts';
import { formatRatio } from '../../domain/metrics.ts';
import {
  alertBox,
  badge,
  button,
  card,
  csrfField,
  emptyState,
  field,
  inr,
  metric,
  pageHeader,
  statusBadge,
  table,
  tabs,
  time,
} from '../components.ts';
import { h, type Safe } from '../html.ts';

export interface InboundPageData {
  tab: 'overview' | 'calls' | 'messages' | 'missed';
  csrf: string;
  canManage: boolean;
  canSimulate: boolean;
  status: { routes: RouteStatus[]; summary: string };
  numbers: NumberRow[];
  routes: RouteRow[];
  agents: Array<{ id: string; name: string }>;
  calls: ConversationListRow[];
  callbacks: Array<{
    id: string;
    session_id: string | null;
    phone: string;
    reason: string;
    status: string;
    created_at: string;
  }>;
  hoursText: string;
  maxCostPaise: number | null;
  sim: SimulationResult | null;
  notice: Safe;
  error?: string;
}

export function inboundPage(d: InboundPageData): Safe {
  const missed = d.calls.filter((c) => !c.connected);
  const answered = d.calls.filter((c) => c.connected);
  return h`${pageHeader('Inbound calling', { subtitle: 'Route a simulated number to a published agent, then run simulated calls through the real signed-webhook path.' })}
${d.notice}${d.error ? alertBox('danger', 'Could not run the simulation', d.error) : ''}
${tabs(
  [
    { key: 'overview', label: 'Overview', href: '/app/calling/inbound' },
    {
      key: 'calls',
      label: 'Calls',
      href: '/app/calling/inbound?tab=calls',
      count: answered.length,
    },
    {
      key: 'messages',
      label: 'Messages',
      href: '/app/calling/inbound?tab=messages',
      count: d.callbacks.filter((c) => c.reason.startsWith('Caller')).length,
    },
    {
      key: 'missed',
      label: 'Missed',
      href: '/app/calling/inbound?tab=missed',
      count: missed.length,
    },
  ],
  d.tab,
  'Inbound sections',
)}
${d.tab === 'overview' ? overview(d) : d.tab === 'calls' ? callsTable(answered, 'Answered calls') : d.tab === 'missed' ? callsTable(missed, 'Missed calls') : messages(d)}`;
}

function overview(d: InboundPageData): Safe {
  const anyAnswering = d.status.routes.some((r) => r.answering);
  return h`<div class="grid grid-3 mb-3">
${metric('Line status', anyAnswering ? 'Answering' : 'Not answering', d.status.summary, { variant: 'inverse', iconName: 'phoneIn' })}
${metric('Simulated numbers', String(d.numbers.length), 'non-dialable, simulator only', { iconName: 'list' })}
${metric('Max cost per call', d.maxCostPaise === null ? '—' : inr(d.maxCostPaise), 'at max duration, illustrative rate', { iconName: 'wallet' })}
</div>
<div class="split"><div class="stack">
${card(
  'Routes',
  d.status.routes.length
    ? table(
        ['Number', 'Agent', 'Status', 'Hours', 'Fallback'],
        d.status.routes.map(
          (r) =>
            h`<tr><td class="tabular">${r.e164} ${badge('Simulated', 'sim')}</td><td>${r.agentName}</td><td>${r.answering ? badge('Answering', 'success') : r.reasons.length ? h`${badge('Not answering', 'danger')}<ul>${r.reasons.map((x) => h`<li>${x}</li>`)}</ul>` : badge('Closed: fallback active', 'warning')}</td><td>${r.withinHours ? 'Open now' : 'Outside business hours'}</td><td>${r.fallback.replace('_', ' ')}</td></tr>`,
        ),
        { caption: 'Routes' },
      )
    : emptyState('No routes', 'Add a simulated number and route it to a published agent.'),
)}
${
  d.canSimulate && d.routes.length
    ? card(
        'Run a simulated inbound call',
        h`<form method="post" action="/app/calling/inbound/simulate">${csrfField(d.csrf)}
<div class="form-grid">
${field({ label: 'Line', name: 'routeId', type: 'select', value: d.routes[0].id, options: d.routes.map((r) => [r.id, `${r.e164} → ${r.agent_name}`] as [string, string]) })}
${field({
  label: 'Caller language (default script)',
  name: 'language',
  type: 'select',
  value: 'te-IN',
  options: [
    ['te-IN', 'Telugu'],
    ['en-IN', 'English'],
  ],
})}
${field({
  label: 'Webhook delivery',
  name: 'delivery',
  type: 'select',
  value: 'normal',
  options: [
    ['normal', 'Normal'],
    ['replay', 'Replay every event (duplicates)'],
    ['late_events', 'Late/out-of-order events after hang-up'],
  ],
})}
${field({
  label: 'Calendar scenario',
  name: 'calendarScenario',
  type: 'select',
  value: 'normal',
  options: [
    ['normal', 'Normal'],
    ['calendar_timeout', 'Timeout'],
    ['calendar_error', 'Error'],
    ['no_slots', 'No slots'],
  ],
})}
</div>
${field({ label: 'Caller script (optional, one line per turn)', name: 'script', type: 'textarea', rows: 4, hint: 'Leave empty to use the default booking script for the selected language.' })}
${button('Simulate call', { variant: 'primary', icon: 'play' })}
<p class="hint">Events are HMAC-signed with this workspace’s simulator secret and delivered to the same handler as <code>POST /api/webhooks/telephony/fake</code>. No real call is placed.</p></form>`,
      )
    : ''
}
${
  d.sim
    ? card(
        'Last simulation',
        h`<p>${d.sim.outcome} ${d.sim.sessionId ? h`<a href="/app/results/conversations?open=${d.sim.sessionId}">Open conversation</a>` : ''}</p>
${table(
  ['Event', 'HTTP', 'Result'],
  d.sim.deliveries.map(
    (x) =>
      h`<tr><td><code>${x.type}</code></td><td class="num">${x.status}</td><td>${x.result}</td></tr>`,
  ),
  { caption: 'Webhook deliveries' },
)}`,
      )
    : ''
}
</div><div class="stack">
${
  d.canManage
    ? card(
        'Numbers',
        h`${d.numbers.length ? h`<ul class="issue-list">${d.numbers.map((n) => h`<li class="tabular">${n.e164} · ${n.label} ${statusBadge(n.status === 'active' ? 'active' : 'paused', n.status)}</li>`)}</ul>` : h`<p class="muted">No numbers yet.</p>`}
<form method="post" action="/app/calling/inbound/numbers" class="mt-2">${csrfField(d.csrf)}${field({ label: 'Label', name: 'label', value: 'Front desk line' })}${button('Add simulated number')}<p class="hint">Real number purchase is P1 and needs an approved provider, KYC and launch approval.</p></form>`,
      )
    : ''
}
${
  d.canManage && d.numbers.length
    ? card(
        'Route a number',
        h`<form method="post" action="/app/calling/inbound/routes">${csrfField(d.csrf)}
${field({ label: 'Number', name: 'phoneNumberId', type: 'select', value: d.numbers[0].id, options: d.numbers.map((n) => [n.id, n.e164] as [string, string]) })}
${field({ label: 'Agent', name: 'agentId', type: 'select', value: d.agents[0]?.id ?? '', options: d.agents.map((a) => [a.id, a.name] as [string, string]) })}
${field({ label: 'Enabled', name: 'enabled', type: 'checkbox', checked: true })}
${field({ label: 'Only answer within business hours', name: 'respectBusinessHours', type: 'checkbox', checked: true, hint: 'Hours are set in Settings → Organization.' })}
${field({
  label: 'Fallback when closed/busy',
  name: 'fallback',
  type: 'select',
  value: 'take_message',
  options: [
    ['take_message', 'Create callback task'],
    ['human_transfer', 'Human transfer (P1, falls back to callback)'],
    ['reject', 'Reject'],
  ],
})}
${field({ label: 'Max concurrent calls', name: 'maxConcurrent', type: 'number', min: 1, max: 50, value: 2 })}
${button('Save route', { variant: 'primary' })}</form>`,
      )
    : ''
}
${card('Business hours', h`<pre class="code">${d.hoursText}</pre><p><a href="/app/settings?tab=organization">Edit hours</a></p>`, { variant: 'subtle' })}
</div></div>`;
}

function callsTable(rows: ConversationListRow[], caption: string): Safe {
  return table(
    ['Started', 'Agent', 'Caller', 'Status', 'Outcome', 'Duration', 'Cost'],
    rows.map(
      (c) =>
        h`<tr><td><a href="/app/results/conversations?open=${c.id}">${time(c.started_at)}</a></td><td>${c.agent_name} <span class="muted">v${c.version_number}</span></td><td class="tabular">${c.caller}</td><td>${statusBadge(c.status)} ${c.mode === 'simulated' ? badge('Simulated', 'sim') : ''}</td><td>${c.disposition ? statusBadge(c.disposition) : '—'} <span class="muted">${c.end_reason ?? ''}</span></td><td class="num">${c.duration_sec ?? 0}s</td><td class="num">${inr(c.billed_paise)}</td></tr>`,
    ),
    {
      caption,
      empty: emptyState(
        `No ${caption.toLowerCase()}`,
        'Run a simulated call from the Overview tab.',
      ),
    },
  );
}

function messages(d: InboundPageData): Safe {
  return h`${alertBox('info', 'Callback tasks', 'Created when a caller asks for a person, an answer is unknown, a booking cannot be confirmed, or a call reaches the fallback. Calling back is a human task; nothing is dialled automatically.')}
${table(
  ['Created', 'Caller', 'Reason', 'Status', ''],
  d.callbacks.map(
    (c) =>
      h`<tr><td>${time(c.created_at)}</td><td class="tabular">${c.phone}</td><td>${c.reason}</td><td>${statusBadge(c.status)}</td><td class="btn-row">${c.session_id ? h`<a href="/app/results/conversations?open=${c.session_id}">Conversation</a>` : ''}${d.canSimulate ? h`<form method="post" action="/app/callbacks/${c.id}">${csrfField(d.csrf)}${button('Mark done', { variant: 'ghost', name: 'status', value: 'done' })}</form>` : ''}</td></tr>`,
  ),
  {
    caption: 'Callback tasks',
    empty: emptyState(
      'No open callback tasks',
      'They appear after simulated calls that need a human.',
    ),
  },
)}`;
}

// ------------------------------------------------------------------ instant

export interface InstantPageData {
  tab: 'activity' | 'analytics' | 'queue' | 'sources';
  csrf: string;
  canManage: boolean;
  canOperate: boolean;
  agents: Array<{ id: string; name: string; instant: boolean; live: boolean }>;
  sources: Array<SourceRow & { agent_name: string; events: number }>;
  events: Array<{
    id: string;
    source_id: string;
    external_id: string;
    result: string;
    result_detail: string | null;
    lead_id: string | null;
    received_at: string;
  }>;
  jobs: JobView[];
  metrics: Metrics;
  newSecret: { sourceId: string; secret: string } | null;
  lastResult: {
    result: string;
    reason: string | null;
    jobId: string | null;
    runAt: string | null;
  } | null;
  publicBaseUrl: string;
  maxCostPaise: number | null;
  notice: Safe;
  error?: string;
  idempotencyKey: string;
  queueFilter: string;
}

export function instantPage(d: InstantPageData): Safe {
  return h`${pageHeader('Instant calling', { subtitle: 'Call consented leads quickly. Every lead passes consent, do-not-call, hours, recent-contact, cap and budget checks — at intake and again right before dialing.' })}
${d.notice}${d.error ? alertBox('danger', d.error) : ''}
${d.lastResult ? resultBox(d.lastResult) : ''}
${tabs(
  [
    { key: 'activity', label: 'Activity', href: '/app/calling/instant' },
    { key: 'analytics', label: 'Analytics', href: '/app/calling/instant?tab=analytics' },
    {
      key: 'queue',
      label: 'Queue',
      href: '/app/calling/instant?tab=queue',
      count: d.jobs.filter((j) => ['queued', 'leased', 'dialing', 'blocked'].includes(j.status))
        .length,
    },
    {
      key: 'sources',
      label: 'Sources',
      href: '/app/calling/instant?tab=sources',
      count: d.sources.length,
    },
  ],
  d.tab,
  'Instant sections',
)}
${d.tab === 'activity' ? activity(d) : d.tab === 'analytics' ? analytics(d) : d.tab === 'queue' ? queue(d) : sources(d)}`;
}

function resultBox(r: NonNullable<InstantPageData['lastResult']>): Safe {
  if (r.result === 'rejected')
    return alertBox(
      'warning',
      'Lead not queued',
      REJECTION_TEXT[r.reason ?? ''] ?? r.reason ?? 'Not eligible',
    );
  if (r.result === 'duplicate')
    return alertBox(
      'info',
      'Duplicate request',
      'This request was already received; the existing job was returned and no second call was queued.',
    );
  return alertBox(
    'success',
    r.result === 'scheduled' ? 'Queued for the next business-hours window' : 'Queued',
    h`Job <code>${r.jobId ?? ''}</code> · runs at ${time(r.runAt)}. The worker re-checks eligibility before dialing (simulated).`,
  );
}

function activity(d: InstantPageData): Safe {
  const eligible = d.agents.filter((a) => a.instant && a.live);
  return h`<div class="split"><div class="stack">
${card(
  'Recent source events',
  table(
    ['Received', 'Event ID', 'Result', 'Reason'],
    d.events.map(
      (e) =>
        h`<tr><td>${time(e.received_at)}</td><td><code>${e.external_id}</code></td><td>${statusBadge(e.result === 'queued' || e.result === 'scheduled' ? 'queued' : e.result === 'rejected' ? 'blocked' : 'neutral', e.result)}</td><td>${e.result_detail ? (REJECTION_TEXT[e.result_detail] ?? e.result_detail) : '—'}${e.lead_id ? h` · <a href="/app/results/leads?open=${e.lead_id}">Lead</a>` : ''}</td></tr>`,
    ),
    {
      caption: 'Source events',
      empty: emptyState(
        'No events yet',
        'Send a signed test event from the Sources tab or add one lead manually.',
      ),
    },
  ),
)}
</div><div class="stack">
${
  d.canOperate
    ? card(
        'Add one lead',
        eligible.length
          ? h`<form method="post" action="/app/calling/instant/add">${csrfField(d.csrf)}<input type="hidden" name="idempotencyKey" value="${d.idempotencyKey}">
${field({ label: 'Agent', name: 'agentId', type: 'select', value: eligible[0].id, options: eligible.map((a) => [a.id, a.name] as [string, string]) })}
${field({ label: 'Lead name', name: 'name', required: true, maxlength: 80 })}
${field({ label: 'Phone (synthetic)', name: 'phone', type: 'tel', required: true, hint: 'Use a synthetic number. Simulator: …0 no answer, …9 busy, …8 failed, others answer.', inputmode: 'tel' })}
${field({ label: 'Consent wording the lead agreed to', name: 'consentText', type: 'textarea', rows: 2, required: true, value: 'I agree to receive a call about my enquiry.' })}
${field({ label: 'I confirm this person gave consent to be called for this purpose', name: 'consentConfirmed', type: 'checkbox' })}
<p class="hint">Test mode: simulated call only. Max cost ${d.maxCostPaise === null ? '—' : inr(d.maxCostPaise)} (illustrative).</p>
${button('Queue simulated call', { variant: 'primary' })}</form>`
          : h`<p>No live agent has instant lead calls enabled.</p><p class="muted">Enable “Instant lead calls” on an agent and publish it.</p>`,
      )
    : ''
}
</div></div>`;
}

function analytics(d: InstantPageData): Safe {
  const m = d.metrics;
  return h`${alertBox('info', 'Definitions', 'Attempted = distinct dial attempts. Connected = provider-confirmed answer. Connect rate = connected ÷ attempted. Shows “—” when there is no data. Simulated only.')}
<div class="grid grid-4">${metric('Attempted', String(m.attempted))}${metric('Connected', String(m.connected))}${metric('Connect rate', formatRatio(m.connectRate), `${m.connectRate.numerator}/${m.connectRate.denominator}`, { variant: 'inverse' })}${metric('Cost', inr(m.costPaise), 'finalized ledger debits')}</div>`;
}

function queue(d: InstantPageData): Safe {
  return h`<form class="filters" method="get" action="/app/calling/instant"><input type="hidden" name="tab" value="queue">${field(
    {
      label: 'Status',
      name: 'status',
      type: 'select',
      value: d.queueFilter,
      options: [
        ['all', 'All'],
        ['queued', 'Queued'],
        ['blocked', 'Blocked'],
        ['completed', 'Completed'],
        ['no_answer', 'No answer'],
        ['busy', 'Busy'],
        ['failed', 'Failed'],
        ['canceled', 'Canceled'],
      ],
    },
  )}${button('Filter')}</form>
${table(
  ['Created', 'Lead', 'Agent', 'Status', 'Run at', 'Attempts', ''],
  d.jobs.map(
    (
      j,
    ) => h`<tr><td>${time(j.created_at)}</td><td>${j.contact_name}<br><span class="muted tabular">${j.phone_e164.slice(0, 3)}••••••${j.phone_e164.slice(-4)}</span></td><td>${j.agent_name}</td><td>${statusBadge(j.status)}${j.test_mode ? badge('Test', 'sim') : ''}<br><span class="muted">${j.status_reason ?? ''}</span></td><td>${time(j.run_at)}</td><td class="num">${j.attempts}/${j.max_attempts}</td>
<td class="btn-row">${j.session_id ? h`<a href="/app/results/conversations?open=${j.session_id}">Call</a>` : ''}${d.canOperate && ['queued', 'eligible', 'blocked'].includes(j.status) ? h`<form method="post" action="/app/calling/instant/jobs/${j.id}">${csrfField(d.csrf)}${button('Cancel', { variant: 'ghost', name: 'action', value: 'cancel' })}</form>` : ''}${d.canOperate && ['no_answer', 'busy', 'failed', 'blocked'].includes(j.status) && j.attempts < j.max_attempts ? h`<form method="post" action="/app/calling/instant/jobs/${j.id}">${csrfField(d.csrf)}${button('Retry', { variant: 'ghost', name: 'action', value: 'retry' })}</form>` : ''}</td></tr>`,
  ),
  {
    caption: 'Call queue',
    empty: emptyState('Queue is empty', 'Jobs appear when a lead passes intake checks.'),
  },
)}`;
}

function sources(d: InstantPageData): Safe {
  return h`${d.newSecret ? alertBox('warning', 'Copy this signing secret now', h`<p>It is stored encrypted and will not be shown again.</p><code class="secret" id="new-secret">${d.newSecret.secret}</code><button class="btn btn-secondary" type="button" data-copy="new-secret">Copy</button>`) : ''}
<div class="split"><div class="stack">
${
  d.sources.length
    ? d.sources.map((s) =>
        card(
          s.name,
          h`<p>${statusBadge(s.status === 'active' ? 'active' : 'paused', s.status)} ${s.test_mode ? badge('Test mode', 'sim') : ''} → ${s.agent_name} · ${s.events} event(s)</p>
<p class="muted">Webhook URL</p><code class="secret">${d.publicBaseUrl}/api/webhooks/sources/${s.id}</code>
<details class="mt-2"><summary>Request format (fake values)</summary><pre class="code">POST /api/webhooks/sources/${s.id}
Content-Type: application/json
X-Codify-Timestamp: &lt;unix seconds&gt;
X-Codify-Signature: hex(HMAC-SHA256(secret, timestamp + "." + rawBody))

{"event_id":"form-123","lead":{"name":"Test Lead","phone":"+919000000001"},
 "consent":{"granted":true,"method":"web_form","text":"I agree to be called about my enquiry.","captured_at":"2025-01-01T10:00:00Z"},
 "variables":{"service":"cleaning"}}</pre></details>
${d.canOperate ? h`<form method="post" action="/app/calling/instant/sources/${s.id}/test" class="mt-2">${csrfField(d.csrf)}<div class="form-grid">${field({ label: 'Test lead name', name: 'name', value: 'Test Lead' })}${field({ label: 'Test phone', name: 'phone', value: '+919000000001', type: 'tel' })}${field({ label: 'Event ID (reuse to test dedupe)', name: 'eventId', value: '' })}</div>${field({ label: 'Include valid consent', name: 'consent', type: 'checkbox', checked: true })}${button('Send signed test event')}</form>` : ''}
${d.canManage ? h`<div class="btn-row mt-2"><form method="post" action="/app/calling/instant/sources/${s.id}/status">${csrfField(d.csrf)}<input type="hidden" name="status" value="${s.status === 'active' ? 'paused' : 'active'}">${button(s.status === 'active' ? 'Pause source' : 'Resume source', { variant: 'ghost' })}</form><form method="post" action="/app/calling/instant/sources/${s.id}/rotate">${csrfField(d.csrf)}${button('Rotate secret', { variant: 'ghost', confirm: 'Rotate the secret? The old one stops working immediately.' })}</form></div>` : ''}`,
        ),
      )
    : emptyState('No sources', 'Create a source to receive signed lead webhooks.')
}
</div><div class="stack">
${d.canManage ? card('Connect a source', d.agents.length ? h`<form method="post" action="/app/calling/instant/sources">${csrfField(d.csrf)}${field({ label: 'Source name', name: 'name', value: 'Website enquiry form', required: true })}${field({ label: 'Agent', name: 'agentId', type: 'select', value: d.agents[0].id, options: d.agents.map((a) => [a.id, `${a.name}${a.instant ? '' : ' (instant mode off)'}`] as [string, string]) })}${button('Create source', { variant: 'primary' })}<p class="hint">Approved third-party connectors (CRM, ads) are P2.</p></form>` : h`<p class="muted">Create an agent first.</p>`) : ''}
</div></div>`;
}
