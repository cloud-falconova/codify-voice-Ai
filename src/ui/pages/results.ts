import type { ConversationDetail, ConversationListRow } from '../../domain/conversations.ts';
import type { LeadRow } from '../../domain/leads.ts';
import { LEAD_STATUSES } from '../../domain/leads.ts';
import { formatRatio, type Metrics } from '../../domain/metrics.ts';
import {
  alertBox,
  badge,
  button,
  card,
  csrfField,
  dl,
  drawer,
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
import { h, raw, type Safe } from '../html.ts';

export interface ConversationsData {
  rows: ConversationListRow[];
  nextCursor: string | null;
  filters: Record<string, string>;
  agents: Array<{ id: string; name: string }>;
  csrf: string;
  canExport: boolean;
  exportLink: { id: string; token: string; rows: number } | null;
  notice: Safe;
}

export function qs(base: Record<string, string>, patch: Record<string, string | null>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...base, ...patch }))
    if (v !== null && v !== '' && v !== undefined) p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : '';
}

export function conversationsPage(d: ConversationsData): Safe {
  const f = d.filters;
  const sortHref = (k: string) =>
    `/app/results/conversations${qs(f, { sort: k, order: f.sort === k && f.order !== 'asc' ? 'asc' : 'desc', open: null, cursor: null })}`;
  return h`${pageHeader('Conversations', { subtitle: 'Every simulated call with transcript, actions, usage and timeline. Filters are kept in the URL.' })}
${d.notice}
${d.exportLink ? alertBox('success', `Export ready (${d.exportLink.rows} rows)`, h`<a href="/api/exports/${d.exportLink.id}?token=${d.exportLink.token}">Download CSV</a> · link expires in 10 minutes and works only for your account.`) : ''}
<form class="filters" method="get" action="/app/results/conversations" role="search">
${field({
  label: 'Direction',
  name: 'direction',
  type: 'select',
  value: f.direction ?? '',
  options: [
    ['', 'All'],
    ['inbound', 'Inbound'],
    ['outbound', 'Outbound'],
  ],
})}
${field({
  label: 'Outcome',
  name: 'outcome',
  type: 'select',
  value: f.outcome ?? '',
  options: [
    ['', 'All'],
    ['booked', 'Booked'],
    ['callback', 'Callback'],
    ['opted_out', 'Opted out'],
    ['completed_no_outcome', 'No outcome'],
    ['outside_hours', 'Outside hours'],
    ['no_answer', 'No answer'],
    ['busy', 'Busy'],
  ],
})}
${field({ label: 'Agent', name: 'agent', type: 'select', value: f.agent ?? '', options: [['', 'All'], ...d.agents.map((a) => [a.id, a.name] as [string, string])] })}
${field({ label: 'From', name: 'from', type: 'date', value: f.from ?? '' })}
${field({ label: 'To', name: 'to', type: 'date', value: f.to ?? '' })}
${field({
  label: 'Duration',
  name: 'minDuration',
  type: 'select',
  value: f.minDuration ?? '',
  options: [
    ['', 'Any length'],
    ['30', '30 s or longer'],
    ['60', '1 min or longer'],
    ['180', '3 min or longer'],
  ],
})}
${field({
  label: 'Ended',
  name: 'endReason',
  type: 'select',
  value: f.endReason ?? '',
  options: [
    ['', 'Any'],
    ['completed', 'Completed'],
    ['caller_opt_out', 'Caller opted out'],
    ['silence_timeout', 'Silence timeout'],
    ['max_duration', 'Time limit'],
    ['outside_hours', 'Outside hours'],
    ['capacity_full', 'Capacity full'],
    ['no_answer', 'No answer'],
    ['busy', 'Busy'],
    ['provider_failed', 'Provider failure'],
  ],
})}
${field({
  label: 'Errors',
  name: 'errors',
  type: 'select',
  value: f.errors ?? '',
  options: [
    ['', 'All calls'],
    ['1', 'Only calls with errors'],
  ],
})}
${button('Apply')}<a class="btn btn-ghost" href="/app/results/conversations">Reset</a>
</form>
${d.canExport ? h`<form method="post" action="/app/results/conversations/export${qs(f, { open: null })}" class="mb-2">${csrfField(d.csrf)}${button('Export CSV (filtered)', { variant: 'secondary' })}</form>` : ''}
${table(
  [
    { label: 'Started', sortKey: 'started_at' },
    'Direction',
    'Agent',
    'Caller',
    'Status',
    'Outcome',
    { label: 'Duration', sortKey: 'duration', numeric: true },
    { label: 'Cost', sortKey: 'cost', numeric: true },
  ],
  d.rows.map(
    (c) =>
      h`<tr${raw(f.open === c.id ? ' class="selected"' : '')}><td><a href="/app/results/conversations${qs(f, { open: c.id })}">${time(c.started_at)}</a></td><td>${c.direction}</td><td>${c.agent_name} <span class="muted">v${c.version_number}</span></td><td class="tabular">${c.caller}</td><td>${statusBadge(c.status)} ${c.mode === 'simulated' ? badge('Simulated', 'sim') : ''}${c.has_error ? badge('Error', 'danger') : ''}</td><td>${c.disposition ? statusBadge(c.disposition) : '—'}</td><td class="num">${c.duration_sec ?? 0}s</td><td class="num">${inr(c.billed_paise)}</td></tr>`,
  ),
  {
    caption: 'Conversations',
    sortHref,
    sort: f.sort ?? 'started_at',
    order: f.order ?? 'desc',
    empty: emptyState(
      'No conversations match',
      Object.keys(f).length
        ? 'Try clearing filters.'
        : 'Run a simulated inbound call or instant lead to see results here.',
    ),
  },
)}
${d.nextCursor ? h`<p class="mt-2"><a class="btn btn-secondary" href="/app/results/conversations${qs(f, { cursor: d.nextCursor, open: null })}">Next page</a></p>` : ''}`;
}

