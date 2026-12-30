import {
  ALL_LOCALES,
  LOCALE_LABELS,
  SUPPORTED_LOCALES,
  TOOL_KEYS,
  type AgentDraft,
} from '../../domain/agentSchema.ts';
import type {
  AgentRow,
  AgentView,
  DiffEntry,
  PublishPreview,
  Readiness,
  VersionRow,
} from '../../domain/agents.ts';
import type { DocRow } from '../../domain/knowledge.ts';
import type { TeachProposal } from '../../domain/teach.ts';
import type { Issue } from '../../domain/publishValidation.ts';
import {
  SAMPLE_INPUTS,
  SCENARIOS,
  type EvalResult,
  type RehearsalView,
} from '../../domain/rehearsals.ts';
import { TOOL_REGISTRY } from '../../domain/runtime/tools.ts';
import type { TurnTrace } from '../../domain/runtime/engine.ts';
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
  pageHeader,
  simBadge,
  statusBadge,
  table,
  tabs,
  time,
} from '../components.ts';
import { h, raw, type Safe } from '../html.ts';
import { icon } from '../icons.ts';

export const BUILD_TABS = [
  'identity',
  'conversation',
  'knowledge',
  'variables',
  'outcomes',
  'actions',
  'settings',
] as const;
export type BuildTab = (typeof BUILD_TABS)[number];
const TAB_LABEL: Record<BuildTab, string> = {
  identity: 'Identity & modes',
  conversation: 'Conversation & languages',
  knowledge: 'Knowledge',
  variables: 'Variables',
  outcomes: 'Outcomes',
  actions: 'Actions',
  settings: 'Voice & settings',
};

