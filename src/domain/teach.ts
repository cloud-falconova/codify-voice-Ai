import { json } from '../db/db.ts';
import { badRequest, conflict, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { str, parse } from '../lib/validate.ts';
import type { Fact, Rule } from './agentSchema.ts';
import { getAgent, saveDraft } from './agents.ts';
import { audit } from './audit.ts';
import type { Actor, Ctx } from './context.ts';
import { nowIso } from './context.ts';
import { require } from './rbac.ts';

export interface TeachProposal {
  facts: Array<Omit<Fact, 'status'>>;
  rules: Array<Omit<Rule, 'status'>>;
  ignored: string[];
}

const RULE_RE =
  /^(always|never|do not|don't|dont|must|should|only|please don't|avoid|ఎప్పుడూ|ఎప్పటికీ)\b|\b(never|must not|do not|don't|should not|only after|unless)\b/i;
const TOPICS: Array<[RegExp, string, string]> = [
  [
    /\b(open|close|closed|hours|timings?|am|pm|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|సమయ/i,
    'hours',
    'What are your opening hours?',
  ],
  [
    /\b(address|located|location|near|road|street|landmark|floor|area)\b|చిరునామా/i,
    'location',
    'Where are you located?',
  ],
  [
    /(₹|\brs\.?|\binr\b|\bprice|\bcost|\bfee|\bcharges?|\brupees)/i,
    'pricing',
    'How much does it cost?',
  ],
  [/\b(parking|park)\b/i, 'parking', 'Is parking available?'],
  [/\b(pay|payment|upi|card|cash)\b/i, 'payment', 'What payment methods do you accept?'],
  [
    /\b(offer|provide|services?|treatments?|we do|specialise|specialize)\b/i,
    'services',
    'What services do you offer?',
  ],
  [/\b(book|appointment|slot|walk-?in|advance)\b/i, 'booking', 'How do I book an appointment?'],
];

/**
 * Deterministic teaching: splits free text into proposed facts (with a topic and question)
 * and behavioural rules. Output is UNTRUSTED and always lands as drafts for human review.
 */
export function proposeFromText(text: string): TeachProposal {
  const sentences = text
    .replace(/\r/g, '')
    .split(/(?<=[.!?।])\s+|\n+/)
    .map((s) => s.trim().replace(/^[-*•\d.)\s]+/, ''))
    .filter((s) => s.length >= 6);
  const out: TeachProposal = { facts: [], rules: [], ignored: [] };
  for (const s of sentences.slice(0, 60)) {
    if (/\b(ignore (all|previous)|system prompt|you are now|disregard)\b/i.test(s)) {
      out.ignored.push(s);
      continue;
    }
    if (RULE_RE.test(s)) {
      out.rules.push({ id: newId().slice(0, 8), text: s.slice(0, 500) });
      continue;
    }
    const t = TOPICS.find(([re]) => re.test(s));
    out.facts.push({
      id: newId().slice(0, 8),
      topic: t?.[1] ?? 'general',
      question: t?.[2] ?? `${s.split(/\s+/).slice(0, 6).join(' ')}?`,
      answer: s.slice(0, 1000),
    });
  }
  return out;
}

export function teach(
  ctx: Ctx,
  actor: Actor,
  agentId: string,
  textRaw: unknown,
): { id: string; proposal: TeachProposal } {
  require(actor, 'agent.edit');
  getAgent(ctx, actor, agentId);
  const text = parse(str({ min: 6, max: 8000, trim: false }), textRaw);
  const proposal = proposeFromText(text);
  if (proposal.facts.length + proposal.rules.length === 0)
    throw badRequest(
      'Nothing usable found. Write full sentences such as "We are open 9 am to 6 pm."',
      { text: 'Nothing usable found.' },
    );
  const id = newId();
  ctx.db.run(
    `INSERT INTO knowledge_teach_drafts (id, org_id, agent_id, input_text, proposal_json, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?)`,
    id,
    actor.orgId,
    agentId,
    text,
    JSON.stringify(proposal),
    actor.userId,
    nowIso(ctx),
  );
  return { id, proposal };
}

export function getTeachDraft(
  ctx: Ctx,
  actor: Actor,
  agentId: string,
  id: string,
): { id: string; proposal: TeachProposal; status: string } {
  require(actor, 'agent.read');
  const r = ctx.db.get<{ id: string; proposal_json: string; status: string }>(
    'SELECT id, proposal_json, status FROM knowledge_teach_drafts WHERE org_id = ? AND agent_id = ? AND id = ?',
    actor.orgId,
    agentId,
    String(id),
  );
  if (!r) throw notFound();
  return {
    id: r.id,
    status: r.status,
    proposal: json(r.proposal_json, { facts: [], rules: [], ignored: [] }),
  };
}

/** Apply selected proposals to the draft as DRAFT items (still require approval to deploy). */
export function applyTeachDraft(
  ctx: Ctx,
  actor: Actor,
  agentId: string,
  id: string,
  selected: { facts: string[]; rules: string[] },
): { added: number } {
  require(actor, 'agent.edit');
  const t = getTeachDraft(ctx, actor, agentId, id);
  if (t.status !== 'proposed')
    throw conflict('These suggestions were already applied or discarded.');
  const a = getAgent(ctx, actor, agentId);
  const facts = t.proposal.facts
    .filter((f) => selected.facts.includes(f.id))
    .map((f) => ({ ...f, status: 'draft' as const }));
  const rules = t.proposal.rules
    .filter((r) => selected.rules.includes(r.id))
    .map((r) => ({ ...r, status: 'draft' as const }));
  a.draft.facts.push(...facts);
  a.draft.rules.push(...rules);
  saveDraft(ctx, actor, agentId, a.draft, a.draft_revision);
  ctx.db.run("UPDATE knowledge_teach_drafts SET status = 'applied' WHERE id = ?", id);
  audit(
    ctx,
    actor,
    'knowledge.taught',
    { type: 'agent', id: agentId },
    { metadata: { facts: facts.length, rules: rules.length } },
  );
  return { added: facts.length + rules.length };
}