export function conversationDrawer(
  c: ConversationDetail,
  f: Record<string, string>,
  dtab: string,
): Safe {
  const s = c.session;
  const close = `/app/results/conversations${qs(f, { open: null, dtab: null })}`;
  const tabHref = (t: string) => `/app/results/conversations${qs(f, { dtab: t })}`;
  const body = h`${s.mode === 'simulated' ? alertBox('info', 'Simulated call', 'Generated by the simulator. No real call, audio or charge occurred.') : ''}
${dl([
  ['Direction', s.direction],
  ['Agent', `${s.agent_name} (v${s.version_number})`],
  ['Caller', s.caller],
  ['Status', statusBadge(s.status)],
  ['Outcome', c.outcome ? statusBadge(c.outcome.disposition) : '—'],
  ['End reason', s.end_reason],
  ['Duration', `${s.duration_sec ?? 0}s`],
  ['Charge', inr(s.billed_paise)],
  ['Recording', 'None (not recorded)'],
])}
${tabs(
  [
    { key: 'transcript', label: 'Transcript', href: tabHref('transcript') },
    { key: 'actions', label: 'Actions', href: tabHref('actions'), count: c.tools.length },
    { key: 'outcome', label: 'Outcome', href: tabHref('outcome') },
    { key: 'events', label: 'Events', href: tabHref('events'), count: c.events.length },
    { key: 'usage', label: 'Usage', href: tabHref('usage') },
    { key: 'timeline', label: 'Timeline', href: tabHref('timeline') },
  ],
  dtab,
  'Conversation detail',
)}
${
  dtab === 'actions'
    ? table(
        ['Action', 'Status', 'Detail'],
        c.tools.map(
          (t) =>
            h`<tr><td><code>${t.tool_key}</code></td><td>${statusBadge(t.status)}</td><td>${t.status_reason ?? ''}${t.receipt_json ? h`<pre class="code">${t.receipt_json.slice(0, 600)}</pre>` : ''}</td></tr>`,
        ),
        {
          caption: 'Actions',
          empty: emptyState('No actions', 'The agent did not propose any action.'),
        },
      )
    : dtab === 'outcome'
      ? c.outcome
        ? h`<pre class="code">${JSON.stringify(c.outcome.values, null, 2)}</pre><p class="muted">Evidence: ${JSON.stringify(c.outcome.evidence).slice(0, 300)}</p>${c.outcome.reviewed_at ? h`<p>Reviewed ${time(c.outcome.reviewed_at)}</p>` : ''}`
        : emptyState('No outcome', 'Outcome is written when the call is finalized.')
      : dtab === 'events'
        ? table(
            ['Received', 'Type', 'Provider event', 'Result'],
            c.events.map(
              (e) =>
                h`<tr><td>${time(e.received_at)}</td><td><code>${e.type}</code></td><td><code>${e.provider_event_id}</code></td><td>${e.processing_result}</td></tr>`,
            ),
            { caption: 'Provider events', empty: emptyState('No events', '') },
          )
        : dtab === 'usage'
          ? h`${table(
              ['Kind', 'Mode', 'Quantity', 'Amount', 'Rate'],
              c.usage.map(
                (u) =>
                  h`<tr><td>${u.kind}</td><td>${u.mode}</td><td class="num">${u.quantity} ${u.unit}</td><td class="num">${inr(u.amount_paise)}</td><td>${u.rate_version_id}</td></tr>`,
              ),
              { caption: 'Usage', empty: emptyState('No usage', '') },
            )}<h3 class="mt-3">Ledger</h3>${table(
              ['When', 'Kind', 'Amount', 'Description'],
              c.ledger.map(
                (l) =>
                  h`<tr><td>${time(l.created_at)}</td><td>${l.kind}</td><td class="num">${inr(l.amount_paise)}</td><td>${l.description}</td></tr>`,
              ),
              {
                caption: 'Ledger',
                empty: h`<p class="muted">No charge (not connected or zero-cost policy).</p>`,
              },
            )}`
          : dtab === 'timeline'
            ? h`<ol class="issue-list">${c.timeline.map((t) => h`<li>${time(t.at)} · ${t.label}</li>`)}</ol>`
            : c.turns.length
              ? h`<ol class="transcript">${c.turns.map((t) => h`<li class="turn turn-${t.speaker}"><div class="turn-meta"><span>${t.speaker}</span>${t.locale ? h`<span>${t.locale}</span>` : ''}${t.latency_ms !== null ? h`<span class="tabular">${t.latency_ms} ms</span>` : ''}${t.redacted ? badge('Redacted', 'neutral') : ''}</div><p lang="${t.locale?.slice(0, 2) ?? ''}">${t.text}</p></li>`)}</ol>`
              : emptyState('No transcript', 'The call was not connected.')
}`;
  return drawer(`Conversation · ${time(s.started_at).value.replace(/<[^>]+>/g, '')}`, close, body);
}

