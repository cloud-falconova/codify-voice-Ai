'use client';

import { connectionLabel, connectionTone, newItemId, type Draft, type Issue } from '@/lib/agents';
import type { Schemas } from '@/server/api';
import {
  CheckInput,
  NumberInput,
  RowProblems,
  SelectInput,
  TextArea,
  TextInput,
  type Edit,
} from '@/ui/agents/fields';

type Catalog = Schemas['AgentCatalogOut'];

/** After removing an item its button is gone: move focus to the list's Add button. */
const focusLater = (id: string) =>
  window.requestAnimationFrame(() => document.getElementById(id)?.focus());
type Locale = Draft['locales'][number];
type Fact = Draft['facts'][number];
type Rule = Draft['rules'][number];
type Variable = Draft['variables'][number];
type Outcome = Draft['outcomes'][number];
type Tool = Draft['tools'][number];

export interface PanelProps {
  draft: Draft;
  edit: Edit;
  issues: readonly Issue[];
  disabled: boolean;
  catalog: Catalog;
}

const TONES = [
  { value: 'warm', label: 'Warm' },
  { value: 'formal', label: 'Formal' },
  { value: 'concise', label: 'Concise' },
] as const;

export function IdentityPanel({
  draft,
  edit,
  issues,
  disabled,
  name,
  onName,
}: PanelProps & { name: string; onName: (value: string) => void }) {
  const id = draft.identity;
  return (
    <div className="stack">
      <TextInput
        path={['name']}
        label="Agent name"
        hint="Only your team sees this name."
        value={name}
        maxLength={60}
        onChange={onName}
        issues={issues}
        disabled={disabled}
        error={name.trim().length < 2 ? 'Use at least 2 characters.' : undefined}
      />
      <TextInput
        path={['identity', 'business_name']}
        label="Business name"
        hint="Callers hear this name."
        value={id.business_name}
        maxLength={80}
        onChange={(v) => edit(['identity', 'business_name'], v)}
        issues={issues}
        disabled={disabled}
      />
      <TextInput
        path={['identity', 'display_name']}
        label="Assistant role"
        value={id.display_name}
        maxLength={60}
        onChange={(v) => edit(['identity', 'display_name'], v)}
        issues={issues}
        disabled={disabled}
      />
      <TextArea
        path={['identity', 'persona']}
        label="Persona"
        hint="How the assistant comes across, in one or two sentences."
        value={id.persona}
        maxLength={400}
        onChange={(v) => edit(['identity', 'persona'], v)}
        issues={issues}
        disabled={disabled}
      />
      <SelectInput
        path={['identity', 'tone']}
        label="Tone"
        value={id.tone}
        options={TONES}
        onChange={(v) => edit(['identity', 'tone'], v)}
        issues={issues}
        disabled={disabled}
      />
      <fieldset className="field" aria-describedby="modes-hint">
        <legend>Job modes</legend>
        <p id="modes-hint" className="hint">
          Enable at least one. Phone numbers and lead sources are connected in Calling (Phase 4).
        </p>
        <CheckInput
          path={['modes', 'inbound']}
          label="Answer inbound calls as a receptionist"
          checked={draft.modes.inbound}
          onChange={(v) => edit(['modes', 'inbound'], v)}
          issues={issues}
          disabled={disabled}
        />
        <CheckInput
          path={['modes', 'instant']}
          label="Call new leads back instantly"
          checked={draft.modes.instant}
          onChange={(v) => edit(['modes', 'instant'], v)}
          issues={issues}
          disabled={disabled}
        />
        <RowProblems issues={issues} path="modes" />
      </fieldset>
    </div>
  );
}

const ESCALATION = [
  { value: 'take_message', label: 'Take a message for a callback' },
  { value: 'human_transfer', label: 'Transfer to a person (needs telephony)' },
  { value: 'none', label: 'No escalation' },
] as const;

