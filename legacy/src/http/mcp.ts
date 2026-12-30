/**
 * Model Context Protocol endpoint (JSON-RPC 2.0 over HTTP POST, non-streaming responses).
 * Tools call the same domain services as the dashboard and REST API, so tenant, RBAC,
 * consent, idempotency, billing and audit rules are identical. Writes use preview/confirm.
 */
import * as agents from '../domain/agents.ts';
import type { Scope } from '../domain/apikeys.ts';
import { balance } from '../domain/billing.ts';
import * as campaigns from '../domain/campaigns.ts';
import type { Actor, Ctx } from '../domain/context.ts';
import * as conv from '../domain/conversations.ts';
import * as instant from '../domain/instant.ts';
import * as leads from '../domain/leads.ts';
import { computeMetrics } from '../domain/metrics.ts';
import { AppError } from '../lib/errors.ts';
import { jsonRes, type Req, type Res } from './router.ts';

export const MCP_PROTOCOL_VERSION = '2025-06-18';

interface Tool {
  name: string;
  description: string;
  scope: Scope;
  kind: 'read' | 'operate' | 'build';
  inputSchema: Record<string, unknown>;
  run: (ctx: Ctx, actor: Actor, args: Record<string, unknown>) => Promise<unknown> | unknown;
}

const S = (props: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties: props,
  required,
  additionalProperties: false,
});
const id = { type: 'string', description: 'UUID' };
const str = (a: Record<string, unknown>, k: string) =>
  typeof a[k] === 'string' ? (a[k] as string) : '';

export const TOOLS: Tool[] = [
  {
    name: 'list_agents',
    kind: 'read',
    scope: 'read',
    description: 'List agents with lifecycle and live version.',
    inputSchema: S({ status: { type: 'string' } }),
    run: (c, a, x) =>
      agents
        .listAgents(c, a, { status: str(x, 'status') || undefined })
        .map(({ draft_json: _d, ...r }) => r),
  },
  {
    name: 'get_agent_readiness',
    kind: 'read',
    scope: 'read',
    description: 'Readiness state, blockers, warnings and checklist for one agent.',
    inputSchema: S({ agent_id: id }, ['agent_id']),
    run: (c, a, x) => agents.readiness(c, a, str(x, 'agent_id')),
  },
  {
    name: 'list_conversations',
    kind: 'read',
    scope: 'read',
    description:
      'List calls (masked numbers for low roles). Filters: direction, outcome, from, to (YYYY-MM-DD).',
    inputSchema: S({
      direction: { type: 'string' },
      outcome: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      cursor: { type: 'string' },
    }),
    run: (c, a, x) => conv.listConversations(c, a, x as Record<string, string>),
  },
  {
    name: 'get_conversation',
    kind: 'read',
    scope: 'read',
    description: 'One call with transcript, actions, outcome, usage and timeline.',
    inputSchema: S({ call_id: id }, ['call_id']),
    run: (c, a, x) => conv.getConversation(c, a, str(x, 'call_id')),
  },
  {
    name: 'list_leads',
    kind: 'read',
    scope: 'read',
    description: 'List leads with status and consent.',
    inputSchema: S({ status: { type: 'string' } }),
    run: (c, a, x) => leads.listLeads(c, a, { status: str(x, 'status') || undefined }),
  },
  {
    name: 'get_metrics',
    kind: 'read',
    scope: 'read',
    description:
      'Performance metrics with explicit numerators/denominators (null value = no data).',
    inputSchema: S({ from: { type: 'string' }, to: { type: 'string' } }),
    run: (c, a, x) =>
      computeMetrics(c, a, { from: str(x, 'from') || undefined, to: str(x, 'to') || undefined }),
  },
  {
    name: 'get_balance',
    kind: 'read',
    scope: 'read',
    description: 'Ledger balance, reservations and spend today, in integer paise.',
    inputSchema: S({}),
    run: (c, a) => balance(c, a.orgId),
  },
  {
    name: 'list_campaigns',
    kind: 'read',
    scope: 'read',
    description: 'Campaigns with status and job progress.',
    inputSchema: S({}),
    run: (c, a) => campaigns.listCampaigns(c, a).map(({ config_json: _c, ...r }) => r),
  },
  {
    name: 'list_call_jobs',
    kind: 'read',
    scope: 'read',
    description: 'Instant/campaign call queue.',
    inputSchema: S({ status: { type: 'string' } }),
    run: (c, a, x) => instant.listCallJobs(c, a, str(x, 'status') || undefined),
  },
  {
    name: 'validate_agent',
    kind: 'build',
    scope: 'agents:write',
    description: 'Validate the draft; returns blockers and warnings with field paths.',
    inputSchema: S({ agent_id: id }, ['agent_id']),
    run: (c, a, x) => agents.validateAgent(c, a, str(x, 'agent_id')),
  },
  {
    name: 'publish_agent',
    kind: 'build',
    scope: 'agents:write',
    description:
      'Publish the draft. Call with confirm=false (default) to get a preview and preview_token; call again with confirm=true and the token to apply. Nothing changes without confirm.',
    inputSchema: S(
      {
        agent_id: id,
        confirm: { type: 'boolean' },
        preview_token: { type: 'string' },
        note: { type: 'string' },
      },
      ['agent_id'],
    ),
    run: (c, a, x) =>
      x.confirm === true
        ? {
            published: agents.publish(c, a, str(x, 'agent_id'), {
              confirm: true,
              previewToken: x.preview_token,
              note: x.note,
            }).version_number,
          }
        : { preview: agents.publishPreview(c, a, str(x, 'agent_id')) },
  },
  {
    name: 'rollback_agent',
    kind: 'build',
    scope: 'agents:write',
    description:
      'Move the deployment pointer to an older version (preview first, then confirm=true with preview_token).',
    inputSchema: S(
      {
        agent_id: id,
        version_id: id,
        confirm: { type: 'boolean' },
        preview_token: { type: 'string' },
        reason: { type: 'string' },
      },
      ['agent_id', 'version_id'],
    ),
    run: (c, a, x) => {
      if (x.confirm !== true)
        return { preview: agents.rollbackPreview(c, a, str(x, 'agent_id'), str(x, 'version_id')) };
      agents.rollback(c, a, str(x, 'agent_id'), str(x, 'version_id'), {
        confirm: true,
        previewToken: x.preview_token,
        reason: x.reason,
      });
      return { rolled_back: true };
    },
  },
  {
    name: 'queue_call',
    kind: 'operate',
    scope: 'calls:write',
    description:
      'Queue one consented outbound call (simulated in this build). Requires consent_confirmed=true, consent_text and a unique idempotency_key. Eligibility (DNC, hours, caps, budget) is enforced.',
    inputSchema: S(
      {
        agent_id: id,
        name: { type: 'string' },
        phone: { type: 'string' },
        consent_confirmed: { type: 'boolean' },
        consent_text: { type: 'string' },
        idempotency_key: { type: 'string' },
      },
      ['agent_id', 'name', 'phone', 'consent_confirmed', 'consent_text', 'idempotency_key'],
    ),
    run: (c, a, x) =>
      instant.createManualCallJob(c, a, {
        agentId: x.agent_id,
        name: x.name,
        phone: x.phone,
        consentConfirmed: x.consent_confirmed,
        consentText: x.consent_text,
        idempotencyKey: x.idempotency_key,
      }),
  },
  {
    name: 'cancel_call_job',
    kind: 'operate',
    scope: 'calls:write',
    description: 'Cancel a queued call job (idempotent).',
    inputSchema: S({ job_id: id }, ['job_id']),
    run: (c, a, x) => instant.cancelCallJob(c, a, str(x, 'job_id')),
  },
];

