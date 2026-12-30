import type { BookingReceipt, CalendarScenario, Slot } from '../../adapters/calendar.ts';
import { json } from '../../db/db.ts';
import { newId } from '../../lib/ids.ts';
import type { AgentDraft, ToolKey } from '../agentSchema.ts';
import type { Ctx } from '../context.ts';
import { nowIso } from '../context.ts';
import { TOOL_CONNECTOR, type ConnectorStatus } from '../publishValidation.ts';

export type ToolStatus = 'succeeded' | 'failed' | 'unknown' | 'denied' | 'simulated';

export interface ToolResult {
  executionId: string;
  tool: ToolKey;
  status: ToolStatus;
  reason: string | null;
  receipt: unknown;
  simulated: boolean;
  reused: boolean;
}

/** Registry: capability, side effects, and argument schema per tool. */
export const TOOL_REGISTRY: Record<
  ToolKey,
  { label: string; sideEffect: boolean; description: string }
> = {
  'calendar.check_availability': {
    label: 'Check availability',
    sideEffect: false,
    description: 'Lists open slots for a date.',
  },
  'calendar.book_appointment': {
    label: 'Book appointment',
    sideEffect: true,
    description: 'Books an offered slot after the caller confirms.',
  },
  'messaging.send_whatsapp_confirmation': {
    label: 'Send WhatsApp confirmation',
    sideEffect: true,
    description: 'Sends a template message (requires connected, consented WhatsApp).',
  },
  'handoff.take_message': {
    label: 'Take a message',
    sideEffect: true,
    description: 'Creates a callback task for the team.',
  },
};

export interface ToolContext {
  orgId: string;
  contextType: 'call' | 'rehearsal';
  contextId: string;
  snapshot: AgentDraft;
  connectors: ConnectorStatus;
  simulated: boolean;
  scenario: CalendarScenario;
}

const TIMEOUT = Symbol('timeout');
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<typeof TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

function update(
  ctx: Ctx,
  id: string,
  status: string,
  reason: string | null,
  receipt?: unknown,
): void {
  ctx.db.run(
    'UPDATE tool_executions SET status = ?, status_reason = ?, receipt_json = COALESCE(?, receipt_json), updated_at = ? WHERE id = ?',
    status,
    reason,
    receipt === undefined ? null : JSON.stringify(receipt),
    nowIso(ctx),
    id,
  );
}

/**
 * Server-side policy gate + execution. The model may only PROPOSE an action; this function
 * validates binding, connector, arguments and confirmation, then executes with idempotency.
 * Only a verified receipt yields 'succeeded'/'simulated'; timeouts become 'unknown' after
 * reconciliation finds nothing. Simulated contexts can never reach a live adapter.
 */
