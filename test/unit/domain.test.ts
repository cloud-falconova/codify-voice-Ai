import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultDraft, parseDraft } from '../../src/domain/agentSchema.ts';
import { blockers, validateDraft } from '../../src/domain/publishValidation.ts';
import { detectLanguage, requestedLanguage } from '../../src/domain/runtime/language.ts';
import {
  bareName,
  classify,
  extractDate,
  extractName,
  extractTime,
} from '../../src/domain/runtime/testModel.ts';
import { can } from '../../src/domain/rbac.ts';
import { diff } from '../../src/domain/agents.ts';
import { matchFact } from '../../src/domain/knowledge.ts';

const connected = { calendar: 'verified', messaging: 'unconfigured' } as const;
const base = () => {
  const d = defaultDraft('inbound_receptionist', {
    businessName: 'Sunrise',
    timezone: 'Asia/Kolkata',
    locales: ['te-IN', 'en-IN'],
  });
  d.facts = [
    { id: 'f', topic: 'hours', question: 'Opening hours?', answer: '9 to 6', status: 'approved' },
  ];
  return d;
};

test('default draft validates with no blockers', () => {
  assert.deepEqual(blockers(validateDraft(base(), connected)), []);
  assert.deepEqual(parseDraft(base()), base(), 'parseDraft round-trips');
});

test('undefined variable and unresolved placeholders block publishing with exact field', () => {
  const d = base();
  d.locales[1].greeting = 'Welcome to {{clinic_address}}';
  d.instructions += ' Our address is [address].';
  const b = blockers(validateDraft(d, connected));
  assert.ok(b.some((i) => i.code === 'undefined_variable' && i.field === 'locales[1].greeting'));
  assert.ok(b.some((i) => i.code === 'unresolved_placeholder' && i.field === 'instructions'));
  for (const t of ['TBD', 'call us at XXXX', 'Time: <time>', '____']) {
    const x = base();
    x.instructions = t;
    assert.ok(
      blockers(validateDraft(x, connected)).some((i) => i.code === 'unresolved_placeholder'),
      t,
    );
  }
});

test('disconnected required tool blocks; optional is a warning; unsafe config blocks', () => {
  const b = blockers(validateDraft(base(), { calendar: 'revoked', messaging: 'unconfigured' }));
  assert.ok(b.some((i) => i.code === 'required_tool_disconnected'));
  const d = base();
  d.tools.push({
    key: 'messaging.send_whatsapp_confirmation',
    required: false,
    confirmation: 'none',
  });
  const issues = validateDraft(d, connected);
  assert.ok(
    issues.some((i) => i.code === 'optional_tool_disconnected' && i.severity === 'warning'),
  );
  d.tools[1].confirmation = 'none';
  assert.ok(blockers(validateDraft(d, connected)).some((i) => i.code === 'unsafe_action_config'));
});

test('locale fallback, timezone, disclosure and recording notice', () => {
  const d = base();
  d.defaultLocale = 'hi-IN';
  d.settings.timezone = 'Not/AZone';
  d.settings.disclosure = '';
  const codes = blockers(validateDraft(d, connected)).map((i) => i.code);
  for (const c of ['missing_locale_fallback', 'invalid_timezone', 'missing_disclosure'])
    assert.ok(codes.includes(c), c);
  const r = base();
  r.settings.recording = 'with_notice';
  assert.ok(
    blockers(validateDraft(r, connected)).some((i) => i.code === 'recording_without_notice'),
  );
});

test('warnings are separate from blockers and never imply readiness', () => {
  const d = base();
  d.facts = [];
  d.instructions = 'Always confirm the slot. Never confirm the slot.';
  const issues = validateDraft(d, connected);
  assert.equal(blockers(issues).length, 0);
  assert.ok(issues.some((i) => i.code === 'no_approved_facts'));
  assert.ok(issues.some((i) => i.code === 'conflicting_instructions'));
});

test('language detection: Telugu script, romanized Telugu, code-switch, English', () => {
  assert.equal(detectLanguage('రేపు అపాయింట్‌మెంట్ కావాలి').detected, 'te');
  assert.ok(detectLanguage('రేపు అపాయింట్‌మెంట్ కావాలి').scriptTelugu);
  const cs = detectLanguage('naaku tomorrow appointment kavali');
  assert.equal(cs.detected, 'te');
  assert.ok(cs.codeSwitch);
  assert.equal(detectLanguage('I want to book tomorrow').detected, 'en');
  assert.ok(!detectLanguage('I want to book tomorrow').codeSwitch);
  assert.equal(requestedLanguage('please speak in English'), 'en');
  assert.equal(requestedLanguage('telugu lo matladandi'), 'te');
});

test('test model: intents and entities', () => {
  assert.equal(classify('please do not call me again'), 'opt_out');
  assert.equal(classify('Can I speak to a person'), 'human');
  assert.equal(classify('send whatsapp'), 'whatsapp');
  assert.equal(classify('avunu'), 'confirm');
  assert.equal(classify('అవును'), 'confirm');
  assert.equal(classify('vaddu'), 'deny');
  assert.equal(classify('book an appointment'), 'book');
  assert.equal(classify(''), 'silence');
  assert.equal(extractName('My name is Priya Sharma'), 'Priya Sharma');
  assert.equal(extractName('నా పేరు రవి'), 'రవి');
  assert.equal(bareName('Lakshmi'), 'Lakshmi');
  assert.equal(bareName('yes'), null);
  assert.equal(extractTime('at 10am'), '10:00');
  assert.equal(extractTime('3 pm'), '15:00');
  assert.equal(extractTime('ఉదయం 10 గంటలకు'), '10:00');
  assert.equal(extractTime('11:30 ki'), '11:30');
  const now = new Date('2026-01-07T05:30:00Z');
  assert.equal(extractDate('tomorrow', now, 'Asia/Kolkata'), '2026-01-08');
  assert.equal(extractDate('రేపు', now, 'Asia/Kolkata'), '2026-01-08');
  assert.equal(extractDate('monday', now, 'Asia/Kolkata'), '2026-01-12');
  assert.equal(extractDate('hello', now, 'Asia/Kolkata'), null);
});

test('fact matching needs real overlap', () => {
  const facts = [
    {
      id: 'f',
      topic: 'hours',
      question: 'What are your opening hours?',
      answer: '9 to 6',
      status: 'approved' as const,
    },
  ];
  assert.equal(matchFact(facts, 'when are your opening hours')?.fact.id, 'f');
  assert.equal(matchFact(facts, 'do you have parking for trucks'), null);
});

test('rbac ordering', () => {
  assert.ok(can('owner', 'members.manage'));
  assert.ok(!can('admin', 'members.manage'));
  assert.ok(can('admin', 'agent.publish'));
  assert.ok(!can('operator', 'agent.publish'));
  assert.ok(can('operator', 'rehearsal.run'));
  assert.ok(!can('viewer', 'rehearsal.run'));
  assert.ok(!can('viewer', 'contacts.view_full'));
});

test('diff reports changed paths only', () => {
  assert.deepEqual(diff({ a: 1, b: { c: [1, 2] } }, { a: 1, b: { c: [1, 3] }, d: 'x' }), [
    { path: 'b.c[1]', before: 2, after: 3 },
    { path: 'd', before: undefined, after: 'x' },
  ]);
});

test('availability intent needs a time/slot reference', () => {
  assert.equal(classify('Is parking available for cars?'), 'question');
  assert.equal(classify('is anything available tomorrow'), 'availability');
  assert.equal(classify('Yes, I filled the form. I want to book an appointment'), 'book');
});