export function ConversationPanel({ draft, edit, issues, disabled, catalog }: PanelProps) {
  const enabled = new Set(draft.locales.map((l) => l.code));
  const choices: Locale['code'][] = draft.locales.length
    ? draft.locales.map((l) => l.code)
    : [draft.default_locale];
  const toggle = (code: Locale['code'], on: boolean) => {
    if (on) {
      edit(['locales'], [...draft.locales, { code, greeting: '' }]);
      return;
    }
    const rest = draft.locales.filter((l) => l.code !== code);
    const fallback = draft.default_locale === code && rest[0] ? rest[0].code : draft.default_locale;
    edit([], { ...draft, locales: rest, default_locale: fallback });
  };
  return (
    <div className="stack">
      <fieldset className="field">
        <legend>Languages</legend>
        <p className="hint">
          Telugu and English (India) are evaluated. Planned languages are accepted in drafts but
          replies fall back to the default language.
        </p>
        {catalog.locales.map((l) => (
          <div className="field-check" key={l.code}>
            <input
              id={`locale-${l.code}`}
              type="checkbox"
              checked={enabled.has(l.code)}
              disabled={disabled}
              onChange={(e) => toggle(l.code, e.target.checked)}
            />
            <label htmlFor={`locale-${l.code}`}>
              {l.label} <span className="muted">({l.code})</span>
            </label>
          </div>
        ))}
        <RowProblems issues={issues} path="locales" />
      </fieldset>
      {draft.locales.map((l, i) => (
        <TextArea
          key={l.code}
          path={['locales', i, 'greeting']}
          label={`Greeting · ${catalog.locales.find((c) => c.code === l.code)?.label ?? l.code}`}
          hint="Use {{variable}} for values such as {{business_name}}."
          value={l.greeting}
          maxLength={400}
          lang={l.code}
          onChange={(v) => edit(['locales', i, 'greeting'], v)}
          issues={issues}
          disabled={disabled}
        />
      ))}
      <SelectInput
        path={['default_locale']}
        label="Default language"
        hint="Used when the caller's language is unclear or not enabled."
        value={draft.default_locale}
        options={choices.map((code) => ({
          value: code,
          label: catalog.locales.find((c) => c.code === code)?.label ?? code,
        }))}
        onChange={(v) => edit(['default_locale'], v)}
        issues={issues}
        disabled={disabled}
      />
      <TextArea
        path={['instructions']}
        label="Conversation instructions"
        hint="What the agent should do. Approved facts and rules add to this."
        value={draft.instructions}
        maxLength={6000}
        rows={6}
        onChange={(v) => edit(['instructions'], v)}
        issues={issues}
        disabled={disabled}
      />
      <SelectInput
        path={['escalation', 'mode']}
        label="When the caller needs a person"
        value={draft.escalation.mode}
        options={ESCALATION}
        onChange={(v) => edit(['escalation', 'mode'], v)}
        issues={issues}
        disabled={disabled}
      />
      {draft.escalation.mode === 'human_transfer' ? (
        <TextInput
          path={['escalation', 'target']}
          label="Transfer target"
          value={draft.escalation.target}
          maxLength={80}
          onChange={(v) => edit(['escalation', 'target'], v)}
          issues={issues}
          disabled={disabled}
        />
      ) : null}
    </div>
  );
}

