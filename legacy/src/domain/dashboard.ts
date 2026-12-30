import { listAgents, readiness, type Readiness } from './agents.ts';
import { balance, type Balance } from './billing.ts';
import type { Actor, Ctx } from './context.ts';
import { inboundStatus } from './inbound.ts';
import { computeMetrics, type Metrics } from './metrics.ts';
import { getOrg } from './orgs.ts';

export interface Alert {
  level: 'warning' | 'danger' | 'info';
  text: string;
  href: string;
}

export interface Dashboard {
  agents: Array<{ id: string; name: string; lifecycle: string; readiness: Readiness }>;
  balance: Balance;
  metrics: Metrics;
  alerts: Alert[];
  recent: Array<{ at: string; label: string; href: string }>;
  checklist: Array<{ label: string; done: boolean; href: string }>;
}

export function dashboard(ctx: Ctx, actor: Actor): Dashboard {
  const agents = listAgents(ctx, actor).map((a) => ({
    id: a.id,
    name: a.name,
    lifecycle: a.lifecycle,
    readiness: readiness(ctx, actor, a.id),
  }));
  const bal = balance(ctx, actor.orgId);
  const org = getOrg(ctx, actor.orgId);
  const alerts: Alert[] = [];
  for (const a of agents) {
    if (a.readiness.blockers.length)
      alerts.push({
        level: 'warning',
        text: `${a.name}: ${a.readiness.blockers.length} publish blocker(s)`,
        href: `/app/agents/${a.id}/build`,
      });
  }
  const st = inboundStatus(ctx, actor.orgId);
  for (const r of st.routes)
    if (r.reasons.length)
      alerts.push({
        level: 'warning',
        text: `${r.e164} is not answering: ${r.reasons[0]}`,
        href: '/app/calling/inbound',
      });
  if (bal.spentTodayPaise >= org.spend_alert_paise)
    alerts.push({
      level: 'danger',
      text: 'Spend alert threshold reached today.',
      href: '/app/billing',
    });
  const failedJobs = ctx.db.get<{ n: number }>(
    "SELECT COUNT(*) n FROM call_jobs WHERE org_id = ? AND status IN ('blocked','failed')",
    actor.orgId,
  )!.n;
  if (failedJobs)
    alerts.push({
      level: 'warning',
      text: `${failedJobs} instant call job(s) blocked or failed`,
      href: '/app/calling/instant?tab=queue',
    });
  const deadJobs = ctx.db.get<{ n: number }>(
    "SELECT COUNT(*) n FROM jobs WHERE org_id = ? AND status = 'dead'",
    actor.orgId,
  )!.n;
  if (deadJobs)
    alerts.push({
      level: 'danger',
      text: `${deadJobs} background job(s) need repair`,
      href: '/app/support',
    });
  const recent = ctx.db
    .all<{ action: string; target_type: string; target_id: string | null; created_at: string }>(
      'SELECT action, target_type, target_id, created_at FROM audit_events WHERE org_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 8',
      actor.orgId,
    )
    .map((e) => ({
      at: e.created_at,
      label: e.action.replace(/[._]/g, ' '),
      href:
        e.target_type === 'agent' && e.target_id
          ? `/app/agents/${e.target_id}/build`
          : e.target_type === 'call_session' && e.target_id
            ? `/app/results/conversations?open=${e.target_id}`
            : '/app/settings?tab=audit',
    }));
  const hasAgent = agents.length > 0;
  const published = agents.some(
    (a) => a.readiness.state === 'ready' || a.readiness.state === 'needs_attention',
  );
  const rehearsed =
    ctx.db.get<{ n: number }>('SELECT COUNT(*) n FROM test_sessions WHERE org_id = ?', actor.orgId)!
      .n > 0;
  const routed = st.routes.length > 0;
  const called =
    ctx.db.get<{ n: number }>('SELECT COUNT(*) n FROM call_sessions WHERE org_id = ?', actor.orgId)!
      .n > 0;
  return {
    agents,
    balance: bal,
    metrics: computeMetrics(ctx, actor),
    alerts,
    recent,
    checklist: [
      { label: 'Create an agent', done: hasAgent, href: '/app/agents/new' },
      {
        label: 'Rehearse it',
        done: rehearsed,
        href: hasAgent ? `/app/agents/${agents[0].id}/rehearse` : '/app/agents/new',
      },
      {
        label: 'Publish a version',
        done: published,
        href: hasAgent ? `/app/agents/${agents[0].id}/build#publish` : '/app/agents/new',
      },
      { label: 'Route a simulated number', done: routed, href: '/app/calling/inbound' },
      { label: 'Run a simulated call', done: called, href: '/app/calling/inbound' },
    ],
  };
}

export function search(
  ctx: Ctx,
  actor: Actor,
  q: string,
): Array<{ kind: string; label: string; href: string }> {
  const term = q.trim().slice(0, 60);
  if (!term) return [];
  const like = `%${term.replace(/[%_]/g, '')}%`;
  const pages: Array<[string, string]> = [
    ['Dashboard', '/app'],
    ['Agents', '/app/agents'],
    ['New agent', '/app/agents/new'],
    ['Inbound calling', '/app/calling/inbound'],
    ['Instant calling', '/app/calling/instant'],
    ['Conversations', '/app/results/conversations'],
    ['Leads', '/app/results/leads'],
    ['Performance', '/app/results/performance'],
    ['Billing', '/app/billing'],
    ['Settings', '/app/settings'],
    ['Support', '/app/support'],
    ['Campaigns', '/app/campaigns'],
    ['Contacts', '/app/contacts'],
    ['Developers', '/app/developers'],
  ];
  const out = pages
    .filter(([l]) => l.toLowerCase().includes(term.toLowerCase()))
    .map(([label, href]) => ({ kind: 'Page', label, href }));
  for (const a of ctx.db.all<{ id: string; name: string }>(
    "SELECT id, name FROM agents WHERE org_id = ? AND name LIKE ? AND lifecycle != 'archived' LIMIT 10",
    actor.orgId,
    like,
  ))
    out.push({ kind: 'Agent', label: a.name, href: `/app/agents/${a.id}/build` });
  for (const l of ctx.db.all<{ id: string; name: string }>(
    'SELECT l.id, c.name FROM leads l JOIN contacts c ON c.id = l.contact_id WHERE l.org_id = ? AND c.name LIKE ? LIMIT 10',
    actor.orgId,
    like,
  ))
    out.push({ kind: 'Lead', label: l.name, href: `/app/results/leads?open=${l.id}` });
  if (/^[0-9a-f-]{8,36}$/i.test(term))
    for (const s of ctx.db.all<{ id: string }>(
      'SELECT id FROM call_sessions WHERE org_id = ? AND id LIKE ? LIMIT 5',
      actor.orgId,
      `${term}%`,
    ))
      out.push({
        kind: 'Conversation',
        label: s.id,
        href: `/app/results/conversations?open=${s.id}`,
      });
  return out;
}