export interface LeadsData {
  summary: { total: number; qualified: number; pendingCallbacks: number };
  view: 'list' | 'pipeline' | 'cards';
  rows: LeadRow[];
  filters: Record<string, string>;
  open: (LeadRow & { variables: Record<string, string> }) | null;
  csrf: string;
  canReview: boolean;
  canExport: boolean;
  exportLink: { id: string; token: string; rows: number } | null;
  notice: Safe;
  error?: { message: string; fields?: Record<string, string> };
}

export function leadsPage(d: LeadsData): Safe {
  const f = d.filters;
  return h`${pageHeader('Leads', { subtitle: 'People who called or were called, with status, consent and the conversation behind each result.' })}
${d.notice}
${d.exportLink ? alertBox('success', `Export ready (${d.exportLink.rows} rows)`, h`<a href="/api/exports/${d.exportLink.id}?token=${d.exportLink.token}">Download CSV</a> · expires in 10 minutes.`) : ''}
<div class="grid grid-3 mb-3">${metric('Total leads', String(d.summary.total))}${metric('Qualified', String(d.summary.qualified), 'booked or marked qualified', { variant: 'inverse' })}${metric('Pending callbacks', String(d.summary.pendingCallbacks), 'open human follow-ups', { href: '/app/calling/inbound?tab=messages' })}</div>
${tabs(
  [
    {
      key: 'list',
      label: 'List',
      href: `/app/results/leads${qs(f, { view: 'list', open: null })}`,
    },
    {
      key: 'pipeline',
      label: 'Pipeline',
      href: `/app/results/leads${qs(f, { view: 'pipeline', open: null })}`,
    },
    {
      key: 'cards',
      label: 'Cards',
      href: `/app/results/leads${qs(f, { view: 'cards', open: null })}`,
    },
  ],
  d.view,
  'Lead views',
)}
<form class="filters" method="get" action="/app/results/leads" role="search"><input type="hidden" name="view" value="${d.view}">
${field({ label: 'Search name', name: 'q', type: 'search', value: f.q ?? '' })}
${field({ label: 'Status', name: 'status', type: 'select', value: f.status ?? '', options: [['', 'All'], ...LEAD_STATUSES.map((s) => [s, s.replace(/_/g, ' ')] as [string, string])] })}
${field({
  label: 'Priority',
  name: 'priority',
  type: 'select',
  value: f.priority ?? '',
  options: [
    ['', 'All'],
    ['high', 'High'],
    ['normal', 'Normal'],
    ['low', 'Low'],
  ],
})}
${button('Apply')}<a class="btn btn-ghost" href="/app/results/leads">Reset</a></form>
${d.canExport ? h`<form method="post" action="/app/results/leads/export${qs(f, { open: null })}" class="mb-2">${csrfField(d.csrf)}${button('Export CSV (filtered)')}</form>` : ''}
${
  d.view === 'pipeline'
    ? leadPipeline(d)
    : d.view === 'cards'
      ? leadCards(d)
      : table(
          ['Name', 'Phone', 'Status', 'Source', 'Agent', 'Consent', 'Updated'],
          d.rows.map(
            (l) =>
              h`<tr${raw(f.open === l.id ? ' class="selected"' : '')}><td><a href="/app/results/leads${qs(f, { open: l.id })}">${l.name}</a></td><td class="tabular">${l.phone}</td><td>${statusBadge(l.status)}</td><td>${l.source_name ?? 'Inbound call'}</td><td>${l.agent_name ?? '—'}</td><td>${l.consent_active ? badge('Active', 'success') : badge('None / revoked', 'neutral')}</td><td>${time(l.updated_at)}</td></tr>`,
          ),
          {
            caption: 'Leads',
            empty: emptyState(
              'No leads yet',
              'Leads come from simulated inbound calls, instant sources and campaigns.',
            ),
          },
        )
}`;
}