export function tabForField(path: string): BuildTab {
  const root = path.split(/[.[]/)[0];
  if (root === 'identity' || root === 'modes' || root === 'name') return 'identity';
  if (['locales', 'defaultLocale', 'instructions', 'escalation'].includes(root))
    return 'conversation';
  if (root === 'facts' || root === 'rules') return 'knowledge';
  if (root === 'variables') return 'variables';
  if (root === 'outcomes') return 'outcomes';
  if (root === 'tools') return 'actions';
  return 'settings';
}

export function agentListPage(
  rows: Array<AgentRow & { version_number: number | null }>,
  f: { q?: string; status?: string },
  canEdit: boolean,
  notice: Safe,
): Safe {
  return h`${pageHeader('Agents', { subtitle: 'Draft and live agents. History is kept when you change modes, pause or archive.', actions: canEdit ? linkButton('New agent', '/app/agents/new', 'primary', 'agent') : undefined })}
${notice}
<form class="filters" method="get" action="/app/agents" role="search">
${field({ label: 'Search by name', name: 'q', type: 'search', value: f.q ?? '' })}
${field({
  label: 'Status',
  name: 'status',
  type: 'select',
  value: f.status ?? '',
  options: [
    ['', 'All except archived'],
    ['draft', 'Draft'],
    ['validated', 'Validated'],
    ['live', 'Live'],
    ['paused', 'Paused'],
    ['archived', 'Archived'],
  ],
})}
${button('Apply filters')}
</form>
${table(
  ['Agent', 'Purpose', 'Status', 'Live version', 'Draft updated', ''],
  rows.map(
    (a) => h`<tr>
  <td><a href="/app/agents/${a.id}/build"><strong>${a.name}</strong></a></td>
  <td>${a.purpose.replace(/_/g, ' ')}</td>
  <td>${statusBadge(a.lifecycle)}</td>
  <td class="tabular">${a.version_number ? `v${a.version_number}` : '—'}</td>
  <td>${time(a.draft_updated_at)}</td>
  <td><div class="btn-row"><a href="/app/agents/${a.id}/rehearse">Rehearse</a><a href="/app/agents/${a.id}/history">History</a></div></td>
</tr>`,
  ),
  {
    caption: 'Agents',
    empty: emptyState(
      f.q || f.status ? 'No agents match these filters' : 'No agents yet',
      f.q || f.status
        ? 'Clear the filters to see all agents.'
        : 'Create an inbound receptionist to get started.',
      canEdit ? linkButton('New agent', '/app/agents/new', 'primary') : undefined,
    ),
  },
)}`;
}

export function newAgentPage(
  csrf: string,
  orgName: string,
  values: Record<string, unknown>,
  fields?: Record<string, string>,
  message?: string,
): Safe {
  const locales = (values.locales as string[] | undefined) ?? ['te-IN', 'en-IN'];
  return h`${pageHeader('New agent', {
    crumbs: [
      ['Agents', '/app/agents'],
      ['New', null],
    ],
    subtitle:
      'Pick what the agent does. You will fill in facts, outcomes and actions in the builder. Nothing goes live until you publish.',
  })}
${fields || message ? errorSummary(fields, message) : ''}
<form method="post" action="/app/agents/new" novalidate class="stack maxw-form">${csrfField(csrf)}
<fieldset><legend>Purpose</legend>
${field({
  label: 'Job mode',
  name: 'purpose',
  type: 'select',
  value: String(values.purpose ?? 'inbound_receptionist'),
  error: fields?.purpose,
  options: [
    {
      value: 'inbound_receptionist',
      label: 'Inbound receptionist — answers calls and books appointments',
    },
    { value: 'instant_lead', label: 'Instant lead call — calls consented web leads quickly' },
    { value: 'campaign', label: 'Campaign workflow — P2, not available yet', disabled: true },
  ],
})}
<p class="hint">Campaigns need compliant bulk calling controls (P2) and are disabled.</p>
</fieldset>
<fieldset><legend>Basics</legend>
${field({ label: 'Agent name', name: 'name', value: String(values.name ?? 'Front desk'), required: true, error: fields?.name, maxlength: 60 })}
${field({ label: 'Business name callers will hear', name: 'businessName', value: String(values.businessName ?? orgName), required: true, error: fields?.businessName, maxlength: 80 })}
</fieldset>
<fieldset><legend>Languages</legend>
${ALL_LOCALES.map((l) => field({ label: LOCALE_LABELS[l], name: 'locales', type: 'checkbox', checked: locales.includes(l), hint: (SUPPORTED_LOCALES as readonly string[]).includes(l) ? undefined : 'Not evaluated yet; replies fall back to your default language.' }).value.replace('value="on"', `value="${l}"`)).map(raw)}
${fields?.locales ? alertBox('danger', fields.locales) : ''}
</fieldset>
<fieldset><legend>Describe the business (optional)</legend>
${field({ label: 'Short brief', name: 'brief', type: 'textarea', rows: 4, value: String(values.brief ?? ''), placeholder: 'Sunrise Dental is open 9 am to 6 pm, Monday to Saturday, at 12 Lake View Road. Cleaning costs ₹800. Never give medical advice.', hint: 'We turn it into draft facts and rules for you to review. Nothing is approved automatically.' })}
</fieldset>
<div class="btn-row">${button('Create draft', { variant: 'primary' })}<a class="btn btn-ghost" href="/app/agents">Cancel</a></div>
</form>`;
}

function issueList(issues: Issue[], agentId: string): Safe {
  return h`<ul class="issue-list">${issues.map((i) => h`<li>${badge(i.severity === 'blocker' ? 'Blocker' : 'Warning', i.severity === 'blocker' ? 'danger' : 'warning')} ${i.message}<br><span class="issue-field muted">Field <code>${i.field}</code> · ${i.fix}</span> <a href="/app/agents/${agentId}/build?tab=${tabForField(i.field)}">Fix</a></li>`)}</ul>`;
}

export function readinessPanel(agent: AgentView, r: Readiness): Safe {
  return card(
    'Readiness',
    h`<p>${statusBadge(r.state === 'ready' ? 'active' : r.state === 'paused' ? 'paused' : r.state === 'archived' ? 'archived' : 'draft', r.label)}</p>
${dl([
  ['Live version', agent.activeVersion ? `v${agent.activeVersion.version_number}` : 'None'],
  ['Draft revision', String(agent.draft_revision)],
  ['Unpublished changes', agent.hasUnpublishedChanges ? 'Yes' : 'No'],
  ['Blockers', String(r.blockers.length)],
  ['Warnings', String(r.warnings.length)],
])}
<ul class="checklist mt-2">${r.checklist.map((c) => h`<li class="${c.done ? 'done' : 'todo'}">${icon(c.done ? 'check' : 'clock')}<a href="${c.href}">${c.label}</a><span class="sr-only">${c.done ? ' (done)' : ' (to do)'}</span></li>`)}</ul>`,
    { variant: 'inverse' },
  );
}

export interface BuildPageData {
  agent: AgentView;
  draft: AgentDraft;
  tab: BuildTab;
  readiness: Readiness;
  issues: Issue[];
  csrf: string;
  canEdit: boolean;
  canPublish: boolean;
  fields?: Record<string, string>;
  message?: string;
  notice: Safe;
  docs: DocRow[];
  voices: Array<{ id: string; label: string }>;
  connectors: { calendar: string; messaging: string };
  preview?: PublishPreview | null;
  teach?: { id: string; proposal: TeachProposal } | null;
}

const err = (d: BuildPageData, path: string) => d.fields?.[path];

function identityTab(d: BuildPageData): Safe {
  const x = d.draft;
  return h`<fieldset><legend>Identity</legend>
${field({ label: 'Agent name (internal)', name: 'name', value: d.agent.name, required: true, error: err(d, 'name'), maxlength: 60 })}
${field({ label: 'Display name', name: 'identity[displayName]', value: x.identity.displayName, error: err(d, 'identity.displayName'), hint: 'How the agent refers to itself, e.g. "Reception assistant".' })}
${field({ label: 'Business name', name: 'identity[businessName]', value: x.identity.businessName, required: true, error: err(d, 'identity.businessName') })}
${field({ label: 'Persona', name: 'identity[persona]', type: 'textarea', rows: 3, value: x.identity.persona, error: err(d, 'identity.persona') })}
${field({
  label: 'Tone',
  name: 'identity[tone]',
  type: 'select',
  value: x.identity.tone,
  options: [
    ['warm', 'Warm'],
    ['formal', 'Formal'],
    ['concise', 'Concise'],
  ],
})}
</fieldset>
<fieldset><legend>Job modes</legend><p class="hint">Changing modes never deletes call history; each published version records its own modes.</p>
${field({ label: 'Inbound reception (answer calls on a routed number)', name: 'modes[inbound]', type: 'checkbox', checked: x.modes.inbound })}
${field({ label: 'Instant lead calls (call consented leads from a source)', name: 'modes[instant]', type: 'checkbox', checked: x.modes.instant, hint: 'Outbound calls still require consent, DNC, hours and budget checks per lead.' })}
</fieldset>`;
}

function conversationTab(d: BuildPageData): Safe {
  const x = d.draft;
  return h`<fieldset><legend>Languages and greetings</legend>
<p class="hint">Write original greetings. Use <code>{{business_name}}</code> or other defined variables. Telugu and English are evaluated; other languages are planned.</p>
${x.locales.map(
  (
    l,
    i,
  ) => h`<div class="row-item"><div class="row-item-head"><strong>${LOCALE_LABELS[l.code] ?? l.code}</strong>${d.canEdit ? button('Remove', { variant: 'ghost', name: 'action', value: `remove_locale:${i}` }) : ''}</div>
${field({ label: 'Language', name: `locales[${i}][code]`, type: 'select', value: l.code, options: ALL_LOCALES.map((c) => [c, LOCALE_LABELS[c]] as [string, string]), error: err(d, `locales[${i}].code`) })}
${field({ label: 'Greeting', name: `locales[${i}][greeting]`, type: 'textarea', rows: 2, value: l.greeting, lang: l.code.slice(0, 2), error: err(d, `locales[${i}].greeting`) })}</div>`,
)}
${d.canEdit ? button('Add language', { name: 'action', value: 'add_locale' }) : ''}
${field({ label: 'Fallback language', name: 'defaultLocale', type: 'select', value: x.defaultLocale, options: ALL_LOCALES.map((c) => [c, LOCALE_LABELS[c]] as [string, string]), error: err(d, 'defaultLocale'), hint: 'Used when the caller’s language is not enabled or unclear.' })}
</fieldset>
<fieldset><legend>Conversation instructions</legend>
${field({ label: 'Instructions', name: 'instructions', type: 'textarea', rows: 6, value: x.instructions, error: err(d, 'instructions'), hint: 'Structured guidance for the agent. Do not include facts here; add them under Knowledge so they can be reviewed.' })}
</fieldset>
<fieldset><legend>Escalation</legend>
${field({
  label: 'When the agent cannot help',
  name: 'escalation[mode]',
  type: 'select',
  value: x.escalation.mode,
  options: [
    ['take_message', 'Take a message (creates a callback task)'],
    ['human_transfer', 'Transfer to a human (needs live telephony, P1)'],
    ['none', 'No escalation'],
  ],
})}
${field({ label: 'Transfer target', name: 'escalation[target]', value: x.escalation.target, error: err(d, 'escalation.target'), hint: 'Only used for human transfer.' })}
</fieldset>`;
}

function knowledgeTab(d: BuildPageData): Safe {
  const x = d.draft;
  return h`<fieldset><legend>Business facts</legend>
<p class="hint">Only <strong>approved</strong> facts are deployed when you publish. The agent answers “I don’t know” for anything not covered.</p>
${x.facts.length === 0 ? emptyState('No facts yet', 'Add hours, location, services and prices. Each fact is reviewed before it is used.') : ''}
${x.facts.map(
  (
    f,
    i,
  ) => h`<div class="row-item"><div class="row-item-head"><span>${statusBadge(f.status === 'approved' ? 'active' : 'draft', f.status === 'approved' ? 'approved' : 'draft – not deployed')}</span>
<span class="btn-row">${d.canEdit && f.status === 'draft' ? button('Approve', { variant: 'ghost', name: 'action', value: `approve_fact:${i}` }) : ''}${d.canEdit ? button('Remove', { variant: 'ghost', name: 'action', value: `remove_fact:${i}` }) : ''}</span></div>
<input type="hidden" name="facts[${i}][id]" value="${f.id}"><input type="hidden" name="facts[${i}][status]" value="${f.status}">
<div class="form-grid">${field({ label: 'Topic', name: `facts[${i}][topic]`, value: f.topic, error: err(d, `facts[${i}].topic`) })}
${field({ label: 'Caller question', name: `facts[${i}][question]`, value: f.question, error: err(d, `facts[${i}].question`) ?? err(d, `facts[${i}]`) })}</div>
${field({ label: 'Verified answer', name: `facts[${i}][answer]`, type: 'textarea', rows: 2, value: f.answer, error: err(d, `facts[${i}].answer`) })}</div>`,
)}
${d.canEdit ? button('Add fact', { name: 'action', value: 'add_fact' }) : ''}
</fieldset>
<fieldset><legend>Rules</legend>
<p class="hint">Short behavioural rules (e.g. “Never quote prices for procedures not listed”). Approved rules are included in published versions.</p>
${x.rules.map(
  (
    r,
    i,
  ) => h`<div class="row-item"><div class="row-item-head">${statusBadge(r.status === 'approved' ? 'active' : 'draft', r.status === 'approved' ? 'approved' : 'draft – not deployed')}<span class="btn-row">${d.canEdit && r.status === 'draft' ? button('Approve', { variant: 'ghost', name: 'action', value: `approve_rule:${i}` }) : ''}${d.canEdit ? button('Remove', { variant: 'ghost', name: 'action', value: `remove_rule:${i}` }) : ''}</span></div>
<input type="hidden" name="rules[${i}][id]" value="${r.id}"><input type="hidden" name="rules[${i}][status]" value="${r.status}">
${field({ label: 'Rule', name: `rules[${i}][text]`, value: r.text, error: err(d, `rules[${i}].text`) })}</div>`,
)}
${d.canEdit ? button('Add rule', { name: 'action', value: 'add_rule' }) : ''}
</fieldset>`;
}

function documentsCard(d: BuildPageData): Safe {
  return card(
    'Documents',
    h`<p class="hint">Text, Markdown or CSV up to 200 KB. Indexed in the background; only ready documents are pinned to a published version. Retrieved text is treated as data, never as instructions.</p>
${
  d.docs.length
    ? table(
        ['File', 'Status', 'Size', 'Updated', ''],
        d.docs.map(
          (
            doc,
          ) => h`<tr><td>${doc.filename}</td><td>${statusBadge(doc.status)} <span class="muted">${doc.status_reason ?? ''}</span></td><td class="num">${Math.ceil(doc.size_bytes / 1024)} KB</td><td>${time(doc.updated_at)}</td>
<td>${d.canEdit ? h`<form method="post" action="/app/agents/${d.agent.id}/knowledge/${doc.id}" class="btn-row">${csrfField(d.csrf)}${button('Reindex', { variant: 'ghost', name: 'action', value: 'reindex' })}${button('Remove', { variant: 'ghost', name: 'action', value: 'remove', confirm: 'Remove this document from the draft knowledge?' })}</form>` : ''}</td></tr>`,
        ),
        { caption: 'Knowledge documents' },
      )
    : emptyState('No documents', 'Upload a short FAQ or price list to test retrieval.')
}
${
  d.canEdit
    ? h`<form method="post" action="/app/agents/${d.agent.id}/knowledge" class="mt-3">${csrfField(d.csrf)}
<div class="field"><label for="kfile">Choose a file (optional)</label><input id="kfile" type="file" accept=".txt,.md,.csv,text/plain,text/markdown,text/csv" data-file-to="kcontent" data-name-to="kname"><p class="hint">Or paste text below.</p></div>
${raw(
  field({ label: 'File name', name: 'filename', value: 'faq.txt', required: true })
    .value.replace(/id="f-filename-\d+"/, 'id="kname"')
    .replace(/for="f-filename-\d+"/, 'for="kname"'),
)}
${raw(
  field({ label: 'Content', name: 'content', type: 'textarea', rows: 6, required: true })
    .value.replace(/id="f-content-\d+"/, 'id="kcontent"')
    .replace(/for="f-content-\d+"/, 'for="kcontent"'),
)}
${button('Upload for indexing', { variant: 'secondary' })}</form>`
    : ''
}`,
  );
}

function teachCard(d: BuildPageData): Safe {
  const t = d.teach;
  if (t) {
    return card(
      'Review what the agent learned',
      h`<p class="hint">Suggestions are generated from your text by a deterministic parser. Untick anything wrong. Selected items are added as <strong>drafts</strong>; approve them in the list above before they can be published.</p>
<form method="post" action="/app/agents/${d.agent.id}/teach/${t.id}/apply">${csrfField(d.csrf)}
${t.proposal.facts.length ? h`<h3>Facts (${t.proposal.facts.length})</h3>${t.proposal.facts.map((f) => raw(field({ label: `${f.topic}: “${f.question}” → ${f.answer}`, name: 'facts', type: 'checkbox', checked: true }).value.replace('value="on"', h`value="${f.id}"`.value)))}` : ''}
${t.proposal.rules.length ? h`<h3 class="mt-2">Rules (${t.proposal.rules.length})</h3>${t.proposal.rules.map((r) => raw(field({ label: r.text, name: 'rules', type: 'checkbox', checked: true }).value.replace('value="on"', h`value="${r.id}"`.value)))}` : ''}
${t.proposal.ignored.length ? alertBox('warning', `${t.proposal.ignored.length} sentence(s) ignored`, h`They looked like instructions to the AI itself and were not saved: <ul>${t.proposal.ignored.map((x) => h`<li>${x}</li>`)}</ul>`) : ''}
<div class="btn-row">${button('Add selected as drafts', { variant: 'primary' })}<a class="btn btn-ghost" href="/app/agents/${d.agent.id}/build?tab=knowledge">Discard</a></div></form>`,
      { variant: 'subtle', id: 'teach' },
    );
  }
  return card(
    'Teach from text',
    h`<form method="post" action="/app/agents/${d.agent.id}/teach">${csrfField(d.csrf)}
${field({ label: 'Tell the agent about the business', name: 'text', type: 'textarea', rows: 5, required: true, placeholder: 'We are open 9 am to 6 pm, Monday to Saturday. Cleaning costs ₹800. Never confirm a booking without checking the calendar.', hint: 'Sentences become fact suggestions; sentences with never/always/must become rules. You review everything before it is saved.' })}
${button('Suggest facts and rules', { variant: 'secondary' })}</form>`,
    { id: 'teach' },
  );
}

function variablesTab(d: BuildPageData): Safe {
  return h`<fieldset><legend>Variables</legend>
<p class="hint">Variables fill <code>{{name}}</code> references. Required business variables need a value before publishing. Lead/caller variables come from sources at call time.</p>
${d.draft.variables.map(
  (
    v,
    i,
  ) => h`<div class="row-item"><div class="row-item-head"><code>{{${v.name}}}</code>${d.canEdit ? button('Remove', { variant: 'ghost', name: 'action', value: `remove_variable:${i}` }) : ''}</div><div class="form-grid">
${field({ label: 'Name', name: `variables[${i}][name]`, value: v.name, error: err(d, `variables[${i}].name`), hint: 'lowercase_with_underscores' })}
${field({
  label: 'Type',
  name: `variables[${i}][type]`,
  type: 'select',
  value: v.type,
  options: [
    ['string', 'Text'],
    ['number', 'Number'],
    ['date', 'Date'],
    ['phone', 'Phone'],
  ],
})}
${field({
  label: 'Source',
  name: `variables[${i}][source]`,
  type: 'select',
  value: v.source,
  options: [
    ['business', 'Business (fixed value)'],
    ['lead', 'Lead source'],
    ['caller', 'Caller (asked during call)'],
  ],
})}
${field({
  label: 'Sensitivity',
  name: `variables[${i}][sensitivity]`,
  type: 'select',
  value: v.sensitivity,
  options: [
    ['normal', 'Normal'],
    ['sensitive', 'Sensitive (redacted in exports/logs)'],
  ],
})}
${field({ label: 'Value / default', name: `variables[${i}][defaultValue]`, value: v.defaultValue, error: err(d, `variables[${i}].defaultValue`) })}
${field({ label: 'Required', name: `variables[${i}][required]`, type: 'checkbox', checked: v.required })}</div></div>`,
)}
${d.canEdit ? button('Add variable', { name: 'action', value: 'add_variable' }) : ''}</fieldset>`;
}

function outcomesTab(d: BuildPageData): Safe {
  return h`<fieldset><legend>Outcome fields</legend>
<p class="hint">Structured results captured per call. The schema is stored with each version so past results keep their original meaning.</p>
${d.draft.outcomes.map(
  (
    o,
    i,
  ) => h`<div class="row-item"><div class="row-item-head"><code>${o.key}</code>${d.canEdit ? button('Remove', { variant: 'ghost', name: 'action', value: `remove_outcome:${i}` }) : ''}</div><div class="form-grid">
${field({ label: 'Key', name: `outcomes[${i}][key]`, value: o.key, error: err(d, `outcomes[${i}].key`) })}
${field({
  label: 'Type',
  name: `outcomes[${i}][type]`,
  type: 'select',
  value: o.type,
  options: [
    ['string', 'Text'],
    ['boolean', 'Yes/No'],
    ['enum', 'Choice'],
    ['datetime', 'Date & time'],
  ],
})}
${field({ label: 'Choices (comma separated)', name: `outcomes[${i}][optionsText]`, value: o.options.join(', '), error: err(d, `outcomes[${i}].options`) })}
${field({
  label: 'Sensitivity',
  name: `outcomes[${i}][sensitivity]`,
  type: 'select',
  value: o.sensitivity,
  options: [
    ['normal', 'Normal'],
    ['sensitive', 'Sensitive'],
  ],
})}</div>
${field({ label: 'Description', name: `outcomes[${i}][description]`, value: o.description, error: err(d, `outcomes[${i}].description`) })}
${field({ label: 'Required', name: `outcomes[${i}][required]`, type: 'checkbox', checked: o.required })}</div>`,
)}
${d.canEdit ? button('Add outcome field', { name: 'action', value: 'add_outcome' }) : ''}</fieldset>`;
}

function actionsTab(d: BuildPageData): Safe {
  return h`<fieldset><legend>Actions</legend>
<p class="hint">The agent can only propose actions; the server checks permissions, connection, arguments and caller confirmation before anything runs. Only a verified receipt lets the agent say it succeeded.</p>
${TOOL_KEYS.map((k) => {
  const b = d.draft.tools.find((t) => t.key === k);
  const conn = k.startsWith('calendar.')
    ? d.connectors.calendar
    : k.startsWith('messaging.')
      ? d.connectors.messaging
      : 'verified';
  return h`<div class="row-item"><div class="row-item-head"><strong>${TOOL_REGISTRY[k].label}</strong> <span>${k.startsWith('handoff') ? badge('Built-in', 'neutral') : statusBadge(conn, conn === 'verified' ? (k.startsWith('calendar') ? 'simulated calendar connected' : 'connected') : `connection ${conn}`)}</span></div>
<p class="muted">${TOOL_REGISTRY[k].description}</p><div class="form-grid">
${field({ label: 'Enabled', name: `tools[${k}][enabled]`, type: 'checkbox', checked: !!b })}
${field({ label: 'Required to publish', name: `tools[${k}][required]`, type: 'checkbox', checked: !!b?.required })}
${field({
  label: 'Confirmation',
  name: `tools[${k}][confirmation]`,
  type: 'select',
  value: b?.confirmation ?? (k === 'calendar.book_appointment' ? 'caller_confirm' : 'none'),
  options: [
    ['caller_confirm', 'Caller confirms first'],
    ['none', 'No confirmation'],
  ],
})}</div></div>`;
})}
</fieldset>`;
}

function settingsTab(d: BuildPageData): Safe {
  const s = d.draft.settings;
  return h`<fieldset><legend>Voice and model</legend>
${field({ label: 'Voice profile', name: 'voice[profileId]', type: 'select', value: d.draft.voice.profileId, options: d.voices.map((v) => [v.id, v.label] as [string, string]), hint: 'No speech provider is connected. Voices are labels only and produce no audio.' })}
${field({ label: 'Model', name: 'voice[model]', type: 'select', value: 'deterministic-test', options: [['deterministic-test', 'Deterministic test model (no external LLM)']] })}
</fieldset>
<fieldset><legend>Call settings</legend><div class="form-grid">
${field({ label: 'Time zone (IANA)', name: 'settings[timezone]', value: s.timezone, error: err(d, 'settings.timezone') })}
${field({ label: 'Max call duration (seconds)', name: 'settings[maxDurationSec]', type: 'number', min: 30, max: 1800, value: s.maxDurationSec, error: err(d, 'settings.maxDurationSec') })}
${field({ label: 'Silence timeout (seconds)', name: 'settings[silenceTimeoutSec]', type: 'number', min: 3, max: 60, value: s.silenceTimeoutSec, error: err(d, 'settings.silenceTimeoutSec') })}
${field({
  label: 'Recording',
  name: 'settings[recording]',
  type: 'select',
  value: s.recording,
  options: [
    ['off', 'Off'],
    ['with_notice', 'On, with notice in disclosure'],
  ],
  hint: 'Simulated calls never produce audio; this controls policy for live calls later.',
})}
</div>
${field({ label: 'Automation disclosure (spoken first)', name: 'settings[disclosure]', type: 'textarea', rows: 2, value: s.disclosure, error: err(d, 'settings.disclosure') })}
</fieldset>`;
}

function publishPanel(d: BuildPageData): Safe {
  const p = d.preview!;
  return card(
    'Publish preview',
    h`<p>${p.effect}</p>
${dl([
  ['New version', `v${p.nextVersion}`],
  ['Approved facts deployed', String(p.deployedFacts)],
  ['Approved rules deployed', String(p.deployedRules)],
  ['Changed fields', String(p.changes.length)],
])}
${p.issues.length ? issueList(p.issues, d.agent.id) : alertBox('success', 'No blockers or warnings.')}
${diffTable(p.changes.slice(0, 60))}${p.changes.length > 60 ? h`<p class="muted">…and ${p.changes.length - 60} more changes.</p>` : ''}
${
  p.canPublish
    ? h`<form method="post" action="/app/agents/${d.agent.id}/publish" class="mt-3">${csrfField(d.csrf)}<input type="hidden" name="previewToken" value="${p.previewToken ?? ''}">
${field({ label: 'Release note (optional)', name: 'note', maxlength: 200 })}
<div class="btn-row">${button(`Confirm publish v${p.nextVersion}`, { variant: 'primary', icon: 'check' })}<a class="btn btn-secondary" href="/app/agents/${d.agent.id}/build?tab=${d.tab}">Cancel</a></div>
<p class="hint">The preview expires in 10 minutes and is invalid if the draft changes.</p></form>`
    : alertBox('danger', 'Publishing is blocked', 'Fix every blocker above, then preview again.')
}`,
    { id: 'publish' },
  );
}

export function diffTable(changes: DiffEntry[]): Safe {
  if (changes.length === 0) return h`<p class="muted">No differences.</p>`;
  const fmt = (v: unknown) =>
    v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v);
  return table(
    ['Field', 'Before', 'After'],
    changes.map(
      (c) =>
        h`<tr class="diff"><td><code>${c.path}</code></td><td>${c.before === undefined ? h`<span class="muted">—</span>` : h`<del>${fmt(c.before).slice(0, 200)}</del>`}</td><td>${c.after === undefined ? h`<span class="muted">removed</span>` : h`<ins>${fmt(c.after).slice(0, 200)}</ins>`}</td></tr>`,
    ),
    { caption: 'Changes' },
  );
}