export function FactsAndRules({ draft, edit, issues, disabled }: PanelProps) {
  const setFact = (i: number, patch: Partial<Fact>) =>
    edit(['facts', i], { ...draft.facts[i], ...patch });
  const setRule = (i: number, patch: Partial<Rule>) =>
    edit(['rules', i], { ...draft.rules[i], ...patch });
  return (
    <div className="stack">
      <section className="stack" aria-labelledby="facts-h">
        <div className="row">
          <h3 id="facts-h">Business facts</h3>
          <span className="muted">
            {draft.facts.filter((f) => f.status === 'approved').length} approved ·{' '}
            {draft.facts.filter((f) => f.status === 'draft').length} draft
          </span>
        </div>
        <p className="hint">
          Only approved facts are published. Drafts from teaching or uploads wait here for review.
        </p>
        <RowProblems issues={issues} path="facts" />
        {draft.facts.map((f, i) => (
          <fieldset key={f.id} className="item-card" data-status={f.status}>
            <legend>
              Fact {i + 1}{' '}
              <span className={f.status === 'approved' ? 'badge badge-ok' : 'badge badge-warn'}>
                {f.status === 'approved' ? 'Approved' : 'Draft'}
              </span>
            </legend>
            <RowProblems issues={issues} path={`facts[${i}]`} />
            <TextInput
              path={['facts', i, 'question']}
              label="Question callers ask"
              value={f.question}
              maxLength={300}
              onChange={(v) => setFact(i, { question: v })}
              issues={issues}
              disabled={disabled}
            />
            <TextArea
              path={['facts', i, 'answer']}
              label="Answer"
              value={f.answer}
              maxLength={1000}
              onChange={(v) => setFact(i, { answer: v })}
              issues={issues}
              disabled={disabled}
            />
            <TextInput
              path={['facts', i, 'topic']}
              label="Topic"
              value={f.topic}
              maxLength={60}
              onChange={(v) => setFact(i, { topic: v })}
              issues={issues}
              disabled={disabled}
            />
            <div className="row">
              <button
                type="button"
                className="btn btn-secondary btn-small"
                disabled={disabled}
                onClick={() =>
                  setFact(i, { status: f.status === 'approved' ? 'draft' : 'approved' })
                }
              >
                {f.status === 'approved' ? 'Move back to draft' : 'Approve'}
                <span className="visually-hidden"> fact {i + 1}</span>
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-small"
                disabled={disabled}
                onClick={() => {
                  edit(
                    ['facts'],
                    draft.facts.filter((_, j) => j !== i),
                  );
                  focusLater('add-fact');
                }}
              >
                Remove<span className="visually-hidden"> fact {i + 1}</span>
              </button>
            </div>
          </fieldset>
        ))}
        <button
          id="add-fact"
          type="button"
          className="btn btn-secondary"
          disabled={disabled || draft.facts.length >= 200}
          onClick={() =>
            edit(
              ['facts'],
              [
                ...draft.facts,
                { id: newItemId(), topic: '', question: '', answer: '', status: 'draft' },
              ],
            )
          }
        >
          Add a fact
        </button>
      </section>
      <section className="stack" aria-labelledby="rules-h">
        <h3 id="rules-h">Behaviour rules</h3>
        {draft.rules.map((r, i) => (
          <fieldset key={r.id} className="item-card" data-status={r.status}>
            <legend>
              Rule {i + 1}{' '}
              <span className={r.status === 'approved' ? 'badge badge-ok' : 'badge badge-warn'}>
                {r.status === 'approved' ? 'Approved' : 'Draft'}
              </span>
            </legend>
            <TextArea
              path={['rules', i, 'text']}
              label="Rule"
              value={r.text}
              maxLength={500}
              rows={2}
              onChange={(v) => setRule(i, { text: v })}
              issues={issues}
              disabled={disabled}
            />
            <div className="row">
              <button
                type="button"
                className="btn btn-secondary btn-small"
                disabled={disabled}
                onClick={() =>
                  setRule(i, { status: r.status === 'approved' ? 'draft' : 'approved' })
                }
              >
                {r.status === 'approved' ? 'Move back to draft' : 'Approve'}
                <span className="visually-hidden"> rule {i + 1}</span>
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-small"
                disabled={disabled}
                onClick={() => {
                  edit(
                    ['rules'],
                    draft.rules.filter((_, j) => j !== i),
                  );
                  focusLater('add-rule');
                }}
              >
                Remove<span className="visually-hidden"> rule {i + 1}</span>
              </button>
            </div>
          </fieldset>
        ))}
        <button
          id="add-rule"
          type="button"
          className="btn btn-secondary"
          disabled={disabled || draft.rules.length >= 100}
          onClick={() =>
            edit(['rules'], [...draft.rules, { id: newItemId(), text: '', status: 'draft' }])
          }
        >
          Add a rule
        </button>
      </section>
    </div>
  );
}

