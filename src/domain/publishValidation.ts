import { isValidTimeZone } from '../lib/time.ts';
import { SUPPORTED_LOCALES, type AgentDraft, type ToolKey } from './agentSchema.ts';

export interface Issue {
  severity: 'blocker' | 'warning';
  code: string;
  /** Exact source field path, e.g. "locales[0].greeting". */
  field: string;
  message: string;
  fix: string;
}

export interface ConnectorStatus {
  calendar: 'verified' | 'unconfigured' | 'invalid' | 'revoked' | 'validating';
  messaging: 'verified' | 'unconfigured' | 'invalid' | 'revoked' | 'validating';
}

export const TOOL_CONNECTOR: Record<ToolKey, keyof ConnectorStatus | null> = {
  'calendar.check_availability': 'calendar',
  'calendar.book_appointment': 'calendar',
  'messaging.send_whatsapp_confirmation': 'messaging',
  'handoff.take_message': null,
};

const VAR_REF = /\{\{\s*([^}]*?)\s*\}\}/g;
/** Unfilled template placeholders such as [address], <time>, TBD, XXX, ____ */
const RAW_PLACEHOLDER =
  /(\[(?:[^\]]{0,30}(?:address|time|date|name|phone|price|hours|location|city|insert|todo|tbd)[^\]]{0,30})\]|<(?:[^>]{0,30}(?:address|time|date|name|phone|price|hours|location)[^>]{0,30})>|\bTBD\b|\bTODO\b|\bXXX+\b|_{4,})/i;

function textFields(d: AgentDraft): Array<{ field: string; text: string }> {
  const out: Array<{ field: string; text: string }> = [
    { field: 'instructions', text: d.instructions },
    { field: 'identity.persona', text: d.identity.persona },
    { field: 'settings.disclosure', text: d.settings.disclosure },
  ];
  d.locales.forEach((l, i) => out.push({ field: `locales[${i}].greeting`, text: l.greeting }));
  d.facts.forEach((f, i) => {
    if (f.status === 'approved') out.push({ field: `facts[${i}].answer`, text: f.answer });
  });
  d.rules.forEach((r, i) => {
    if (r.status === 'approved') out.push({ field: `rules[${i}].text`, text: r.text });
  });
  return out;
}

/**
 * Validate a draft for publishing. Blockers prevent publish; warnings never imply readiness.
 * Pure function: connector state is passed in so the same rules run in UI, API and tests.
 */