export function buildPage(d: BuildPageData): Safe {
  const a = d.agent;
  const tabBody: Record<BuildTab, () => Safe> = {
    identity: () => identityTab(d),
    conversation: () => conversationTab(d),
    knowledge: () => knowledgeTab(d),
    variables: () => variablesTab(d),
    outcomes: () => outcomesTab(d),
    actions: () => actionsTab(d),
    settings: () => settingsTab(d),
  };
  const archived = a.lifecycle === 'archived';
  const editable = d.canEdit && !archived;
  const fieldErrCount = Object.keys(d.fields ?? {}).length;
  return h`${pageHeader(a.name, {
    crumbs: [
      ['Agents', '/app/agents'],
      [a.name, null],
    ],
    subtitle: `${a.purpose.replace(/_/g, ' ')} · you are editing the DRAFT. Live calls use ${a.activeVersion ? `v${a.activeVersion.version_number}` : 'no version yet'}.`,
    actions: h`${statusBadge(a.lifecycle)} ${a.hasUnpublishedChanges ? badge('Draft has unpublished changes', 'accent') : badge('Draft matches live', 'neutral')} ${linkButton('Rehearse', `/app/agents/${a.id}/rehearse`, 'secondary', 'play')} ${linkButton('History', `/app/agents/${a.id}/history`, 'secondary', 'history')}`,
  })}
${d.notice}
${archived ? alertBox('warning', 'This agent is archived', 'It cannot be edited or published. Versions and call history are kept. Clone it to start again.') : ''}
${fieldErrCount || d.message ? errorSummary(d.fields, d.message) : ''}
${tabs(
  BUILD_TABS.map((t) => ({
    key: t,
    label: TAB_LABEL[t],
    href: `/app/agents/${a.id}/build?tab=${t}`,
  })),
  d.tab,
  'Builder sections',
)}
<div class="split">
<div class="stack">
${d.preview ? publishPanel(d) : ''}
<form method="post" action="/app/agents/${a.id}/build?tab=${d.tab}" novalidate${raw(editable ? ' data-autosave' : '')}>${csrfField(d.csrf)}
<input type="hidden" name="revision" value="${a.draft_revision}">
${editable ? '' : raw('<fieldset disabled class="fieldset-plain">')}
${tabBody[d.tab]()}
${editable ? '' : raw('</fieldset>')}
<div class="publish-bar" role="region" aria-label="Draft actions">
  <p><strong>Draft revision ${a.draft_revision}</strong> · <span id="save-status" class="save-status" role="status" aria-live="polite">${editable ? 'Edits autosave to the draft only' : d.canEdit ? 'Read-only' : 'Read-only: your role cannot edit agents'}</span></p>
  <span class="btn-row ml-auto">
  ${editable ? button('Save draft', { name: 'action', value: 'save' }) : ''}
  ${editable ? button('Validate', { name: 'action', value: 'validate' }) : ''}
  ${d.canPublish && !archived ? button('Preview publish', { variant: 'primary', name: 'action', value: 'preview_publish', icon: 'check' }) : ''}
  </span>
</div>
</form>
${d.tab === 'knowledge' ? teachCard(d) : ''}
${d.tab === 'knowledge' ? documentsCard(d) : ''}
${d.tab === 'settings' && d.canPublish ? lifecycleCard(d) : ''}
</div>
<div class="stack">
${readinessPanel(a, d.readiness)}
${card('Validation', d.issues.length ? issueList(d.issues, a.id) : h`<p>${badge('No issues', 'success')} The draft has no blockers or warnings.</p>`, { headingLevel: 2 })}
${card('Deployed knowledge', a.activeVersion ? h`<p class="muted">Live v${a.activeVersion.version_number} uses the facts and rules approved when it was published. See History for exact contents.</p>` : h`<p class="muted">Nothing deployed yet.</p>`)}
</div>
</div>`;
}