const VARIABLE_TYPES = [
  { value: 'string', label: 'Text' },
  { value: 'number', label: 'Number' },
  { value: 'date', label: 'Date' },
  { value: 'phone', label: 'Phone' },
] as const;
const SOURCES = [
  { value: 'business', label: 'Business (fixed value)' },
  { value: 'caller', label: 'Caller (said during the call)' },
  { value: 'lead', label: 'Lead (from the lead source)' },
] as const;
const SENSITIVITY = [
  { value: 'normal', label: 'Normal' },
  { value: 'sensitive', label: 'Sensitive (masked in results)' },
] as const;

export function VariablesPanel({ draft, edit, issues, disabled }: PanelProps) {
  const set = (i: number, patch: Partial<Variable>) =>
    edit(['variables', i], { ...draft.variables[i], ...patch });
  return (
    <div className="stack">
      <p className="hint">
        Reference a variable as {'{{name}}'} in greetings, instructions, facts and rules.
      </p>
      {draft.variables.map((v, i) => (
        <fieldset key={i} className="item-card">
          <legend>{v.name || `Variable ${i + 1}`}</legend>
          <TextInput
            path={['variables', i, 'name']}
            label="Name"
            hint="Lower case letters, digits and underscores, starting with a letter."
            value={v.name}
            maxLength={40}
            onChange={(name) => set(i, { name: name.toLowerCase().replace(/[^a-z0-9_]/g, '_') })}
            issues={issues}
            disabled={disabled}
          />
          <SelectInput
            path={['variables', i, 'type']}
            label="Type"
            value={v.type}
            options={VARIABLE_TYPES}
            onChange={(type) => set(i, { type })}
            issues={issues}
            disabled={disabled}
          />
          <SelectInput
            path={['variables', i, 'source']}
            label="Source"
            value={v.source}
            options={SOURCES}
            onChange={(source) => set(i, { source })}
            issues={issues}
            disabled={disabled}
          />
          <TextInput
            path={['variables', i, 'default_value']}
            label="Value"
            value={v.default_value}
            maxLength={200}
            onChange={(value) => set(i, { default_value: value })}
            issues={issues}
            disabled={disabled}
          />
          <CheckInput
            path={['variables', i, 'required']}
            label="Required"
            checked={v.required}
            onChange={(required) => set(i, { required })}
            issues={issues}
            disabled={disabled}
          />
          <SelectInput
            path={['variables', i, 'sensitivity']}
            label="Sensitivity"
            value={v.sensitivity}
            options={SENSITIVITY}
            onChange={(sensitivity) => set(i, { sensitivity })}
            issues={issues}
            disabled={disabled}
          />
          <button
            type="button"
            className="btn btn-ghost btn-small"
            disabled={disabled}
            onClick={() => {
              edit(
                ['variables'],
                draft.variables.filter((_, j) => j !== i),
              );
              focusLater('add-variable');
            }}
          >
            Remove<span className="visually-hidden"> variable {v.name}</span>
          </button>
        </fieldset>
      ))}
      <button
        id="add-variable"
        type="button"
        className="btn btn-secondary"
        disabled={disabled || draft.variables.length >= 50}
        onClick={() =>
          edit(
            ['variables'],
            [
              ...draft.variables,
              {
                name: `variable_${draft.variables.length + 1}`,
                type: 'string',
                required: false,
                source: 'business',
                default_value: '',
                sensitivity: 'normal',
              },
            ],
          )
        }
      >
        Add a variable
      </button>
    </div>
  );
}

const OUTCOME_TYPES = [
  { value: 'string', label: 'Text' },
  { value: 'boolean', label: 'Yes / no' },
  { value: 'enum', label: 'Choice' },
  { value: 'datetime', label: 'Date and time' },
] as const;