export function validateDraft(d: AgentDraft, connectors: ConnectorStatus): Issue[] {
  const issues: Issue[] = [];
  const block = (code: string, field: string, message: string, fix: string) =>
    issues.push({ severity: 'blocker', code, field, message, fix });
  const warn = (code: string, field: string, message: string, fix: string) =>
    issues.push({ severity: 'warning', code, field, message, fix });

  if (!d.identity.businessName.trim())
    block(
      'missing_business_name',
      'identity.businessName',
      'Business name is empty.',
      'Enter the business name callers will hear.',
    );
  if (!d.modes.inbound && !d.modes.instant)
    block(
      'no_job_mode',
      'modes',
      'No job mode is enabled.',
      'Enable inbound reception or instant lead calls.',
    );
  if (d.locales.length === 0)
    block(
      'no_locales',
      'locales',
      'No languages selected.',
      'Add at least one supported language.',
    );
  if (!d.locales.some((l) => l.code === d.defaultLocale))
    block(
      'missing_locale_fallback',
      'defaultLocale',
      `Fallback language ${d.defaultLocale} is not in the language list.`,
      'Pick a fallback language that is enabled.',
    );
  d.locales.forEach((l, i) => {
    if (!l.greeting.trim())
      block(
        'missing_greeting',
        `locales[${i}].greeting`,
        `Greeting for ${l.code} is empty.`,
        'Write an original greeting for this language.',
      );
    if (!(SUPPORTED_LOCALES as readonly string[]).includes(l.code))
      warn(
        'locale_not_evaluated',
        `locales[${i}].code`,
        `${l.code} has not been evaluated; replies fall back to ${d.defaultLocale}.`,
        'Remove it or run and review evaluations before relying on it.',
      );
  });
  const seenLocales = new Set<string>();
  d.locales.forEach((l, i) => {
    if (seenLocales.has(l.code))
      block(
        'duplicate_locale',
        `locales[${i}].code`,
        `${l.code} is listed twice.`,
        'Remove the duplicate language.',
      );
    seenLocales.add(l.code);
  });
  if (!d.instructions.trim())
    block(
      'missing_instructions',
      'instructions',
      'Conversation instructions are empty.',
      'Describe what the agent should do.',
    );
  if (!d.settings.disclosure.trim())
    block(
      'missing_disclosure',
      'settings.disclosure',
      'Automation disclosure is empty.',
      'Tell callers they are speaking with an automated assistant.',
    );
  if (!isValidTimeZone(d.settings.timezone))
    block(
      'invalid_timezone',
      'settings.timezone',
      `"${d.settings.timezone}" is not a valid IANA time zone.`,
      'Use a name such as Asia/Kolkata.',
    );

  // Variables and template references
  const defined = new Map(d.variables.map((v) => [v.name, v]));
  const seenVars = new Set<string>();
  d.variables.forEach((v, i) => {
    if (seenVars.has(v.name))
      block(
        'duplicate_variable',
        `variables[${i}].name`,
        `Variable "${v.name}" is defined twice.`,
        'Rename or remove one.',
      );
    seenVars.add(v.name);
    if (v.required && v.source === 'business' && !v.defaultValue.trim())
      block(
        'unresolved_required_variable',
        `variables[${i}].defaultValue`,
        `Required business variable "${v.name}" has no value.`,
        'Enter its value or make it optional.',
      );
  });
  for (const { field, text } of textFields(d)) {
    for (const m of text.matchAll(VAR_REF)) {
      const name = m[1];
      if (!defined.has(name))
        block(
          'undefined_variable',
          field,
          `"{{${name}}}" is used but not defined.`,
          `Add a variable named "${name}" or remove the reference.`,
        );
    }
    const raw = RAW_PLACEHOLDER.exec(text);
    if (raw)
      block(
        'unresolved_placeholder',
        field,
        `Unfilled placeholder "${raw[0]}".`,
        'Replace it with the real value or a defined {{variable}}.',
      );
  }

  // Tools and connectors
  const bound = new Set<string>();
  d.tools.forEach((t, i) => {
    if (bound.has(t.key))
      block(
        'duplicate_tool',
        `tools[${i}].key`,
        `${t.key} is bound twice.`,
        'Remove the duplicate.',
      );
    bound.add(t.key);
    const conn = TOOL_CONNECTOR[t.key];
    const status = conn ? connectors[conn] : 'verified';
    if (status !== 'verified') {
      if (t.required)
        block(
          'required_tool_disconnected',
          `tools[${i}]`,
          `Required action ${t.key} needs a verified ${conn} connection (currently ${status}).`,
          `Connect and verify ${conn} in Settings → Connections, or mark the action optional.`,
        );
      else
        warn(
          'optional_tool_disconnected',
          `tools[${i}]`,
          `${t.key} is unavailable (${conn}: ${status}); the agent will say it cannot do this.`,
          `Connect ${conn} or remove the action.`,
        );
    }
    if (t.key === 'calendar.book_appointment' && t.confirmation !== 'caller_confirm')
      block(
        'unsafe_action_config',
        `tools[${i}].confirmation`,
        'Booking without caller confirmation is not allowed.',
        'Set confirmation to "caller confirms".',
      );
  });
  if (bound.has('calendar.book_appointment') && !bound.has('calendar.check_availability'))
    block(
      'booking_without_availability',
      'tools',
      'Booking is enabled but availability checking is not.',
      'Add calendar.check_availability so only open slots are offered.',
    );

  // Outcomes
  const seenOut = new Set<string>();
  d.outcomes.forEach((o, i) => {
    if (seenOut.has(o.key))
      block(
        'duplicate_outcome',
        `outcomes[${i}].key`,
        `Outcome "${o.key}" is defined twice.`,
        'Rename or remove one.',
      );
    seenOut.add(o.key);
    if (o.type === 'enum' && o.options.length === 0)
      block(
        'enum_without_options',
        `outcomes[${i}].options`,
        `Outcome "${o.key}" is a choice field with no options.`,
        'Add options.',
      );
    if (!o.description.trim())
      warn(
        'outcome_without_description',
        `outcomes[${i}].description`,
        `Outcome "${o.key}" has no description.`,
        'Describe when it should be filled so reviewers can check it.',
      );
  });
  if (d.outcomes.length === 0)
    warn(
      'no_outcomes',
      'outcomes',
      'No outcome fields defined; results will only show transcripts.',
      'Add at least one outcome field.',
    );

  // Escalation
  if (d.escalation.mode === 'human_transfer' && !d.escalation.target.trim())
    block(
      'missing_escalation_target',
      'escalation.target',
      'Human transfer has no target.',
      'Enter who receives transfers, or use "take a message".',
    );
  if (d.escalation.mode === 'human_transfer')
    warn(
      'transfer_simulated',
      'escalation.mode',
      'Live human transfer needs telephony (P1); simulations will take a message instead.',
      'Use "take a message" until telephony is connected.',
    );

  // Knowledge
  const approved = d.facts.filter((f) => f.status === 'approved');
  approved.forEach((f) => {
    const i = d.facts.indexOf(f);
    if (!f.question.trim() || !f.answer.trim())
      block(
        'incomplete_fact',
        `facts[${i}]`,
        'An approved fact is missing its question or answer.',
        'Complete it or move it back to draft.',
      );
  });
  if (approved.length === 0)
    warn(
      'no_approved_facts',
      'facts',
      'No approved business facts; the agent will say it does not know most answers.',
      'Add and approve facts such as hours, location and services.',
    );
  const drafts = d.facts.filter((f) => f.status === 'draft').length;
  if (drafts > 0)
    warn(
      'unapproved_facts',
      'facts',
      `${drafts} fact(s) are still drafts and will not be deployed.`,
      'Review and approve them, or delete them.',
    );

  // Conflicting instructions (simple, explainable heuristic)
  const all = [d.instructions, ...d.rules.filter((r) => r.status === 'approved').map((r) => r.text)]
    .join('\n')
    .toLowerCase();
  for (const m of all.matchAll(/\balways\s+([a-z]+(?:\s+[a-z]+)?)/g)) {
    if (all.includes(`never ${m[1]}`))
      warn(
        'conflicting_instructions',
        'instructions',
        `Instructions say both "always ${m[1]}" and "never ${m[1]}".`,
        'Remove one of the conflicting statements.',
      );
  }
  if (d.settings.recording === 'with_notice' && !/record/i.test(d.settings.disclosure))
    block(
      'recording_without_notice',
      'settings.disclosure',
      'Recording is enabled but the disclosure does not mention recording.',
      'Mention recording in the disclosure or turn recording off.',
    );
  return issues;
}

export const blockers = (issues: Issue[]) => issues.filter((i) => i.severity === 'blocker');