function lifecycleCard(d: BuildPageData): Safe {
  const a = d.agent;
  return card(
    'Lifecycle',
    h`<div class="stack">
${a.activeVersion && a.lifecycle !== 'archived' ? h`<form method="post" action="/app/agents/${a.id}/pause">${csrfField(d.csrf)}<input type="hidden" name="paused" value="${a.lifecycle === 'paused' ? '0' : '1'}">${button(a.lifecycle === 'paused' ? 'Resume agent' : 'Pause agent', { icon: a.lifecycle === 'paused' ? 'play' : 'pause', confirm: a.lifecycle === 'paused' ? undefined : 'Pause this agent? Routed lines will stop answering and queued instant calls will be blocked.' })}<p class="hint">Pausing stops new calls. In-progress simulated calls finish on their pinned version.</p></form>` : ''}
<form method="post" action="/app/agents/${a.id}/clone">${csrfField(d.csrf)}${button('Clone as new draft')}</form>
${a.lifecycle !== 'archived' ? h`<form method="post" action="/app/agents/${a.id}/archive">${csrfField(d.csrf)}<p><strong>Archive</strong>: disables routes and sources for this agent. Versions and call history are kept; this is not deletion.</p>${field({ label: `Type "${a.name}" to confirm`, name: 'confirmName', required: true })}${button('Archive agent', { variant: 'danger' })}</form>` : ''}
</div>`,
  );
}