export function OutcomesPanel({ draft, edit, issues, disabled }: PanelProps) {
  const set = (i: number, patch: Partial<Outcome>) =>
    edit(['outcomes', i], { ...draft.outcomes[i], ...patch });
  return (
    <div className="stack">
      <p className="hint">
        Outcome fields are filled during each conversation and appear in results.
      </p>
      <RowProblems issues={issues} path="outcomes" />
      {draft.outcomes.map((o, i) => (
        <fieldset key={i} className="item-card">
          <legend>{o.key || `Outcome ${i + 1}`}</legend>
          <TextInput
            path={['outcomes', i, 'key']}
            label="Key"
            value={o.key}
            maxLength={40}
            onChange={(key) => set(i, { key: key.toLowerCase().replace(/[^a-z0-9_]/g, '_') })}
            issues={issues}
            disabled={disabled}
          />
          <SelectInput
            path={['outcomes', i, 'type']}
            label="Type"
            value={o.type}
            options={OUTCOME_TYPES}
            onChange={(type) => set(i, { type })}
            issues={issues}
            disabled={disabled}
          />
          {o.type === 'enum' ? (
            <TextInput
              path={['outcomes', i, 'options']}
              label="Choices (comma separated)"
              value={o.options.join(', ')}
              maxLength={800}
              onChange={(v) =>
                set(i, {
                  options: v
                    .split(',')
                    .map((x) => x.trimStart().slice(0, 40))
                    .slice(0, 20),
                })
              }
              issues={issues}
              disabled={disabled}
            />
          ) : null}
          <TextArea
            path={['outcomes', i, 'description']}
            label="When to fill it"
            value={o.description}
            maxLength={300}
            rows={2}
            onChange={(description) => set(i, { description })}
            issues={issues}
            disabled={disabled}
          />
          <CheckInput
            path={['outcomes', i, 'required']}
            label="Required"
            checked={o.required}
            onChange={(required) => set(i, { required })}
            issues={issues}
            disabled={disabled}
          />
          <SelectInput
            path={['outcomes', i, 'sensitivity']}
            label="Sensitivity"
            value={o.sensitivity}
            options={SENSITIVITY}
            onChange={(sensitivity) => set(i, { sensitivity })}
            issues={issues}
            disabled={disabled}
          />
          <button
            type="button"
            className="btn btn-ghost btn-small"
            disabled={disabled}
            onClick={() => {
              edit(
                ['outcomes'],
                draft.outcomes.filter((_, j) => j !== i),
              );
              focusLater('add-outcome');
            }}
          >
            Remove<span className="visually-hidden"> outcome {o.key}</span>
          </button>
        </fieldset>
      ))}
      <button
        id="add-outcome"
        type="button"
        className="btn btn-secondary"
        disabled={disabled || draft.outcomes.length >= 40}
        onClick={() =>
          edit(
            ['outcomes'],
            [
              ...draft.outcomes,
              {
                key: `outcome_${draft.outcomes.length + 1}`,
                type: 'string',
                description: '',
                required: false,
                options: [],
                sensitivity: 'normal',
              },
            ],
          )
        }
      >
        Add an outcome field
      </button>
    </div>
  );
}

const CONFIRMATION = [
  { value: 'caller_confirm', label: 'Caller confirms first' },
  { value: 'none', label: 'No confirmation' },
] as const;

export function ActionsPanel({
  draft,
  edit,
  issues,
  disabled,
  catalog,
  connectors,
  simulated,
}: PanelProps & { connectors: Record<string, string>; simulated: readonly string[] }) {
  return (
    <div className="stack">
      <p className="hint">
        The agent can only propose an action. The server checks the binding, the connection and the
        caller&apos;s confirmation before anything runs, and a result is only spoken after a
        receipt.
      </p>
      <RowProblems issues={issues} path="tools" />
      {catalog.tools.map((t) => {
        const index = draft.tools.findIndex((b) => b.key === t.key);
        const bound: Tool | undefined = draft.tools[index];
        const status = t.connector ? (connectors[t.connector] ?? 'unconfigured') : 'verified';
        return (
          <fieldset key={t.key} className="item-card">
            <legend>{t.label}</legend>
            <p className="hint">
              {t.description}{' '}
              {t.connector ? (
                <span
                  className={`badge ${connectionTone(status, simulated.includes(t.connector))}`}
                >
                  {t.connector === 'calendar' ? 'Calendar' : 'Messaging'}:{' '}
                  {connectionLabel(status, simulated.includes(t.connector))}
                </span>
              ) : null}
            </p>
            {index >= 0 ? <RowProblems issues={issues} path={`tools[${index}]`} /> : null}
            <div className="field-check">
              <input
                id={`tool-${t.key}`}
                type="checkbox"
                checked={index >= 0}
                disabled={disabled}
                onChange={(e) =>
                  edit(
                    ['tools'],
                    e.target.checked
                      ? [
                          ...draft.tools,
                          {
                            key: t.key,
                            required: false,
                            confirmation: t.side_effect ? 'caller_confirm' : 'none',
                          },
                        ]
                      : draft.tools.filter((b) => b.key !== t.key),
                  )
                }
              />
              <label htmlFor={`tool-${t.key}`}>Enabled</label>
            </div>
            {bound ? (
              <>
                <CheckInput
                  path={['tools', index, 'required']}
                  label="Required for publishing"
                  checked={bound.required}
                  onChange={(required) => edit(['tools', index], { ...bound, required })}
                  issues={issues}
                  disabled={disabled}
                />
                <SelectInput
                  path={['tools', index, 'confirmation']}
                  label="Confirmation"
                  value={bound.confirmation}
                  options={CONFIRMATION}
                  onChange={(confirmation) => edit(['tools', index], { ...bound, confirmation })}
                  issues={issues}
                  disabled={disabled}
                />
              </>
            ) : null}
          </fieldset>
        );
      })}
    </div>
  );
}