const PIPELINE: Array<[string, string[]]> = [
  ['New & queued', ['new', 'queued']],
  ['Contacted', ['contacted']],
  ['Callback', ['callback']],
  ['Qualified', ['qualified']],
  ['Closed', ['unqualified', 'failed', 'do_not_call']],
];

function leadCardItem(l: LeadRow, f: Record<string, string>): Safe {
  return h`<li class="lead-card"><a href="/app/results/leads${qs(f, { open: l.id })}"><strong>${l.name}</strong></a><span class="tabular muted">${l.phone}</span><span>${statusBadge(l.status)} ${l.priority === 'high' ? badge('High priority', 'accent') : ''}</span><span class="muted">${l.source_name ?? 'Inbound call'} · ${time(l.updated_at)}</span></li>`;
}

function leadPipeline(d: LeadsData): Safe {
  return h`<div class="pipeline">${PIPELINE.map(([label, statuses]) => {
    const items = d.rows.filter((l) => statuses.includes(l.status));
    return h`<section class="pipeline-col" aria-label="${label}"><h2 class="pipeline-title">${label} <span class="count tabular">${items.length}</span></h2>${items.length ? h`<ul class="lead-cards">${items.map((l) => leadCardItem(l, d.filters))}</ul>` : h`<p class="muted">None</p>`}</section>`;
  })}</div>`;
}

function leadCards(d: LeadsData): Safe {
  return d.rows.length
    ? h`<ul class="lead-cards lead-grid">${d.rows.map((l) => leadCardItem(l, d.filters))}</ul>`
    : emptyState('No leads yet', 'Leads come from simulated calls, instant sources and campaigns.');
}