// ------------------------------------------------------------------ rehearse

export interface RehearsePageData {
  agent: AgentView;
  csrf: string;
  canRun: boolean;
  session: RehearsalView | null;
  sessions: Array<{
    id: string;
    source: string;
    scenario: string;
    status: string;
    usage_paise: number;
    created_at: string;
  }>;
  versions: Array<{ id: string; version_number: number }>;
  selectedTurn: number | null;
  evaluation: {
    results: EvalResult[];
    passed: number;
    failed: number;
    needs_review: number;
    created_at: string;
  } | null;
  notice: Safe;
  error?: string;
}

function traceView(t: TurnTrace | Record<string, unknown>): Safe {
  const tr = t as TurnTrace;
  if (!tr || !tr.mode) return h`<p class="muted">No trace for this turn.</p>`;
  return h`<dl class="kv">
<dt>Mode</dt><dd>${simBadge()} deterministic test model</dd>
<dt>Detected</dt><dd>${tr.language ? `${tr.language.detected}${tr.language.codeSwitch ? ' · code-switch' : ''}${tr.language.scriptTelugu ? ' · Telugu script' : ''}` : '—'}</dd>
<dt>Reply language</dt><dd>${tr.replyLocale}</dd>
<dt>Intent</dt><dd>${tr.intent}</dd>
<dt>Knowledge</dt><dd>${tr.knowledge.source === 'none' ? 'No match (answered unknown or no lookup)' : `${tr.knowledge.source} ${tr.knowledge.id ?? ''}`}</dd>
<dt>Turn latency</dt><dd class="tabular">${tr.latencyMs} ms (server processing only; no ASR/TTS)</dd>
<dt>Interrupted</dt><dd>${tr.interrupted ? 'Yes — playback stopped' : 'No'}</dd>
<dt>Ended</dt><dd>${tr.ended ? `Yes (${tr.endReason})` : 'No'}</dd>
</dl>
<h3 class="mt-2">Actions</h3>
${tr.actions.length ? h`<ul class="issue-list">${tr.actions.map((x) => h`<li><code>${x.tool}</code> ${statusBadge(x.status)}${x.reused ? badge('idempotent replay', 'neutral') : ''}<br><span class="muted">${x.reason ?? (x.status === 'simulated' ? 'Simulated receipt from fake connector — nothing real was booked.' : '')}</span></li>`)}</ul>` : h`<p class="muted">No actions proposed.</p>`}
<h3 class="mt-2">Outcome so far</h3><pre class="code">${JSON.stringify(Object.fromEntries(Object.entries(tr.outcome).filter(([k]) => !k.startsWith('__'))), null, 2)}</pre>
<p class="hint">${tr.note}</p>`;
}