const VOICES = [
  { value: 'sim-te-f1', label: 'Simulated Telugu voice (female)' },
  { value: 'sim-te-m1', label: 'Simulated Telugu voice (male)' },
  { value: 'sim-en-f1', label: 'Simulated English voice (female)' },
  { value: 'sim-en-m1', label: 'Simulated English voice (male)' },
] as const;
const RECORDING = [
  { value: 'off', label: 'Off' },
  { value: 'with_notice', label: 'Record, with notice to the caller' },
] as const;

export function SettingsPanel({ draft, edit, issues, disabled }: PanelProps) {
  const s = draft.settings;
  const voices = VOICES.some((v) => v.value === draft.voice.profile_id)
    ? VOICES
    : [...VOICES, { value: draft.voice.profile_id, label: draft.voice.profile_id }];
  return (
    <div className="stack">
      <SelectInput
        path={['voice', 'profile_id']}
        label="Voice"
        hint="Rehearsals use your browser's speech voices; live voices arrive with the media layer."
        value={draft.voice.profile_id}
        options={voices}
        onChange={(v) => edit(['voice', 'profile_id'], v)}
        issues={issues}
        disabled={disabled}
      />
      <TextInput
        path={['settings', 'timezone']}
        label="Time zone"
        hint="An IANA name such as Asia/Kolkata. Dates such as “tomorrow” are read in this zone."
        value={s.timezone}
        maxLength={64}
        onChange={(v) => edit(['settings', 'timezone'], v)}
        issues={issues}
        disabled={disabled}
      />
      <NumberInput
        path={['settings', 'max_duration_sec']}
        label="Maximum call length (seconds)"
        value={s.max_duration_sec}
        min={30}
        max={1800}
        onChange={(v) => edit(['settings', 'max_duration_sec'], Math.min(1800, Math.max(30, v)))}
        issues={issues}
        disabled={disabled}
      />
      <NumberInput
        path={['settings', 'silence_timeout_sec']}
        label="Silence before checking in (seconds)"
        value={s.silence_timeout_sec}
        min={3}
        max={60}
        onChange={(v) => edit(['settings', 'silence_timeout_sec'], Math.min(60, Math.max(3, v)))}
        issues={issues}
        disabled={disabled}
      />
      <SelectInput
        path={['settings', 'recording']}
        label="Call recording"
        value={s.recording}
        options={RECORDING}
        onChange={(v) => edit(['settings', 'recording'], v)}
        issues={issues}
        disabled={disabled}
      />
      <TextArea
        path={['settings', 'disclosure']}
        label="Automation disclosure"
        hint="Said at the start of every conversation."
        value={s.disclosure}
        maxLength={300}
        rows={2}
        onChange={(v) => edit(['settings', 'disclosure'], v)}
        issues={issues}
        disabled={disabled}
      />
    </div>
  );
}