function funnel(m: Metrics): Safe {
  const steps: Array<[string, number]> = [
    ['Attempted', m.attempted],
    ['Connected', m.connected],
    ['With outcome data', m.outcomeCoverage.numerator],
    ['Booked', m.qualifiedConversion.numerator],
  ];
  const max = Math.max(1, m.attempted);
  return h`<div class="bar-chart" role="img" aria-label="Funnel: ${steps.map(([l, n]) => `${l} ${n}`).join(', ')}">${steps.map(([l, n], i) => h`<div class="bar-row"><span>${l}</span><svg class="bar-track" viewBox="0 0 100 12" preserveAspectRatio="none" aria-hidden="true" focusable="false"><rect class="${i === 3 ? 'bar-fill bar-focus' : 'bar-fill'}" x="0" y="0" height="12" width="${Math.round((n / max) * 100)}"></rect></svg><span class="tabular">${n}</span></div>`)}</div>
<p class="hint mt-2">Each step is a subset of the previous one. Booked counts verified booking receipts only.</p>`;
}

export function leadDrawer(d: LeadsData): Safe {
  const l = d.open!;
  const close = `/app/results/leads${qs(d.filters, { open: null })}`;
  return drawer(
    l.name,
    close,
    h`${dl([
      ['Phone', l.phone],
      ['Status', statusBadge(l.status)],
      ['Priority', l.priority],
      ['Source', l.source_name ?? 'Inbound call'],
      ['Consent', l.consent_active ? 'Active' : 'None / revoked'],
      ['Created', time(l.created_at)],
    ])}
${l.last_session_id ? h`<p class="mt-2"><a class="btn btn-secondary" href="/app/results/conversations?open=${l.last_session_id}">Open original conversation</a></p>` : ''}
${Object.keys(l.variables).length ? h`<h3>Variables</h3><pre class="code">${JSON.stringify(l.variables, null, 2)}</pre>` : ''}
${l.notes ? h`<h3>Notes</h3><p>${l.notes}</p>` : ''}
${d.error ? alertBox('danger', d.error.message, d.error.fields ? h`<ul>${Object.entries(d.error.fields).map(([k, v]) => h`<li>${k}: ${v}</li>`)}</ul>` : undefined) : ''}
${
  d.canReview
    ? h`<form method="post" action="/app/results/leads/${l.id}/review" class="mt-3">${csrfField(d.csrf)}<h3>Review outcome</h3><p class="hint">Corrections are audited with your reason. The original call outcome is kept.</p>
${field({ label: 'Corrected status', name: 'status', type: 'select', value: l.status, options: LEAD_STATUSES.map((s) => [s, s.replace(/_/g, ' ')] as [string, string]) })}
${field({ label: 'Reason', name: 'reason', required: true, maxlength: 300 })}
${field({ label: 'Notes', name: 'notes', type: 'textarea', rows: 2, value: l.notes ?? '' })}
${button('Save review', { variant: 'primary' })}</form>
<form method="post" action="/app/results/leads/${l.id}/callback" class="mt-2">${csrfField(d.csrf)}<input type="hidden" name="reason" value="Manual follow-up requested">${button('Create callback task')}</form>
${l.consent_active ? h`<form method="post" action="/app/results/leads/${l.id}/revoke-consent" class="mt-2">${csrfField(d.csrf)}<input type="hidden" name="reason" value="Revoked by operator">${button('Revoke consent', { variant: 'danger', confirm: 'Revoke consent? Queued calls for this contact are canceled immediately.' })}</form>` : ''}`
    : ''
}`,
  );
}