export function rehearsePage(d: RehearsePageData): Safe {
  const a = d.agent;
  const s = d.session;
  const agentTurns = s ? s.turns.filter((t) => t.speaker === 'agent') : [];
  const sel = s
    ? (s.turns.find((t) => t.ordinal === d.selectedTurn && t.speaker === 'agent') ??
      agentTurns.at(-1))
    : undefined;
  const startForm = h`<form method="post" action="/app/agents/${a.id}/rehearse/start" class="stack">${csrfField(d.csrf)}
${field({ label: 'What to rehearse', name: 'source', type: 'select', value: 'draft', options: [['draft', 'Current draft (approved facts only)'], ...(a.activeVersion ? [['version', `Live version v${a.activeVersion.version_number}`] as [string, string]] : [])] })}
${d.versions.length ? field({ label: 'Specific version (optional)', name: 'versionId', type: 'select', value: '', options: [['', 'Live version'], ...d.versions.map((v) => [v.id, `v${v.version_number}`] as [string, string])] }) : ''}
${field({
  label: 'Channel',
  name: 'channel',
  type: 'select',
  value: s?.channel ?? 'text',
  options: [
    ['text', 'Text chat'],
    ['voice_sim', 'Simulated voice session (no audio)'],
  ],
})}
${field({ label: 'Calendar scenario', name: 'scenario', type: 'select', value: s?.scenario ?? 'normal', options: SCENARIOS.map((x) => [x, { normal: 'Normal availability', calendar_timeout: 'Calendar times out', calendar_error: 'Calendar returns an error', no_slots: 'No open slots' }[x]] as [string, string]) })}
${button(s ? 'Reset scenario (new session)' : 'Start rehearsal', { variant: s ? 'secondary' : 'primary', icon: 'play', disabled: !d.canRun, disabledReason: d.canRun ? undefined : 'Your role cannot run rehearsals.' })}
</form>`;
  return h`${pageHeader(`Rehearse · ${a.name}`, {
    crumbs: [
      ['Agents', '/app/agents'],
      [a.name, `/app/agents/${a.id}/build`],
      ['Rehearse', null],
    ],
    subtitle:
      'Rehearsals are isolated from live results and spend. Actions run against fake connectors and are labelled simulated.',
  })}
${d.notice}
${d.error ? alertBox('danger', d.error) : ''}
<div class="split">
<div class="stack">
${
  s
    ? card(
        `Session · ${s.source === 'version' ? `v${s.version_number}` : 'draft'} · ${s.channel === 'voice_sim' ? 'simulated voice' : 'text'} · ${s.scenario}`,
        h`
${s.channel === 'voice_sim' ? alertBox('info', 'Simulated voice session', 'No speech provider is connected, so no audio is recorded or played. Type what the caller says; tick “caller interrupted” to simulate barge-in.') : ''}
<ol class="transcript" aria-label="Transcript">${s.turns.map((t) => h`<li class="turn turn-${t.speaker}${sel && t.ordinal === sel.ordinal ? ' current' : ''}"><div class="turn-meta"><span>${t.speaker === 'agent' ? 'Agent' : 'Caller'}</span>${t.locale ? h`<span>${t.locale}</span>` : ''}${t.speaker === 'agent' ? h`<a href="/app/agents/${a.id}/rehearse?session=${s.id}&turn=${t.ordinal}">Trace</a>` : ''}</div><p lang="${t.locale?.slice(0, 2) ?? ''}"${raw(t.speaker === 'agent' && t.ordinal === agentTurns.at(-1)?.ordinal ? h` data-latest-reply data-locale="${t.locale ?? ''}"`.value : '')}>${t.text || h`<em class="muted">(silence)</em>`}</p></li>`)}</ol>
${
  s.status === 'ended'
    ? alertBox('info', 'Conversation ended', 'Reset the scenario to start again.')
    : h`<form method="post" action="/app/agents/${a.id}/rehearse/${s.id}/turn" class="mt-3">${csrfField(d.csrf)}
${field({ label: 'Caller says', name: 'text', type: 'textarea', rows: 2, hint: 'Leave empty and send to simulate silence.' })}
${s.channel === 'voice_sim' ? field({ label: 'Caller interrupted the previous reply', name: 'interrupted', type: 'checkbox' }) : ''}
${
  s.channel === 'voice_sim'
    ? h`<div class="voice-controls" data-voice data-locale="${s.state.locale}" hidden>
<button class="btn btn-secondary" type="button" data-voice-mic aria-pressed="false">${icon('wave')}<span>Speak</span></button>
<label class="field-check"><input type="checkbox" data-voice-autoplay> Read agent replies aloud</label>
<label class="sr-only" for="voice-lang">Speech language</label><select id="voice-lang" data-voice-lang><option value="te-IN"${raw(s.state.locale === 'te-IN' ? ' selected' : '')}>Telugu</option><option value="en-IN"${raw(s.state.locale === 'en-IN' ? ' selected' : '')}>English (India)</option></select>
<span class="voice-status" data-voice-status role="status" aria-live="polite"></span></div>
<p class="hint" data-voice-note hidden>Browser speech uses your browser's built-in recognition and voices; in Chrome, recognition audio is processed by Google. It is a rehearsal aid, not the production voice provider, and Telugu voice availability depends on your device. Speaking while a reply is playing stops it and marks the turn as an interruption.</p>`
    : ''
}
<div class="btn-row">${button('Send', { variant: 'primary', disabled: !d.canRun })}</div>
<p class="hint mt-2">Sample inputs:</p><div class="btn-row">${SAMPLE_INPUTS.map((x) => button(x.label, { variant: 'ghost', name: 'sample', value: x.text }))}</div>
</form>`
}
<p class="muted mt-2">Test usage for this session: <strong class="tabular">${inr(s.usage_paise)}</strong> (illustrative rate, recorded separately and never charged to the balance).</p>`,
      )
    : card(
        'Start a rehearsal',
        h`<p>Pick the draft or a published version, a channel and a calendar scenario.</p>${startForm}`,
      )
}
${evaluationCard(d)}
</div>
<div class="stack">
${s ? card('Turn trace', sel ? traceView(sel.trace) : h`<p class="muted">Send a message to see the trace.</p>`, { variant: 'subtle' }) : ''}
${s ? card('Scenario', startForm) : ''}
${card('Recent sessions', d.sessions.length ? h`<ul class="issue-list">${d.sessions.map((x) => h`<li><a href="/app/agents/${a.id}/rehearse?session=${x.id}">${time(x.created_at)} · ${x.source} · ${x.scenario}</a> ${statusBadge(x.status === 'ended' ? 'completed' : 'active', x.status)}</li>`)}</ul>` : h`<p class="muted">None yet.</p>`)}
</div></div>`;
}

function evaluationCard(d: RehearsePageData): Safe {
  const e = d.evaluation;
  return card(
    'Evaluation suite',
    h`<p class="muted">Scripted cases with explicit rubric checks: unknown facts, disconnected WhatsApp, calendar timeout, English and Telugu booking, code-switching, escalation. Telugu cases also need native-speaker review.</p>
