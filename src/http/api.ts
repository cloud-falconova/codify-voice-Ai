import * as agents from '../domain/agents.ts';
import { logout } from '../domain/auth.ts';
import * as billing from '../domain/billing.ts';
import { appendTurnWithToken } from '../domain/calls.ts';
import * as connectors from '../domain/connectors.ts';
import * as conv from '../domain/conversations.ts';
import type { Ctx } from '../domain/context.ts';
import { nowIso } from '../domain/context.ts';
import * as exportsSvc from '../domain/exports.ts';
import * as inbound from '../domain/inbound.ts';
import * as instant from '../domain/instant.ts';
import * as knowledge from '../domain/knowledge.ts';
import * as leads from '../domain/leads.ts';
import { computeMetrics } from '../domain/metrics.ts';
import * as privacy from '../domain/privacy.ts';
import { require } from '../domain/rbac.ts';
import * as reh from '../domain/rehearsals.ts';
import { AppError, badRequest, gated, notFound, unauthorized } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { int, obj, oneOf, parse, str } from '../lib/validate.ts';
import { actorOf, jsonRes, type Req, type Res, type Router } from './router.ts';
import { handleMcp } from './mcp.ts';
import * as apikeys from '../domain/apikeys.ts';
import * as webhooks from '../domain/webhooks.ts';
import * as campaigns from '../domain/campaigns.ts';
import * as contacts from '../domain/contacts.ts';

type ApiHandler = (ctx: Ctx, req: Req) => Promise<unknown> | unknown;

/** Authenticated JSON endpoint: org comes from verified session membership only. */
const authed =
  (fn: ApiHandler, status = 200) =>
  async (ctx: Ctx, req: Req): Promise<Res> => {
    if (!req.auth && !req.apiKey) throw unauthorized();
    if (req.auth && !req.auth.orgId)
      throw new AppError(403, 'no_workspace', 'Finish onboarding to create a workspace first.');
    const out = await fn(ctx, req);
    if (out && typeof out === 'object' && 'status' in out && 'headers' in out && 'body' in out)
      return out as Res;
    return jsonRes({ data: out, request_id: req.requestId }, status);
  };

const q = (req: Req, k: string) => req.query.get(k) ?? undefined;