const rpc = (rid: unknown, result: unknown): Res =>
  jsonRes({ jsonrpc: '2.0', id: rid ?? null, result });
const rpcError = (rid: unknown, code: number, message: string, data?: unknown): Res =>
  jsonRes({ jsonrpc: '2.0', id: rid ?? null, error: { code, message, data } });

export async function handleMcp(ctx: Ctx, req: Req): Promise<Res> {
  const key = req.apiKey;
  if (!key)
    return {
      status: 401,
      headers: { 'content-type': 'application/json', 'www-authenticate': 'Bearer' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Use an API key: Authorization: Bearer cvk_…' },
      }),
    };
  const b = req.body as {
    jsonrpc?: string;
    id?: unknown;
    method?: string;
    params?: Record<string, unknown>;
  };
  if (b.jsonrpc !== '2.0' || typeof b.method !== 'string')
    return rpcError(b.id, -32600, 'Invalid JSON-RPC request.');
  switch (b.method) {
    case 'initialize':
      return rpc(b.id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'codify-voice', version: '0.2.0' },
        instructions:
          'All calling in this deployment is simulated. Write tools require preview then confirm=true.',
      });
    case 'notifications/initialized':
      return { status: 202, headers: {}, body: '' };
    case 'ping':
      return rpc(b.id, {});
    case 'tools/list':
      return rpc(b.id, {
        tools: TOOLS.filter((t) => key.scopes.includes(t.scope)).map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: {
            readOnlyHint: t.kind === 'read',
            destructiveHint: false,
            idempotentHint: t.kind !== 'operate' || t.name === 'cancel_call_job',
          },
        })),
      });
    case 'tools/call': {
      const name = String(b.params?.name ?? '');
      const tool = TOOLS.find((t) => t.name === name);
      if (!tool) return rpcError(b.id, -32602, `Unknown tool: ${name}`);
      if (!key.scopes.includes(tool.scope))
        return rpc(b.id, {
          isError: true,
          content: [{ type: 'text', text: `This key lacks the ${tool.scope} scope.` }],
        });
      const args = (
        b.params?.arguments && typeof b.params.arguments === 'object' ? b.params.arguments : {}
      ) as Record<string, unknown>;
      try {
        const out = await tool.run(ctx, key.actor, args);
        return rpc(b.id, {
          content: [{ type: 'text', text: JSON.stringify(out) }],
          structuredContent: { result: out },
          isError: false,
        });
      } catch (e) {
        if (e instanceof AppError)
          return rpc(b.id, {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({ code: e.code, message: e.message, fields: e.fields }),
              },
            ],
          });
        throw e;
      }
    }
    default:
      return rpcError(b.id, -32601, `Method not found: ${b.method}`);
  }
}