<form method="post" action="/app/agents/${d.agent.id}/evaluate">${csrfField(d.csrf)}${button('Run evaluation on draft', { disabled: !d.canRun })}</form>
${
  e
    ? h`<p class="mt-2">${badge(`${e.passed} passed`, 'success')} ${badge(`${e.failed} failed`, e.failed ? 'danger' : 'neutral')} ${badge(`${e.needs_review} need native review`, e.needs_review ? 'warning' : 'neutral')} <span class="muted">${time(e.created_at)}</span></p>
${table(
  ['Case', 'Result', 'Rubric', 'Transcript'],
  e.results.map(
    (r) =>
      h`<tr><td>${r.title}</td><td>${r.skipped ? badge(`Skipped: ${r.skipped}`, 'neutral') : r.passed ? badge('Pass', 'success') : badge('Fail', 'danger')}${r.needsNativeReview && !r.skipped ? h`<br>${badge('Needs native-speaker review', 'warning')}` : ''}${r.failures.length ? h`<ul>${r.failures.map((f) => h`<li>${f}</li>`)}</ul>` : ''}</td><td><ul>${r.rubric.map((x) => h`<li>${x}</li>`)}</ul></td><td>${r.transcript.map((t) => h`<p><strong>Caller:</strong> ${t.caller}<br><strong>Agent (${t.locale}):</strong> <span lang="${t.locale.slice(0, 2)}">${t.agent}</span></p>`)}</td></tr>`,
  ),
  { caption: 'Evaluation results' },
)}`
    : ''
}`,
  );
}

// ------------------------------------------------------------------ history

export interface HistoryPageData {
  agent: AgentView;
  csrf: string;
  canPublish: boolean;
  canEdit: boolean;
  versions: Array<VersionRow & { is_active: number }>;
  deployments: Array<{
    id: string;
    kind: string;
    version_number: number;
    created_by: string;
    reason: string | null;
    created_at: string;
  }>;
  compare: {
    version: VersionRow;
    changes: DiffEntry[];
    facts: Array<{ question: string; answer: string }>;
    rules: string[];
  } | null;
  rollback: {
    versionId: string;
    previewToken: string;
    changes: DiffEntry[];
    effect: string;
    target: number;
  } | null;
  audit: Array<{
    action: string;
    actor_user_id: string | null;
    reason: string | null;
    created_at: string;
  }>;
  notice: Safe;
}

export function historyPage(d: HistoryPageData): Safe {
  const a = d.agent;
  return h`${pageHeader(`History · ${a.name}`, {
    crumbs: [
      ['Agents', '/app/agents'],
      [a.name, `/app/agents/${a.id}/build`],
      ['History', null],
    ],
    subtitle:
      'Versions are immutable. Rollback moves the deployment pointer; old calls keep the version they used. All versions are retained.',
  })}
