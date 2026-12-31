import { describe, expect, it } from 'vitest';
import {
  CONNECTION_LABEL,
  connectionLabel,
  connectionTone,
  END_REASON,
  LOCALE_NAME,
  TABS,
  apiFieldToPath,
  fieldId,
  formatValue,
  isTab,
  issuesFor,
  issuesForTab,
  newItemId,
  sameDraft,
  setIn,
  tabForField,
  tabLabel,
  type Issue,
} from '../../src/lib/agents';
import { NAV, isActive } from '../../src/lib/nav';

const issue = (field: string, severity: Issue['severity'] = 'blocker'): Issue => ({
  severity,
  code: 'x',
  field,
  message: 'm',
  fix: 'f',
});

describe('agent builder helpers', () => {
  it('has the seven builder sections in order', () => {
    expect(TABS.map((t) => t.id)).toEqual([
      'identity',
      'conversation',
      'knowledge',
      'variables',
      'outcomes',
      'actions',
      'settings',
    ]);
    expect(isTab('knowledge')).toBe(true);
    expect(isTab('nope')).toBe(false);
    expect(isTab(undefined)).toBe(false);
  });

  it('sends every publish issue to the section that edits its field', () => {
    expect(tabForField('identity.business_name')).toBe('identity');
    expect(tabForField('modes')).toBe('identity');
    expect(tabForField('locales[1].greeting')).toBe('conversation');
    expect(tabForField('default_locale')).toBe('conversation');
    expect(tabForField('escalation.target')).toBe('conversation');
    expect(tabForField('facts[0]')).toBe('knowledge');
    expect(tabForField('variables[2].default_value')).toBe('variables');
    expect(tabForField('outcomes[0].options')).toBe('outcomes');
    expect(tabForField('tools[1].confirmation')).toBe('actions');
    expect(tabForField('settings.timezone')).toBe('settings');
    expect(tabForField('voice.profile_id')).toBe('settings');
  });

  it('maps field paths to stable element ids and API keys to paths', () => {
    expect(fieldId('locales[1].greeting')).toBe('f-locales-1-greeting');
    expect(fieldId('tools[0]')).toBe('f-tools-0');
    expect(fieldId('settings.timezone')).toBe('f-settings-timezone');
    expect(apiFieldToPath('draft.locales.0.greeting')).toBe('locales[0].greeting');
    expect(apiFieldToPath('draft.settings.max_duration_sec')).toBe('settings.max_duration_sec');
    expect(apiFieldToPath('name')).toBe('name');
  });

  it('groups issues by section and by field', () => {
    const list = [
      issue('tools[1]'),
      issue('tools[1].confirmation'),
      issue('tools[10]'),
      issue('facts', 'warning'),
    ];
    expect(issuesForTab(list, 'actions')).toHaveLength(3);
    expect(issuesFor(list, 'tools[1]').map((i) => i.field)).toEqual([
      'tools[1]',
      'tools[1].confirmation',
    ]);
  });

  it('updates nested values without mutating the original', () => {
    const draft = { locales: [{ code: 'te-IN', greeting: 'a' }], modes: { inbound: true } };
    const next = setIn(draft, ['locales', 0, 'greeting'], 'b');
    expect(next.locales[0]?.greeting).toBe('b');
    expect(draft.locales[0]?.greeting).toBe('a');
    expect(next.modes).toBe(draft.modes);
    expect(
      sameDraft(draft, { modes: { inbound: true }, locales: [{ greeting: 'a', code: 'te-IN' }] }),
    ).toBe(true);
    expect(sameDraft(draft, next)).toBe(false);
  });

  it('formats diff values readably and makes API-compatible ids', () => {
    expect(formatValue(null)).toBe('(none)');
    expect(formatValue('')).toBe('(empty)');
    expect(formatValue(true)).toBe('Yes');
    expect(formatValue([])).toBe('(empty list)');
    expect(formatValue(5)).toBe('5');
    expect(newItemId()).toMatch(/^[0-9a-f]{8}$/);
  });

  it('names sections, connections, languages and end reasons in plain words', () => {
    expect(tabLabel('settings')).toBe('Voice & settings');
    expect(CONNECTION_LABEL.verified).toBe('verified');
    expect(Object.values(CONNECTION_LABEL)).not.toContain('connected');
    // A simulator is never presented as a real, verified provider (requirements N4.4).
    expect(connectionLabel('verified', true)).toBe('simulated (rehearsals only)');
    expect(connectionTone('verified', true)).toBe('badge-info');
    expect(connectionLabel('revoked', true)).toBe('simulated, turned off');
    expect(connectionLabel('verified', false)).toBe('verified');
    expect(connectionTone('verified', false)).toBe('badge-ok');
    expect(connectionTone('unconfigured', false)).toBe('badge-warn');
    expect(CONNECTION_LABEL.unconfigured).toBe('not set up');
    expect(LOCALE_NAME['te-IN']).toBe('Telugu');
    expect(END_REASON.caller_opt_out).toBe('the caller asked not to be called again');
  });

  it('adds Agents to the navigation with exactly one active item per route', () => {
    expect(NAV.map((n) => n.label)).toContain('Agents');
    for (const path of ['/app/agents', '/app/agents/new', '/app/agents/x/rehearse']) {
      expect(NAV.filter((n) => isActive(path, n.href)).map((n) => n.href)).toEqual(['/app/agents']);
    }
  });
});

describe('reach', () => {
  it('turns a request that never arrives into an ordinary failure', async () => {
    const { reach, UNREACHABLE } = await import('../../src/lib/reach');
    const failed = await reach<number>(() => Promise.reject(new TypeError('Failed to fetch')));
    expect(failed).toEqual({ ok: false, status: 0, code: 'unreachable', message: UNREACHABLE });
    const ok = await reach<number>(() => Promise.resolve({ ok: true as const, data: 1 }));
    expect(ok).toEqual({ ok: true, data: 1 });
  });
});
