import { json } from '../db/db.ts';
import type { AgentDraft } from '../domain/agentSchema.ts';
import * as agents from '../domain/agents.ts';
import * as apikeys from '../domain/apikeys.ts';
import * as campaigns from '../domain/campaigns.ts';
import * as contacts from '../domain/contacts.ts';
import type { Ctx } from '../domain/context.ts';
import { can } from '../domain/rbac.ts';
import * as webhooks from '../domain/webhooks.ts';
import { AppError } from '../lib/errors.ts';
import { csvCell } from '../lib/csv.ts';
import { TOOLS } from './mcp.ts';
import { actorOf, redirect, type Req, type Res, type Router } from './router.ts';
import {
  campaignsPage,
  contactsPage,
  developersPage,
  type CampaignsData,
  type ContactsData,
  type DevelopersData,
} from '../ui/pages/platform.ts';
import type { Safe } from '../ui/html.ts';

type PageFn = (
  ctx: Ctx,
  req: Req,
  title: string,
  active: string,
  body: Safe,
  opts?: { status?: number },
) => Res;
type Guard = (req: Req) => Res | null;

const str = (v: unknown): string =>
  typeof v === 'string' ? v : Array.isArray(v) ? String(v[0] ?? '') : '';
const arr = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? [v] : [];

async function attempt<T>(
  fn: () => Promise<T> | T,
): Promise<{ ok: true; value: T } | { ok: false; error: AppError }> {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    if (e instanceof AppError && e.status < 500 && e.status !== 404 && e.status !== 403)
      return { ok: false, error: e };
    throw e;
  }
}