export function performancePage(
  m: Metrics,
  f: Record<string, string>,
  agents: Array<{ id: string; name: string }>,
): Safe {
  const max = Math.max(1, ...m.byDay.map((d) => d.attempted));
  return h`${pageHeader('Performance', { subtitle: 'Shared definitions and visible denominators. “—” means no data, never 0%.' })}
${alertBox('info', 'Simulated data only', 'No production calls exist. Rehearsals are counted separately and never mixed into call metrics.')}
<form class="filters" method="get" action="/app/results/performance">
${field({ label: 'Agent', name: 'agent', type: 'select', value: f.agent ?? '', options: [['', 'All'], ...agents.map((a) => [a.id, a.name] as [string, string])] })}
${field({
  label: 'Channel',
  name: 'direction',
  type: 'select',
  value: f.direction ?? '',
  options: [
    ['', 'All'],
    ['inbound', 'Inbound'],
    ['outbound', 'Instant (outbound)'],
  ],
})}
${field({
  label: 'Range',
  name: 'range',
  type: 'select',
  value: f.range ?? '',
  options: [
    ['', 'All time / custom'],
    ['7', 'Last 7 days'],
    ['30', 'Last 30 days'],
  ],
})}
${field({ label: 'From', name: 'from', type: 'date', value: f.from ?? '' })}${field({ label: 'To', name: 'to', type: 'date', value: f.to ?? '' })}
${button('Apply')}</form>
<div class="grid grid-4">
${metric('Attempted', String(m.attempted), 'distinct sessions')}
${metric('Connect rate', formatRatio(m.connectRate), `${m.connected} connected / ${m.attempted} attempted`, { variant: 'inverse' })}
${metric('Qualified conversion', formatRatio(m.qualifiedConversion), `${m.qualifiedConversion.numerator} booked / ${m.qualifiedConversion.denominator} with outcome · coverage ${formatRatio(m.outcomeCoverage)}`)}
${metric('Technical success', formatRatio(m.technicalSuccess), `${m.technicalSuccess.numerator} finalized without error / ${m.attempted} attempted`)}
${metric('Cost', inr(m.costPaise), 'finalized ledger debits, not estimates')}
${metric('Agent turn latency p50', m.latency.p50 === null ? '—' : `${m.latency.p50} ms`, `${m.latency.samples} samples · server processing only`)}
${metric('Latency p95', m.latency.p95 === null ? '—' : `${m.latency.p95} ms`, 'ASR→TTS latency not measurable without providers')}
${metric('Rehearsals', String(m.rehearsals.sessions), `${m.rehearsals.turns} turns · test usage ${inr(m.rehearsals.testUsagePaise)}`)}
</div>
<div class="grid grid-2 mt-3">
${card(
  'Calls per day',
  m.byDay.length
    ? h`<div class="bar-chart" role="img" aria-label="Attempted and connected calls per day">${m.byDay.map((d) => h`<div class="bar-row"><span class="tabular">${d.day}</span><svg class="bar-track" viewBox="0 0 100 12" preserveAspectRatio="none" aria-hidden="true" focusable="false"><rect class="bar-fill" x="0" y="0" height="12" width="${Math.round((d.attempted / max) * 100)}"></rect></svg><span class="tabular">${d.connected}/${d.attempted}</span></div>`)}</div>
${table(
  ['Day', 'Attempted', 'Connected'],
  m.byDay.map(
    (d) =>
      h`<tr><td>${d.day}</td><td class="num">${d.attempted}</td><td class="num">${d.connected}</td></tr>`,
  ),
  { caption: 'Calls per day (table alternative)' },
)}`
    : emptyState('No calls in range', 'Run simulated calls to see trends.'),
)}
${card('Conversion funnel', funnel(m))}
${card(
  'Action results',
  Object.keys(m.actions).length
    ? table(
        ['Status', 'Count'],
        Object.entries(m.actions).map(
          ([k, v]) => h`<tr><td>${statusBadge(k)}</td><td class="num">${v}</td></tr>`,
        ),
        { caption: 'Action outcomes' },
      )
    : emptyState('No actions yet', ''),
)}
</div>
${card('Definitions', h`<ul><li><strong>Attempted</strong>: distinct call sessions (inbound received or outbound dial attempts).</li><li><strong>Connected</strong>: provider-confirmed answer.</li><li><strong>Connect rate</strong>: connected ÷ attempted.</li><li><strong>Qualified conversion</strong>: sessions with a booked outcome ÷ connected sessions that have outcome data (coverage shown).</li><li><strong>Technical success</strong>: finalized without error ÷ attempted.</li><li><strong>Cost</strong>: finalized ledger debits for the selected scope.</li></ul>`, { variant: 'subtle' })}`;
}