export function registerApi(r: Router): void {
  r.post('/api/mcp', (ctx, req) => handleMcp(ctx, req));
  r.post('/api/auth/logout', async (ctx, req) => {
    if (req.auth) logout(ctx, req.auth.sessionId);
    return jsonRes({ data: { signedOut: true } }, 200, {
      'set-cookie': 'cv_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
      'clear-site-data': '"cache"',
    });
  });

  // ---- agents
  r.get(
    '/api/agents',
    authed((ctx, req) =>
      agents.listAgents(ctx, actorOf(req), { q: q(req, 'q'), status: q(req, 'status') }),
    ),
  );
  r.post(
    '/api/agents',
    authed((ctx, req) => agents.createAgent(ctx, actorOf(req), req.body), 201),
  );
  r.get(
    '/api/agents/:id',
    authed((ctx, req) => {
      const a = agents.getAgent(ctx, actorOf(req), req.params.id);
      const { draft_json: _d, ...rest } = a;
      return rest;
    }),
  );
  r.get(
    '/api/agents/:id/draft',
    authed((ctx, req) => {
      const a = agents.getAgent(ctx, actorOf(req), req.params.id);
      return {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          etag: `"rev-${a.draft_revision}"`,
        },
        body: JSON.stringify({ data: { revision: a.draft_revision, draft: a.draft } }),
      };
    }),
  );
  r.patch(
    '/api/agents/:id/draft',
    authed((ctx, req) => {
      const ifMatch = /"rev-(\d+)"/.exec(req.headers['if-match'] ?? '')?.[1];
      const revision = Number(req.body.revision ?? ifMatch);
      if (!Number.isInteger(revision))
        throw badRequest('Send the draft revision you edited (body.revision or If-Match).', {
          revision: 'Required.',
        });
      return agents.saveDraft(
        ctx,
        actorOf(req),
        req.params.id,
        req.body.draft,
        revision,
        typeof req.body.name === 'string' ? req.body.name : undefined,
      );
    }),
  );
  r.post(
    '/api/agents/:id/validate',
    authed((ctx, req) => {
      const issues = agents.validateAgent(ctx, actorOf(req), req.params.id);
      return {
        issues,
        blockers: issues.filter((i) => i.severity === 'blocker').length,
        warnings: issues.filter((i) => i.severity === 'warning').length,
      };
    }),
  );
  r.post(
    '/api/agents/:id/publish',
    authed((ctx, req) => {
      const actor = actorOf(req);
      if (req.body.confirm !== true)
        return { preview: agents.publishPreview(ctx, actor, req.params.id) };
      const v = agents.publish(ctx, actor, req.params.id, req.body);
      return { published: { versionId: v.id, version: v.version_number } };
    }),
  );
  r.post(
    '/api/agents/:id/pause',
    authed((ctx, req) => {
      agents.setPaused(
        ctx,
        actorOf(req),
        req.params.id,
        req.body.paused !== false,
        typeof req.body.reason === 'string' ? req.body.reason : undefined,
      );
      return { paused: req.body.paused !== false };
    }),
  );
  r.post(
    '/api/agents/:id/rollback',
    authed((ctx, req) => {
      const actor = actorOf(req);
      const versionId = String(req.body.versionId ?? '');
      if (req.body.confirm !== true)
        return { preview: agents.rollbackPreview(ctx, actor, req.params.id, versionId) };
      agents.rollback(ctx, actor, req.params.id, versionId, req.body);
      return { rolledBack: true };
    }),
  );
  r.get(
    '/api/agents/:id/versions',
    authed((ctx, req) => ({
      versions: agents
        .listVersions(ctx, actorOf(req), req.params.id)
        .map(({ snapshot_json: _s, ...v }) => v),
      deployments: agents.listDeployments(ctx, actorOf(req), req.params.id),
    })),
  );
  r.get(
    '/api/agents/:id/readiness',
    authed((ctx, req) => agents.readiness(ctx, actorOf(req), req.params.id)),
  );
  r.post(
    '/api/agents/:id/clone',
    authed((ctx, req) => agents.cloneAgent(ctx, actorOf(req), req.params.id), 201),
  );
  r.post(
    '/api/agents/:id/archive',
    authed((ctx, req) => {
      agents.archive(ctx, actorOf(req), req.params.id, String(req.body.confirmName ?? ''));
      return { archived: true };
    }),
  );
  r.post(
    '/api/agents/:id/evaluate',
    authed((ctx, req) => reh.runEvaluation(ctx, actorOf(req), req.params.id)),
  );

  // ---- knowledge
  r.get(
    '/api/agents/:id/knowledge',
    authed((ctx, req) => knowledge.listDocuments(ctx, actorOf(req), req.params.id)),
  );
  r.post(
    '/api/agents/:id/knowledge',
    authed(async (ctx, req) => {
      const d = parse(
        obj({ filename: str({ max: 120 }), content: str({ max: 300_000, trim: false }) }),
        req.body,
      );
      const doc = await knowledge.uploadDocument(
        ctx,
        actorOf(req),
        req.params.id,
        d.filename,
        Buffer.from(d.content, 'utf8'),
      );
      return { id: doc.id, status: doc.status };
    }, 202),
  );
  r.post(
    '/api/agents/:id/knowledge/:doc/reindex',
    authed((ctx, req) => {
      knowledge.reindexDocument(ctx, actorOf(req), req.params.id, req.params.doc);
      return { status: 'uploaded' };
    }, 202),
  );

  // ---- connectors (masked metadata only)
  r.get(
    '/api/connectors',
    authed((ctx, req) => {
      require(actorOf(req), 'org.read');
      return connectors.listConnections(ctx, actorOf(req).orgId);
    }),
  );
  r.post(
    '/api/connectors/:id/test',
    authed((ctx, req) => connectors.testConnection(ctx, actorOf(req), req.params.id)),
  );

  // ---- rehearsals (isolated from live data; mock actions only)
  r.post(
    '/api/rehearsals',
    authed(
      (ctx, req) => ({
        id: reh.createRehearsal(ctx, actorOf(req), String(req.body.agentId ?? ''), req.body),
      }),
      201,
    ),
  );
  r.post(
    '/api/rehearsals/:id/turn',
    authed((ctx, req) => reh.rehearsalTurn(ctx, actorOf(req), req.params.id, req.body)),
  );
  r.get(
    '/api/rehearsals/:id',
    authed((ctx, req) => reh.getRehearsal(ctx, actorOf(req), req.params.id)),
  );

  // ---- inbound
  r.post(
    '/api/inbound/numbers',
    authed(
      (ctx, req) => inbound.addSimulatedNumber(ctx, actorOf(req), String(req.body.label ?? '')),
      201,
    ),
  );
  r.post(
    '/api/inbound/routes',
    authed((ctx, req) => ({ id: inbound.upsertRoute(ctx, actorOf(req), req.body) }), 201),
  );
  r.get(
    '/api/inbound/status',
    authed((ctx, req) => {
      require(actorOf(req), 'calls.read');
      return inbound.inboundStatus(ctx, actorOf(req).orgId);
    }),
  );
  r.post(
    '/api/inbound/simulate',
    authed((ctx, req) => inbound.simulateInboundCall(ctx, actorOf(req), req.body)),
  );

  // ---- instant / call jobs
  r.get(
    '/api/sources',
    authed((ctx, req) => {
      require(actorOf(req), 'calls.read');
      return instant.listSources(ctx, actorOf(req).orgId).map(({ secret_ref: _s, ...s }) => s);
    }),
  );
  r.post(
    '/api/sources',
    authed((ctx, req) => instant.createLeadSource(ctx, actorOf(req), req.body), 201),
  );
  r.post(
    '/api/call-jobs',
    authed((ctx, req) => instant.createManualCallJob(ctx, actorOf(req), req.body), 201),
  );
  r.get(
    '/api/call-jobs',
    authed((ctx, req) => instant.listCallJobs(ctx, actorOf(req), q(req, 'status'))),
  );
  r.get(
    '/api/call-jobs/:id',
    authed((ctx, req) => instant.getCallJob(ctx, actorOf(req), req.params.id)),
  );
  r.patch(
    '/api/call-jobs/:id',
    authed((ctx, req) => {
      const action = parse(oneOf(['cancel', 'retry'] as const), req.body.action);
      return action === 'cancel'
        ? instant.cancelCallJob(ctx, actorOf(req), req.params.id)
        : instant.retryCallJob(ctx, actorOf(req), req.params.id);
    }),
  );

  // ---- webhooks (self-authenticated by signature; receipt persisted before ack)
  r.post('/api/webhooks/telephony/:provider', (ctx, req) => {
    const out = inbound.handleTelephonyWebhook(ctx, req.params.provider, req.rawBody, req.headers);
    return jsonRes(out.body, out.status);
  });
  r.post('/api/webhooks/sources/:sourceId', (ctx, req) => {
    const out = instant.handleSourceWebhook(ctx, req.params.sourceId, req.rawBody, req.headers);
    return jsonRes(out.body, out.status);
  });
  r.post('/api/internal/calls/:id/turns', (ctx, req) => {
    const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    const d = parse(
      obj({
        speaker: oneOf(['caller', 'agent', 'system'] as const),
        text: str({ max: 2000, trim: false }),
        locale: str({ max: 10, optional: true }),
        latencyMs: int({ min: 0, max: 600000, optional: true }),
      }),
      req.body,
    );
    appendTurnWithToken(ctx, token, req.params.id, {
      speaker: d.speaker,
      text: d.text,
      locale: d.locale ?? null,
      latencyMs: d.latencyMs ?? null,
    });
    return jsonRes({ data: { appended: true } }, 201);
  });

  // ---- conversations & results
  r.get(
    '/api/conversations',
    authed((ctx, req) => conv.listConversations(ctx, actorOf(req), Object.fromEntries(req.query))),
  );
  r.get(
    '/api/conversations/:id',
    authed((ctx, req) => conv.getConversation(ctx, actorOf(req), req.params.id)),
  );
  r.get(
    '/api/conversations/:id/turns',
    authed((ctx, req) => conv.getConversation(ctx, actorOf(req), req.params.id).turns),
  );
  r.get(
    '/api/conversations/:id/events',
    authed((ctx, req) => conv.getConversation(ctx, actorOf(req), req.params.id).events),
  );
  r.get(
    '/api/conversations/:id/usage',
    authed((ctx, req) => {
      const d = conv.getConversation(ctx, actorOf(req), req.params.id);
      return { usage: d.usage, ledger: d.ledger };
    }),
  );
  r.get(
    '/api/conversations/:id/recording-link',
    authed((ctx, req) => conv.recordingLink(ctx, actorOf(req), req.params.id)),
  );
  r.get(
    '/api/leads',
    authed((ctx, req) =>
      leads.listLeads(ctx, actorOf(req), {
        status: q(req, 'status'),
        q: q(req, 'q'),
        priority: q(req, 'priority'),
      }),
    ),
  );
  r.patch(
    '/api/leads/:id/outcome',
    authed((ctx, req) => {
      leads.reviewLeadOutcome(ctx, actorOf(req), req.params.id, req.body);
      return { reviewed: true };
    }),
  );
  r.post(
    '/api/callbacks',
    authed((ctx, req) => {
      const actor = actorOf(req);
      require(actor, 'leads.review');
      const d = parse(
        obj({ leadId: str({ max: 64 }), reason: str({ min: 3, max: 200 }) }),
        req.body,
      );
      const lead = ctx.db.get<{ phone_e164: string }>(
        'SELECT c.phone_e164 FROM leads l JOIN contacts c ON c.id = l.contact_id WHERE l.org_id = ? AND l.id = ?',
        actor.orgId,
        d.leadId,
      );
      if (!lead) throw notFound();
      const id = newId();
      ctx.db.run(
        "INSERT INTO callback_tasks (id, org_id, lead_id, phone_e164, reason, status, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)",
        id,
        actor.orgId,
        d.leadId,
        lead.phone_e164,
        d.reason,
        nowIso(ctx),
      );
      return { id, note: 'Callback task created for a human. No call was placed.' };
    }, 201),
  );
  r.get(
    '/api/metrics',
    authed((ctx, req) =>
      computeMetrics(ctx, actorOf(req), {
        from: q(req, 'from'),
        to: q(req, 'to'),
        agent: q(req, 'agent'),
        direction: q(req, 'direction'),
      }),
    ),
  );

  // ---- billing
  r.get(
    '/api/billing/balance',
    authed((ctx, req) => {
      require(actorOf(req), 'billing.read');
      return billing.balance(ctx, actorOf(req).orgId);
    }),
  );
  r.get(
    '/api/billing/ledger',
    authed((ctx, req) => {
      require(actorOf(req), 'billing.read');
      return billing.ledger(ctx, actorOf(req).orgId, 100, q(req, 'before'));
    }),
  );
  r.get(
    '/api/billing/usage',
    authed((ctx, req) => {
      require(actorOf(req), 'billing.read');
      return billing.usageSummary(ctx, actorOf(req).orgId);
    }),
  );
  r.get(
    '/api/billing/rates',
    authed((ctx, req) => {
      require(actorOf(req), 'billing.read');
      return billing.rateFor(ctx, actorOf(req).orgId);
    }),
  );
  r.post(
    '/api/billing/topup-intent',
    authed(() => {
      throw gated(
        'Top-ups are not available: no payment provider is integrated and pricing/GST are unverified.',
      );
    }),
  );

  // ---- exports & privacy
  r.post(
    '/api/exports',
    authed(
      (ctx, req) =>
        exportsSvc.createExport(
          ctx,
          actorOf(req),
          req.body.kind,
          (req.body.filters as Record<string, string>) ?? {},
        ),
      201,
    ),
  );
  r.get(
    '/api/exports/:id',
    authed((ctx, req) => {
      const f = exportsSvc.downloadExport(ctx, actorOf(req), req.params.id, q(req, 'token') ?? '');
      return {
        status: 200,
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="${f.filename}"`,
        },
        body: f.content,
      };
    }),
  );
  r.post(
    '/api/privacy/deletion-request',
    authed((ctx, req) => {
      const actor = actorOf(req);
      if (req.body.confirm !== true)
        return { preview: privacy.deletionPreview(ctx, actor, req.body) };
      return { requestId: privacy.createDeletionRequest(ctx, actor, req.body), status: 'received' };
    }),
  );

  // ---- developer platform (dashboard sessions only; see requiredScope)
  r.get(
    '/api/developers/keys',
    authed((ctx, req) => apikeys.listApiKeys(ctx, actorOf(req))),
  );
  r.post(
    '/api/developers/keys',
    authed((ctx, req) => apikeys.createApiKey(ctx, actorOf(req), req.body), 201),
  );
  r.post(
    '/api/developers/keys/:id/revoke',
    authed((ctx, req) => {
      apikeys.revokeApiKey(ctx, actorOf(req), req.params.id);
      return { revoked: true };
    }),
  );
  r.get(
    '/api/developers/webhooks',
    authed((ctx, req) =>
      webhooks.listSubscriptions(ctx, actorOf(req)).map(({ secret_ref: _s, ...x }) => x),
    ),
  );
  r.post(
    '/api/developers/webhooks',
    authed((ctx, req) => webhooks.createSubscription(ctx, actorOf(req), req.body), 201),
  );
  r.get(
    '/api/developers/deliveries',
    authed((ctx, req) => webhooks.listDeliveries(ctx, actorOf(req))),
  );
  r.post(
    '/api/developers/deliveries/:id/redeliver',
    authed((ctx, req) => {
      webhooks.redeliver(ctx, actorOf(req), req.params.id);
      return { queued: true };
    }),
  );
  // ---- campaigns & contacts
  r.get(
    '/api/campaigns',
    authed((ctx, req) =>
      campaigns.listCampaigns(ctx, actorOf(req)).map(({ config_json: _c, ...x }) => x),
    ),
  );
  r.get(
    '/api/campaigns/:id',
    authed((ctx, req) => {
      const { config_json: _c, ...x } = campaigns.getCampaign(ctx, actorOf(req), req.params.id);
      return x;
    }),
  );
  r.post(
    '/api/campaigns',
    authed((ctx, req) => ({ id: campaigns.createCampaign(ctx, actorOf(req), req.body) }), 201),
  );
  r.post(
    '/api/campaigns/:id/launch',
    authed((ctx, req) => {
      const actor = actorOf(req);
      if (req.body.confirm !== true)
        return { preview: campaigns.previewCampaign(ctx, actor, req.params.id) };
      return campaigns.launchCampaign(ctx, actor, req.params.id, req.body);
    }),
  );
  r.post(
    '/api/campaigns/:id/pause',
    authed((ctx, req) => {
      campaigns.pauseCampaign(ctx, actorOf(req), req.params.id);
      return { status: 'paused' };
    }),
  );
  r.post(
    '/api/campaigns/:id/resume',
    authed((ctx, req) => {
      campaigns.resumeCampaign(ctx, actorOf(req), req.params.id);
      return { status: 'running' };
    }),
  );
  r.post(
    '/api/campaigns/:id/cancel',
    authed((ctx, req) => {
      campaigns.cancelCampaign(ctx, actorOf(req), req.params.id);
      return { status: 'canceled' };
    }),
  );
  r.get(
    '/api/contact-lists',
    authed((ctx, req) => contacts.listLists(ctx, actorOf(req))),
  );
  r.post(
    '/api/contact-lists',
    authed(
      (ctx, req) => ({ id: contacts.createList(ctx, actorOf(req), String(req.body.name ?? '')) }),
      201,
    ),
  );
  r.post(
    '/api/contact-lists/:id/imports',
    authed(
      (ctx, req) =>
        contacts.previewImport(ctx, actorOf(req), { ...req.body, listId: req.params.id }),
      201,
    ),
  );
  r.post(
    '/api/imports/:id/commit',
    authed((ctx, req) => contacts.commitImport(ctx, actorOf(req), req.params.id)),
  );
}