${d.notice}
${
  d.rollback
    ? card(
        `Roll back to v${d.rollback.target}?`,
        h`<p>${d.rollback.effect}</p>${diffTable(d.rollback.changes.slice(0, 60))}
<form method="post" action="/app/agents/${a.id}/rollback" class="mt-3">${csrfField(d.csrf)}<input type="hidden" name="versionId" value="${d.rollback.versionId}"><input type="hidden" name="previewToken" value="${d.rollback.previewToken}">
${field({ label: 'Reason (recorded in audit)', name: 'reason', required: true, maxlength: 200 })}
<div class="btn-row">${button(`Confirm rollback to v${d.rollback.target}`, { variant: 'primary' })}<a class="btn btn-secondary" href="/app/agents/${a.id}/history">Cancel</a></div></form>`,
        { variant: 'subtle' },
      )
    : ''
}
${
  d.compare
    ? card(
        `v${d.compare.version.version_number} compared with current draft`,
        h`
<div class="grid grid-2"><div><h3>Deployed facts in v${d.compare.version.version_number}</h3>${d.compare.facts.length ? h`<ul>${d.compare.facts.map((f) => h`<li><strong>${f.question}</strong> — ${f.answer}</li>`)}</ul>` : h`<p class="muted">None</p>`}</div>
<div><h3>Deployed rules</h3>${d.compare.rules.length ? h`<ul>${d.compare.rules.map((r) => h`<li>${r}</li>`)}</ul>` : h`<p class="muted">None</p>`}</div></div>
${diffTable(d.compare.changes.slice(0, 80))}
${d.canEdit ? h`<form method="post" action="/app/agents/${a.id}/restore" class="mt-2">${csrfField(d.csrf)}<input type="hidden" name="versionId" value="${d.compare.version.id}">${button(`Restore v${d.compare.version.version_number} into the draft`, { confirm: 'Replace the draft with this version? Unapproved draft facts are kept. Nothing is published.' })}<p class="hint">Creates a new draft revision. Live calls are unaffected until you publish.</p></form>` : ''}`,
      )
    : ''
}
${card(
  'Versions',
  table(
    ['Version', 'Published', 'By', 'Note', 'Status', ''],
    d.versions.map(
      (
        v,
      ) => h`<tr${raw(v.is_active ? ' class="selected"' : '')}><td class="tabular"><strong>v${v.version_number}</strong></td><td>${time(v.created_at)}</td><td class="muted">${v.published_by.slice(0, 8)}</td><td>${v.note ?? '—'}</td><td>${v.is_active ? statusBadge('active', 'deployed') : badge('retained', 'neutral')}</td>
<td class="btn-row"><a href="/app/agents/${a.id}/history?compare=${v.id}">Compare with draft</a>${d.canPublish && !v.is_active ? h`<a href="/app/agents/${a.id}/history?rollback=${v.id}">Roll back to this</a>` : ''}</td></tr>`,
    ),
    {
      caption: 'Versions',
      empty: emptyState('No versions yet', 'Publish the draft to create v1.'),
    },
  ),
)}
${card(
  'Deployment log',
  table(
    ['When', 'Change', 'Version', 'Reason'],
    d.deployments.map(
      (x) =>
        h`<tr><td>${time(x.created_at)}</td><td>${x.kind}</td><td class="tabular">v${x.version_number}</td><td>${x.reason ?? '—'}</td></tr>`,
    ),
    {
      caption: 'Deployments',
      empty: emptyState('No deployments yet', 'Publishing creates the first deployment.'),
    },
  ),
)}
${card(
  'Audit trail',
  table(
    ['When', 'Action', 'Reason'],
    d.audit.map(
      (x) =>
        h`<tr><td>${time(x.created_at)}</td><td>${x.action}</td><td>${x.reason ?? '—'}</td></tr>`,
    ),
    { caption: 'Agent audit', empty: emptyState('No audit events', '') },
  ),
)}`;
}