export function registerPlatformPages(
  r: Router,
  page: PageFn,
  guard: Guard,
  noticeOf: (req: Req) => Safe,
): void {
  // ------------------------------------------------------------ developers
  const devData = (ctx: Ctx, req: Req, extra: Partial<DevelopersData> = {}): DevelopersData => {
    const actor = actorOf(req);
    if (!can(actor.role, 'developers.read'))
      throw new AppError(403, 'forbidden', 'Admins and owners can open the developer area.');
    const tabsList = ['overview', 'keys', 'webhooks', 'activity', 'apps', 'docs'];
    const tab = (
      tabsList.includes(req.query.get('tab') ?? '') ? req.query.get('tab') : 'overview'
    ) as DevelopersData['tab'];
    const filter = (
      ['all', 'ok', 'error'].includes(req.query.get('filter') ?? '')
        ? req.query.get('filter')
        : 'all'
    ) as 'all';
    return {
      tab,
      csrf: req.csrfToken,
      canManage: can(actor.role, 'developers.manage'),
      baseUrl: ctx.config.publicBaseUrl,
      keys: apikeys.listApiKeys(ctx, actor),
      newKey: null,
      subs: webhooks.listSubscriptions(ctx, actor),
      newSecret: null,
      deliveries: webhooks.listDeliveries(ctx, actor),
      activity: apikeys.listApiRequests(ctx, actor, filter),
      activityFilter: filter,
      agents: agents.listAgents(ctx, actor).map((a) => ({ id: a.id, name: a.name })),
      tools: TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        scope: t.scope,
        kind: t.kind,
      })),
      notice: noticeOf(req),
      ...extra,
    };
  };
  const dev = (ctx: Ctx, req: Req, extra: Partial<DevelopersData> = {}, status = 200) =>
    page(ctx, req, 'Developers', 'developers', developersPage(devData(ctx, req, extra)), {
      status,
    });
  r.get('/app/developers', (ctx, req) => guard(req) ?? dev(ctx, req));
  r.post('/app/developers/keys', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    req.query.set('tab', 'keys');
    const b = req.body;
    const res = await attempt(() =>
      apikeys.createApiKey(ctx, actorOf(req), {
        name: str(b.name),
        scopes: arr(b.scopes),
        expiresInDays: str(b.expiresInDays),
        callingConsentAttested: str(b.callingConsentAttested) === 'on',
      }),
    );
    if (!res.ok)
      return dev(ctx, req, { fields: res.error.fields, message: res.error.message }, 400);
    return dev(ctx, req, { newKey: { token: res.value.token, expiresAt: res.value.expiresAt } });
  });
  r.post('/app/developers/keys/:id/revoke', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    apikeys.revokeApiKey(ctx, actorOf(req), req.params.id);
    return redirect('/app/developers?tab=keys&notice=saved');
  });
  r.post('/app/developers/webhooks', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    req.query.set('tab', 'webhooks');
    const b = req.body;
    const res = await attempt(() =>
      webhooks.createSubscription(ctx, actorOf(req), {
        url: str(b.url),
        description: str(b.description) || undefined,
        events: arr(b.events),
        agentId: str(b.agentId) || undefined,
        includeTranscript: str(b.includeTranscript) === 'on',
        maxAttempts: str(b.maxAttempts) || undefined,
      }),
    );
    if (!res.ok)
      return dev(ctx, req, { fields: res.error.fields, message: res.error.message }, 400);
    return dev(ctx, req, { newSecret: res.value.secret });
  });
  r.post('/app/developers/webhooks/:id/test', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    webhooks.sendTestEvent(ctx, actorOf(req), req.params.id);
    return redirect(
      '/app/developers?tab=webhooks&notice=saved&msg=' +
        encodeURIComponent(
          'Test event queued. The worker delivers it within a few seconds; refresh to see the result.',
        ),
    );
  });
  r.post('/app/developers/webhooks/:id/status', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    webhooks.setSubscriptionStatus(
      ctx,
      actorOf(req),
      req.params.id,
      str(req.body.status) === 'paused' ? 'paused' : 'active',
    );
    return redirect('/app/developers?tab=webhooks&notice=saved');
  });
  r.post('/app/developers/webhooks/:id/rotate', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    req.query.set('tab', 'webhooks');
    return dev(ctx, req, {
      newSecret: webhooks.rotateSubscriptionSecret(ctx, actorOf(req), req.params.id).secret,
    });
  });
  r.post('/app/developers/webhooks/:id/delete', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    webhooks.deleteSubscription(ctx, actorOf(req), req.params.id);
    return redirect('/app/developers?tab=webhooks&notice=saved');
  });
  r.post('/app/developers/deliveries/:id/redeliver', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    req.query.set('tab', 'webhooks');
    const res = await attempt(() => webhooks.redeliver(ctx, actorOf(req), req.params.id));
    if (!res.ok) return dev(ctx, req, { message: res.error.message }, res.error.status);
    return redirect(
      '/app/developers?tab=webhooks&notice=saved&msg=' +
        encodeURIComponent('Redelivery queued with the same event id.'),
    );
  });

  // ------------------------------------------------------------ contacts
  const contactsData = (ctx: Ctx, req: Req, extra: Partial<ContactsData> = {}): ContactsData => {
    const actor = actorOf(req);
    const listId = req.query.get('list');
    const open = listId ? contacts.getList(ctx, actor, listId) : null;
    return {
      csrf: req.csrfToken,
      canManage: can(actor.role, 'contacts.manage'),
      lists: contacts.listLists(ctx, actor),
      open,
      members: open ? contacts.listMembers(ctx, actor, open.id) : [],
      preview: null,
      importTab: ['single', 'paste', 'csv'].includes(req.query.get('add') ?? '')
        ? req.query.get('add')!
        : 'single',
      notice: noticeOf(req),
      ...extra,
    };
  };
  const cpage = (ctx: Ctx, req: Req, extra: Partial<ContactsData> = {}, status = 200) =>
    page(ctx, req, 'Contacts', 'contacts', contactsPage(contactsData(ctx, req, extra)), { status });
  r.get('/app/contacts', (ctx, req) => guard(req) ?? cpage(ctx, req));
  r.post('/app/contacts/lists', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const res = await attempt(() => contacts.createList(ctx, actorOf(req), str(req.body.name)));
    if (!res.ok)
      return cpage(
        ctx,
        req,
        { fields: res.error.fields ?? { name: res.error.message }, message: res.error.message },
        400,
      );
    return redirect(`/app/contacts?list=${res.value}&notice=saved`);
  });
  r.post('/app/contacts/lists/:id/preview', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const b = req.body;
    const source = (
      ['single', 'paste', 'csv'].includes(str(b.source)) ? str(b.source) : 'paste'
    ) as 'single';
    req.query.set('list', req.params.id);
    req.query.set('add', source);
    const text =
      source === 'single'
        ? `name,phone,consent_text,consent_captured_at\n${[str(b.name), str(b.phone), str(b.consentText), str(b.consentAt)].map(csvCell).join(',')}`
        : str(b.text);
    const res = await attempt(() =>
      contacts.previewImport(ctx, actorOf(req), {
        listId: req.params.id,
        source: source === 'single' ? 'csv' : source,
        text,
      }),
    );
    if (!res.ok)
      return cpage(ctx, req, { fields: res.error.fields, message: res.error.message }, 400);
    return cpage(ctx, req, { preview: res.value });
  });
  r.post('/app/contacts/imports/:id/commit', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const res = await attempt(() => contacts.commitImport(ctx, actorOf(req), req.params.id));
    const listId = str(req.body.listId);
    if (!res.ok) {
      req.query.set('list', listId);
      return cpage(ctx, req, { message: res.error.message }, res.error.status);
    }
    return redirect(
      `/app/contacts?list=${encodeURIComponent(listId)}&notice=saved&msg=${encodeURIComponent(`${res.value.added} contact(s) added.`)}`,
    );
  });
  r.post('/app/contacts/lists/:id/remove', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    contacts.removeFromList(ctx, actorOf(req), req.params.id, str(req.body.contactId));
    return redirect(`/app/contacts?list=${req.params.id}&notice=saved`);
  });

  // ------------------------------------------------------------ campaigns
  const campaignInput = (b: Record<string, unknown>) => {
    const c = (b.config ?? {}) as Record<string, unknown>;
    return {
      name: str(b.name),
      agentId: str(b.agentId),
      listId: str(b.listId) || undefined,
      config: {
        purpose: str(c.purpose),
        timezone: str(c.timezone),
        windowStart: str(c.windowStart),
        windowEnd: str(c.windowEnd),
        days: arr(c.days),
        holidays: str(b.holidaysText)
          .split(/[,\s]+/)
          .filter(Boolean),
        startAt: str(c.startAt) || undefined,
        maxConcurrent: str(c.maxConcurrent),
        maxAttempts: str(c.maxAttempts),
        retryAfterMin: str(c.retryAfterMin),
        skipRecentHours: str(c.skipRecentHours),
      },
    };
  };
  const campData = (ctx: Ctx, req: Req, extra: Partial<CampaignsData> = {}): CampaignsData => {
    const actor = actorOf(req);
    const openId = req.query.get('open');
    const open = openId ? campaigns.getCampaign(ctx, actor, openId) : null;
    const editing = req.query.get('new') === '1' || (!!open && req.query.get('edit') === '1');
    return {
      csrf: req.csrfToken,
      canManage: can(actor.role, 'campaigns.manage'),
      canLaunch: can(actor.role, 'campaigns.launch'),
      campaigns: campaigns.listCampaigns(ctx, actor),
      open,
      preview:
        open && !editing && ['draft', 'validated'].includes(open.status)
          ? campaigns.previewCampaign(ctx, actor, open.id)
          : null,
      editing,
      agents: agents.listAgents(ctx, actor).map((a) => {
        const v = agents.activeVersion(ctx, actor.orgId, a.id);
        return {
          id: a.id,
          name: a.name,
          outbound: !!(v && json<AgentDraft>(v.snapshot_json, {} as AgentDraft).modes.instant),
        };
      }),
      lists: contacts.listLists(ctx, actor),
      values:
        open && editing
          ? { name: open.name, agentId: open.agent_id, listId: open.list_id, config: open.config }
          : null,
      notice: noticeOf(req),
      ...extra,
    };
  };
  const camp = (ctx: Ctx, req: Req, extra: Partial<CampaignsData> = {}, status = 200) =>
    page(ctx, req, 'Campaigns', 'campaigns', campaignsPage(campData(ctx, req, extra)), { status });
  r.get('/app/campaigns', (ctx, req) => guard(req) ?? camp(ctx, req));
  r.post('/app/campaigns', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const input = campaignInput(req.body);
    const res = await attempt(() => campaigns.createCampaign(ctx, actorOf(req), input));
    if (!res.ok) {
      req.query.set('new', '1');
      return camp(
        ctx,
        req,
        { values: input, fields: res.error.fields, message: res.error.message },
        400,
      );
    }
    return redirect(`/app/campaigns?open=${res.value}&notice=saved`);
  });
  r.post('/app/campaigns/:id/edit', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const input = campaignInput(req.body);
    const res = await attempt(() =>
      campaigns.updateCampaign(
        ctx,
        actorOf(req),
        req.params.id,
        input,
        Number(str(req.body.revision)),
      ),
    );
    if (!res.ok) {
      req.query.set('open', req.params.id);
      req.query.set('edit', '1');
      return camp(
        ctx,
        req,
        { values: input, fields: res.error.fields, message: res.error.message },
        res.error.status,
      );
    }
    return redirect(`/app/campaigns?open=${req.params.id}&notice=saved`);
  });
  r.post('/app/campaigns/:id/launch', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const res = await attempt(() =>
      campaigns.launchCampaign(ctx, actorOf(req), req.params.id, {
        confirm: true,
        previewToken: req.body.previewToken,
        consentAttested: str(req.body.consentAttested) === 'on',
      }),
    );
    req.query.set('open', req.params.id);
    if (!res.ok)
      return camp(
        ctx,
        req,
        { fields: res.error.fields, message: res.error.message },
        res.error.status,
      );
    return redirect(
      `/app/campaigns?open=${req.params.id}&notice=saved&msg=${encodeURIComponent(`Launched: ${res.value.queued} call(s) queued, ${res.value.blocked} skipped.`)}`,
    );
  });
  for (const [action, fn] of [
    ['pause', campaigns.pauseCampaign],
    ['resume', campaigns.resumeCampaign],
    ['cancel', campaigns.cancelCampaign],
  ] as const) {
    r.post(`/app/campaigns/:id/${action}`, async (ctx, req) => {
      const g = guard(req);
      if (g) return g;
      const res = await attempt(() => fn(ctx, actorOf(req), req.params.id));
      req.query.set('open', req.params.id);
      if (!res.ok) return camp(ctx, req, { message: res.error.message }, res.error.status);
      return redirect(`/app/campaigns?open=${req.params.id}&notice=saved`);
    });
  }
}