export async function executeTool(
  ctx: Ctx,
  tc: ToolContext,
  tool: ToolKey,
  args: Record<string, unknown>,
  idempotencyKey: string,
): Promise<ToolResult> {
  const prior = ctx.db.get<{
    id: string;
    status: ToolStatus;
    status_reason: string | null;
    receipt_json: string | null;
    is_simulated: number;
  }>(
    'SELECT id, status, status_reason, receipt_json, is_simulated FROM tool_executions WHERE org_id = ? AND idempotency_key = ?',
    tc.orgId,
    idempotencyKey,
  );
  if (prior && !['requested', 'policy_checked', 'executing'].includes(prior.status)) {
    return {
      executionId: prior.id,
      tool,
      status: prior.status,
      reason: prior.status_reason,
      receipt: json(prior.receipt_json, null),
      simulated: !!prior.is_simulated,
      reused: true,
    };
  }
  const id = prior?.id ?? newId();
  if (!prior) {
    ctx.db.run(
      `INSERT INTO tool_executions (id, org_id, context_type, context_id, tool_key, idempotency_key, args_json, status, is_simulated, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'requested', ?, ?, ?)`,
      id,
      tc.orgId,
      tc.contextType,
      tc.contextId,
      tool,
      idempotencyKey,
      JSON.stringify(args),
      tc.simulated ? 1 : 0,
      nowIso(ctx),
      nowIso(ctx),
    );
  }
  const finish = (
    status: ToolStatus,
    reason: string | null,
    receipt: unknown = null,
  ): ToolResult => {
    update(ctx, id, status, reason, receipt);
    return {
      executionId: id,
      tool,
      status,
      reason,
      receipt,
      simulated: tc.simulated,
      reused: false,
    };
  };

  // ---- policy checks
  const binding = tc.snapshot.tools.find((t) => t.key === tool);
  if (!binding) return finish('denied', 'Action is not enabled for this agent');
  const conn = TOOL_CONNECTOR[tool];
  if (conn && tc.connectors[conn] !== 'verified')
    return finish('denied', `${conn} is not connected (${tc.connectors[conn]})`);
  if (tool === 'calendar.book_appointment') {
    const slot = args.slot as Slot | undefined;
    if (
      !slot ||
      !/^\d{4}-\d{2}-\d{2}$/.test(String(slot.date)) ||
      !/^\d{2}:\d{2}$/.test(String(slot.time))
    )
      return finish('denied', 'Invalid slot');
    if (typeof args.name !== 'string' || args.name.trim().length < 2)
      return finish('denied', 'Caller name missing');
    if (binding.confirmation === 'caller_confirm' && args.callerConfirmed !== true)
      return finish('denied', 'Caller has not confirmed');
    const offered = (args.offered as Slot[] | undefined) ?? [];
    if (!offered.some((o) => o.date === slot.date && o.time === slot.time))
      return finish('denied', 'Slot was not offered from live availability');
  }
  if (tool === 'calendar.check_availability' && !/^\d{4}-\d{2}-\d{2}$/.test(String(args.date)))
    return finish('denied', 'Invalid date');
  update(ctx, id, 'policy_checked', null);

  // ---- execution
  if (tc.simulated && conn === 'calendar' && !ctx.adapters.calendar.simulated)
    return finish('denied', 'Live tools are blocked in simulations');
  update(ctx, id, 'executing', null);
  const ms = ctx.adapters.toolTimeoutMs;
  try {
    switch (tool) {
      case 'calendar.check_availability': {
        const r = await withTimeout(
          ctx.adapters.calendar.availability(tc.orgId, String(args.date), tc.scenario),
          ms,
        );
        if (r === TIMEOUT) return finish('unknown', `No response within ${ms} ms`);
        return finish(tc.simulated ? 'simulated' : 'succeeded', null, { slots: r });
      }
      case 'calendar.book_appointment': {
        const req = {
          slot: args.slot as Slot,
          name: String(args.name),
          service: String(args.service ?? 'Appointment'),
        };
        const r = await withTimeout(
          ctx.adapters.calendar.book(tc.orgId, idempotencyKey, req, tc.scenario),
          ms,
        );
        if (r === TIMEOUT) {
          // Uncertain outcome: reconcile with the provider before anyone retries.
          const found: BookingReceipt | null = await ctx.adapters.calendar.lookup(
            tc.orgId,
            idempotencyKey,
          );
          if (found)
            return finish(
              tc.simulated ? 'simulated' : 'succeeded',
              'Confirmed by reconciliation after timeout',
              found,
            );
          return finish(
            'unknown',
            `No response within ${ms} ms; reconciliation found no booking. Not retried automatically.`,
          );
        }
        return finish(tc.simulated ? 'simulated' : 'succeeded', null, r);
      }
      case 'messaging.send_whatsapp_confirmation': {
        if (!ctx.adapters.messaging.configured)
          return finish('denied', 'WhatsApp is not connected');
        return finish('denied', 'WhatsApp sending is not implemented in P0');
      }
      case 'handoff.take_message':
        return finish(tc.simulated ? 'simulated' : 'succeeded', null, {
          noted: true,
          reason: String(args.reason ?? 'callback'),
        });
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'error';
    return finish(
      'failed',
      msg === 'slot_unavailable' ? 'Slot is no longer available' : `Provider error: ${msg}`,
    );
  }
  return finish('failed', 'Unhandled tool');
}
