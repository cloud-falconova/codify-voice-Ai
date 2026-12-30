import type { Actor, Ctx } from './context.ts';
import { require } from './rbac.ts';

export interface MetricFilters {
  from?: string;
  to?: string;
  agent?: string;
  direction?: string;
  mode?: 'simulated' | 'live';
}

export interface Ratio {
  numerator: number;
  denominator: number;
  /** null when the denominator is zero — render as "—", never 0%. */
  value: number | null;
}

const ratio = (n: number, d: number): Ratio => ({
  numerator: n,
  denominator: d,
  value: d === 0 ? null : n / d,
});

export interface Metrics {
  mode: 'simulated' | 'live';
  attempted: number;
  connected: number;
  connectRate: Ratio;
  qualifiedConversion: Ratio;
  outcomeCoverage: Ratio;
  technicalSuccess: Ratio;
  costPaise: number;
  latency: { p50: number | null; p95: number | null; samples: number };
  actions: Record<string, number>;
  byDay: Array<{ day: string; attempted: number; connected: number }>;
  rehearsals: { sessions: number; turns: number; testUsagePaise: number };
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

/**
 * Definitions (shown in the UI):
 *  attempted = distinct call sessions (inbound received or outbound dial attempts)
 *  connected = sessions with provider-confirmed answer
 *  qualified conversion = sessions with disposition 'booked' / connected sessions with an outcome
 *  technical success = sessions finalized without error / attempted
 *  cost = finalized ledger debits for these sessions (not estimates)
 */
export function computeMetrics(ctx: Ctx, actor: Actor, f: MetricFilters = {}): Metrics {
  require(actor, 'calls.read');
  const mode = f.mode ?? 'simulated';
  const where = ['s.org_id = ?', 's.mode = ?'];
  const args: string[] = [actor.orgId, mode];
  if (f.agent) {
    where.push('s.agent_id = ?');
    args.push(f.agent);
  }
  if (f.direction === 'inbound' || f.direction === 'outbound') {
    where.push('s.direction = ?');
    args.push(f.direction);
  }
  if (f.from && /^\d{4}-\d{2}-\d{2}$/.test(f.from)) {
    where.push('s.started_at >= ?');
    args.push(`${f.from}T00:00:00.000Z`);
  }
  if (f.to && /^\d{4}-\d{2}-\d{2}$/.test(f.to)) {
    where.push('s.started_at <= ?');
    args.push(`${f.to}T23:59:59.999Z`);
  }
  const W = where.join(' AND ');
  const agg = ctx.db.get<{
    attempted: number;
    connected: number;
    ok: number;
    withOutcome: number;
    booked: number;
  }>(
    `SELECT COUNT(*) attempted, COALESCE(SUM(s.connected),0) connected,
       COALESCE(SUM(CASE WHEN s.status = 'finalized' AND s.has_error = 0 THEN 1 ELSE 0 END),0) ok,
       COALESCE(SUM(CASE WHEN s.connected = 1 AND o.id IS NOT NULL THEN 1 ELSE 0 END),0) withOutcome,
       COALESCE(SUM(CASE WHEN s.connected = 1 AND o.disposition = 'booked' THEN 1 ELSE 0 END),0) booked
     FROM call_sessions s LEFT JOIN outcomes o ON o.session_id = s.id WHERE ${W}`,
    ...args,
  )!;
  const cost =
    ctx.db.get<{ c: number | null }>(
      `SELECT SUM(-l.amount_paise) c FROM ledger_entries l JOIN call_sessions s ON s.id = l.context_id WHERE l.kind = 'charge' AND ${W}`,
      ...args,
    )!.c ?? 0;
  const lat = ctx.db
    .all<{ latency_ms: number }>(
      `SELECT t.latency_ms FROM call_turns t JOIN call_sessions s ON s.id = t.session_id WHERE t.speaker = 'agent' AND t.latency_ms IS NOT NULL AND ${W} ORDER BY t.latency_ms`,
      ...args,
    )
    .map((r) => r.latency_ms);
  const actions: Record<string, number> = {};
  for (const r of ctx.db.all<{ status: string; n: number }>(
    `SELECT t.status, COUNT(*) n FROM tool_executions t JOIN call_sessions s ON s.id = t.context_id WHERE t.context_type = 'call' AND ${W} GROUP BY t.status`,
    ...args,
  ))
    actions[r.status] = r.n;
  const byDay = ctx.db.all<{ day: string; attempted: number; connected: number }>(
    `SELECT substr(s.started_at, 1, 10) day, COUNT(*) attempted, SUM(s.connected) connected FROM call_sessions s WHERE ${W} GROUP BY day ORDER BY day DESC LIMIT 14`,
    ...args,
  );
  const reh = ctx.db.get<{ sessions: number; usage: number | null }>(
    'SELECT COUNT(*) sessions, SUM(usage_paise) usage FROM test_sessions WHERE org_id = ?',
    actor.orgId,
  )!;
  const turns = ctx.db.get<{ n: number }>(
    "SELECT COUNT(*) n FROM test_turns WHERE org_id = ? AND speaker = 'caller'",
    actor.orgId,
  )!.n;
  return {
    mode,
    attempted: agg.attempted,
    connected: agg.connected,
    connectRate: ratio(agg.connected, agg.attempted),
    qualifiedConversion: ratio(agg.booked, agg.withOutcome),
    outcomeCoverage: ratio(agg.withOutcome, agg.connected),
    technicalSuccess: ratio(agg.ok, agg.attempted),
    costPaise: cost,
    latency: { p50: percentile(lat, 50), p95: percentile(lat, 95), samples: lat.length },
    actions,
    byDay,
    rehearsals: { sessions: reh.sessions, turns, testUsagePaise: reh.usage ?? 0 },
  };
}

export const formatRatio = (r: Ratio): string =>
  r.value === null ? '—' : `${(r.value * 100).toFixed(r.value === 1 || r.value === 0 ? 0 : 1)}%`;
