import { json } from '../db/db.ts';
import { TOOL_KEYS, type AgentDraft, type ToolKey } from '../domain/agentSchema.ts';
import * as agents from '../domain/agents.ts';
import { listAudit } from '../domain/audit.ts';
import * as authSvc from '../domain/auth.ts';
import * as billing from '../domain/billing.ts';
import * as connectors from '../domain/connectors.ts';
import * as consent from '../domain/consent.ts';
import * as conv from '../domain/conversations.ts';
import type { Ctx } from '../domain/context.ts';
import { nowIso } from '../domain/context.ts';
import { dashboard, search } from '../domain/dashboard.ts';
import * as exportsSvc from '../domain/exports.ts';
import * as inbound from '../domain/inbound.ts';
import * as instant from '../domain/instant.ts';
import { requeueDeadJob } from '../domain/jobs.ts';
import * as knowledge from '../domain/knowledge.ts';
import * as leadsSvc from '../domain/leads.ts';
import { computeMetrics } from '../domain/metrics.ts';
import * as orgs from '../domain/orgs.ts';
import * as privacy from '../domain/privacy.ts';
import { can } from '../domain/rbac.ts';
import * as reh from '../domain/rehearsals.ts';
import { AppError } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { hoursFromText, hoursToText } from '../lib/time.ts';
import { alertBox } from '../ui/components.ts';
import { escapeHtml, h, type Safe } from '../ui/html.ts';
import { authLayout, shell } from '../ui/layout.ts';
import {
  billingPage,
  searchPage,
  settingsPage,
  supportPage,
  type SettingsData,
} from '../ui/pages/account.ts';
import {
  agentListPage,
  BUILD_TABS,
  buildPage,
  historyPage,
  newAgentPage,
  rehearsePage,
  type BuildTab,
} from '../ui/pages/agents.ts';
import {
  forgotPage,
  invitePage,
  loginPage,
  onboardingPage,
  resetPage,
  signupPage,
} from '../ui/pages/auth.ts';
import { inboundPage, instantPage } from '../ui/pages/calling.ts';
import { dashboardPage } from '../ui/pages/dashboard.ts';
import {
  conversationDrawer,
  conversationsPage,
  leadDrawer,
  leadsPage,
  performancePage,
} from '../ui/pages/results.ts';
import { registerPlatformPages } from './platformPages.ts';
import * as teachSvc from '../domain/teach.ts';
import * as account from '../domain/account.ts';
import * as credentialsSvc from '../domain/credentials.ts';
import { actorOf, html, redirect, type Req, type Res, type Router } from './router.ts';
import { cookie, PRE_COOKIE, SESSION_COOKIE } from './cookies.ts';

const NOTICES: Record<string, [string, 'success' | 'info' | 'warning']> = {
  saved: ['Saved.', 'success'],
  draft_saved: ['Draft saved. Live calls are unaffected until you publish.', 'success'],
  validated: ['Validation finished. See the list on the right.', 'info'],
  published: [
    'Published. New calls use the new version; in-progress calls stay on their version.',
    'success',
  ],
  rolled_back: ['Deployment pointer moved. History is unchanged.', 'success'],
  restored: ['Version restored into the draft. Nothing was published.', 'success'],
  paused: ['Agent paused. Routed lines stop answering.', 'warning'],
  resumed: ['Agent resumed.', 'success'],
  archived: ['Agent archived. Versions and history are kept.', 'info'],
  cloned: ['Cloned into a new draft.', 'success'],
  created: ['Draft created. Fill in facts, outcomes and actions, then rehearse.', 'success'],
  uploaded: ['Uploaded. Indexing runs in the background; refresh to see status.', 'info'],
  doc_removed: ['Document removed from the draft knowledge.', 'info'],
  reindex: ['Reindex queued.', 'info'],
  evaluated: ['Evaluation finished.', 'info'],
  route_saved: ['Route saved.', 'success'],
  number_added: ['Simulated number added. It cannot receive real calls.', 'success'],
  source_created: ['Source created.', 'success'],
  job_canceled: ['Job canceled. No call will be placed.', 'info'],
  job_retry: ['Retry queued. Eligibility will be re-checked before dialing.', 'info'],
  reviewed: ['Review saved and audited.', 'success'],
  callback: ['Callback task created for a human. No call was placed.', 'success'],
  consent_revoked: ['Consent revoked; queued calls canceled.', 'warning'],
  dnc_added: ['Number added to the do-not-call list.', 'success'],
  dnc_removed: ['Number removed from the do-not-call list.', 'info'],
  deletion_requested: [
    'Deletion request received for manual review. Nothing has been deleted yet.',
    'info',
  ],
  role_changed: ['Role updated.', 'success'],
  connector_tested: ['Connection test finished.', 'info'],
  adjusted: ['Adjustment recorded as a new ledger entry.', 'success'],
  requeued: ['Job requeued.', 'info'],
};

function noticeOf(req: Req): Safe {
  const code = req.query.get('notice');
  const n = code ? NOTICES[code] : undefined;
  if (!n) return h``;
  const extra = req.query.get('msg');
  return alertBox(n[1], n[0], extra ? escapeHtml(extra).slice(0, 300) : undefined);
}

/** Guard for /app routes: signed in + active workspace. */
function guard(req: Req): Res | null {
  if (!req.auth)
    return redirect(
      `/login?next=${encodeURIComponent(req.path + (req.query.toString() ? `?${req.query}` : ''))}`,
    );
  if (!req.auth.orgId) return redirect('/onboarding');
  return null;
}

function alertCount(ctx: Ctx, req: Req): number {
  try {
    return dashboard(ctx, actorOf(req)).alerts.length;
  } catch {
    return 0;
  }
}

function page(
  ctx: Ctx,
  req: Req,
  title: string,
  active: string,
  body: Safe,
  opts: { drawer?: Safe; status?: number } = {},
): Res {
  return html(
    shell({
      title,
      active,
      auth: req.auth!,
      csrf: req.csrfToken,
      memberships: authSvc.listMemberships(ctx, req.auth!.userId),
      alertCount: alertCount(ctx, req),
      body,
      drawer: opts.drawer,
      query: req.query.get('q') ?? undefined,
    }),
    opts.status ?? 200,
  );
}

const str = (v: unknown): string =>
  typeof v === 'string' ? v : Array.isArray(v) ? String(v[0] ?? '') : '';
const safeNext = (n: string): string => (n.startsWith('/app') && !n.startsWith('//') ? n : '/app');
const query = (req: Req): Record<string, string> =>
  Object.fromEntries([...req.query].filter(([k]) => k !== 'notice' && k !== 'msg'));

async function withForm<T>(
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

export function renderErrorPage(err: AppError, requestId: string): string {
  const title =
    err.status === 404
      ? 'Not found'
      : err.status === 403
        ? 'Not allowed'
        : err.status === 429
          ? 'Slow down'
          : err.status >= 500
            ? 'Something went wrong'
            : 'Request problem';
  return authLayout(
    title,
    h`<h1>${title}</h1><p>${err.message}</p><p class="muted">Reference: <code>${requestId}</code></p><div class="btn-row"><a class="btn btn-primary" href="/app">Go to dashboard</a><a class="btn btn-secondary" href="/login">Sign in</a></div>`,
  );
}

// ---------------------------------------------------------------- draft form merging

function mergeTab(draft: AgentDraft, tab: BuildTab, b: Record<string, unknown>): AgentDraft {
  const d: AgentDraft = structuredClone(draft);
  const o = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
  const arr = (v: unknown) =>
    (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v as object) : []) as Array<
      Record<string, unknown>
    >;
  const chk = (v: unknown) => v === 'on' || v === true || v === '1';
  switch (tab) {
    case 'identity': {
      const i = o(b.identity);
      d.identity = {
        displayName: str(i.displayName),
        businessName: str(i.businessName),
        persona: str(i.persona),
        tone: str(i.tone) as AgentDraft['identity']['tone'],
      };
      d.modes = { inbound: chk(o(b.modes).inbound), instant: chk(o(b.modes).instant) };
      break;
    }
    case 'conversation':
      d.locales = arr(b.locales).map((l) => ({
        code: str(l.code) as AgentDraft['locales'][number]['code'],
        greeting: str(l.greeting),
      }));
      d.defaultLocale = str(b.defaultLocale) as AgentDraft['defaultLocale'];
      d.instructions = str(b.instructions);
      d.escalation = {
        mode: str(o(b.escalation).mode) as AgentDraft['escalation']['mode'],
        target: str(o(b.escalation).target),
      };
      break;
    case 'knowledge':
      d.facts = arr(b.facts).map((f) => ({
        id: str(f.id) || newId().slice(0, 8),
        topic: str(f.topic),
        question: str(f.question),
        answer: str(f.answer),
        status: str(f.status) === 'approved' ? 'approved' : 'draft',
      }));
      d.rules = arr(b.rules).map((r) => ({
        id: str(r.id) || newId().slice(0, 8),
        text: str(r.text),
        status: str(r.status) === 'approved' ? 'approved' : 'draft',
      }));
      break;
    case 'variables':
      d.variables = arr(b.variables).map((v) => ({
        name: str(v.name),
        type: str(v.type) as 'string',
        required: chk(v.required),
        source: str(v.source) as 'business',
        defaultValue: str(v.defaultValue),
        sensitivity: str(v.sensitivity) as 'normal',
      }));
      break;
    case 'outcomes':
      d.outcomes = arr(b.outcomes).map((x) => ({
        key: str(x.key),
        type: str(x.type) as 'string',
        description: str(x.description),
        required: chk(x.required),
        options: str(x.optionsText)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        sensitivity: str(x.sensitivity) as 'normal',
      }));
      break;
    case 'actions': {
      const t = o(b.tools);
      d.tools = (TOOL_KEYS as readonly ToolKey[])
        .filter((k) => chk(o(t[k]).enabled))
        .map((k) => ({
          key: k,
          required: chk(o(t[k]).required),
          confirmation: str(o(t[k]).confirmation) === 'none' ? 'none' : 'caller_confirm',
        }));
      break;
    }
    case 'settings': {
      const s = o(b.settings);
      d.voice = {
        profileId: str(o(b.voice).profileId) || d.voice.profileId,
        model: 'deterministic-test',
      };
      d.settings = {
        timezone: str(s.timezone),
        maxDurationSec: Number(str(s.maxDurationSec)),
        silenceTimeoutSec: Number(str(s.silenceTimeoutSec)),
        recording: str(s.recording) as 'off',
        disclosure: str(s.disclosure),
      };
      break;
    }
  }
  return d;
}

function applyRowAction(d: AgentDraft, action: string): AgentDraft {
  const [verb, idxRaw] = action.split(':');
  const i = Number(idxRaw);
  switch (verb) {
    case 'add_fact':
      d.facts.push({
        id: newId().slice(0, 8),
        topic: '',
        question: '',
        answer: '',
        status: 'draft',
      });
      break;
    case 'remove_fact':
      d.facts.splice(i, 1);
      break;
    case 'approve_fact':
      if (d.facts[i]) d.facts[i].status = 'approved';
      break;
    case 'add_rule':
      d.rules.push({ id: newId().slice(0, 8), text: '', status: 'draft' });
      break;
    case 'remove_rule':
      d.rules.splice(i, 1);
      break;
    case 'approve_rule':
      if (d.rules[i]) d.rules[i].status = 'approved';
      break;
    case 'add_locale': {
      const used = new Set(d.locales.map((l) => l.code));
      const next = (['te-IN', 'en-IN', 'hi-IN', 'ta-IN', 'kn-IN'] as const).find(
        (c) => !used.has(c),
      );
      if (next) d.locales.push({ code: next, greeting: '' });
      break;
    }
    case 'remove_locale':
      d.locales.splice(i, 1);
      break;
    case 'add_variable':
      d.variables.push({
        name: `var_${d.variables.length + 1}`,
        type: 'string',
        required: false,
        source: 'business',
        defaultValue: '',
        sensitivity: 'normal',
      });
      break;
    case 'remove_variable':
      d.variables.splice(i, 1);
      break;
    case 'add_outcome':
      d.outcomes.push({
        key: `field_${d.outcomes.length + 1}`,
        type: 'string',
        description: '',
        required: false,
        options: [],
        sensitivity: 'normal',
      });
      break;
    case 'remove_outcome':
      d.outcomes.splice(i, 1);
      break;
  }
  return d;
}

function buildData(
  ctx: Ctx,
  req: Req,
  id: string,
  tab: BuildTab,
  extra: Partial<Parameters<typeof buildPage>[0]> = {},
): Parameters<typeof buildPage>[0] {
  const actor = actorOf(req);
  const agent = agents.getAgent(ctx, actor, id);
  return {
    agent,
    draft: agent.draft,
    tab,
    readiness: agents.readiness(ctx, actor, id),
    issues: agents.validateAgent(ctx, { ...actor, role: 'viewer' }, id),
    csrf: req.csrfToken,
    canEdit: can(actor.role, 'agent.edit'),
    canPublish: can(actor.role, 'agent.publish'),
    notice: noticeOf(req),
    docs: knowledge.listDocuments(ctx, actor, id),
    voices: ctx.db.all<{ id: string; label: string }>(
      'SELECT id, label FROM voice_profiles ORDER BY id',
    ),
    connectors: connectors.connectorStatus(ctx, actor.orgId),
    ...extra,
  };
}

// ---------------------------------------------------------------- routes

export function registerPages(r: Router): void {
  r.get('/', (_ctx, req) => redirect(req.auth ? '/app' : '/login'));

  // ---- auth
  r.get('/login', (_ctx, req) =>
    req.auth?.orgId
      ? redirect('/app')
      : html(
          loginPage(req.csrfToken, {
            notice: req.query.get('notice'),
            next: req.query.get('next') ?? '',
          }),
        ),
  );
  r.post('/login', async (ctx, req) => {
    const email = str(req.body.email);
    const s = await authSvc.login(ctx, email, str(req.body.password));
    if (!s)
      return html(
        loginPage(req.csrfToken, { email, error: 'Email or password is incorrect.' }),
        401,
      );
    if (req.auth) authSvc.logout(ctx, req.auth.sessionId);
    return redirect(safeNext(str(req.body.next)), {
      'set-cookie': [
        cookie(ctx, SESSION_COOKIE, s.token, 60 * 60 * 12),
        cookie(ctx, PRE_COOKIE, '', 0),
      ],
    });
  });
  r.get('/signup', (_ctx, req) => html(signupPage(req.csrfToken, {})));
  r.post('/signup', async (ctx, req) => {
    const values = { name: str(req.body.name), email: str(req.body.email) };
    const res = await withForm(() =>
      authSvc.signup(ctx, { ...values, password: str(req.body.password) }),
    );
    if (!res.ok)
      return html(
        signupPage(req.csrfToken, { values, fields: res.error.fields, message: res.error.message }),
        400,
      );
    return redirect('/login?notice=signup');
  });
  r.get('/forgot-password', (_ctx, req) => html(forgotPage(req.csrfToken)));
  r.post('/forgot-password', (ctx, req) => {
    authSvc.requestPasswordReset(ctx, str(req.body.email)); // token intentionally not exposed (no email provider)
    return redirect('/login?notice=reset_requested');
  });
  r.get('/reset-password', (_ctx, req) =>
    html(resetPage(req.csrfToken, req.query.get('token') ?? '')),
  );
  r.post('/reset-password', async (ctx, req) => {
    const res = await withForm(() =>
      authSvc.resetPassword(ctx, str(req.body.token), str(req.body.password)),
    );
    if (!res.ok)
      return html(
        resetPage(
          req.csrfToken,
          str(req.body.token),
          res.error.fields?.password ?? res.error.message,
        ),
        400,
      );
    if (!res.value)
      return html(
        resetPage(
          req.csrfToken,
          '',
          'This reset link is invalid or has expired. Request a new one.',
        ),
        400,
      );
    return redirect('/login?notice=reset_done');
  });
  r.get('/auth/callback', (_ctx, req) =>
    redirect(
      req.auth ? (req.auth.orgId ? '/app' : '/onboarding') : '/login?notice=session_expired',
    ),
  );
  r.post('/logout', (ctx, req) => {
    if (req.auth) authSvc.logout(ctx, req.auth.sessionId);
    return redirect('/login?notice=signed_out', {
      'set-cookie': cookie(ctx, SESSION_COOKIE, '', 0),
      'clear-site-data': '"cache"',
    });
  });
  r.get('/invite', (_ctx, req) =>
    html(invitePage(req.csrfToken, req.query.get('token') ?? '', !!req.auth)),
  );
  r.post('/invite', (ctx, req) => {
    if (!req.auth) return redirect('/login?notice=invite_login');
    const orgId = orgs.acceptInvitation(ctx, req.auth.userId, str(req.body.token));
    if (!orgId)
      return html(
        invitePage(
          req.csrfToken,
          '',
          true,
          'This invitation is invalid, expired, already used, or for a different email.',
        ),
        400,
      );
    authSvc.switchOrg(ctx, req.auth.sessionId, req.auth.userId, orgId);
    return redirect('/app');
  });

  // ---- onboarding
  r.get('/onboarding', (ctx, req) => {
    if (!req.auth) return redirect('/login');
    if (req.auth.orgId) return redirect('/app');
    return html(
      onboardingPage(req.csrfToken, {
        name: req.auth.name,
        values: orgs.getOnboardingProgress(ctx, req.auth.userId),
        creationKey: newId(),
      }),
    );
  });
  r.post('/onboarding', (ctx, req) => {
    if (!req.auth) return redirect('/login');
    const b = req.body;
    const values = {
      orgName: str(b.orgName),
      businessType: str(b.businessType),
      country: 'IN',
      timezone: str(b.timezone),
      acceptTerms: str(b.acceptTerms) === 'on',
      creationKey: str(b.creationKey),
    };
    if (str(b.action) === 'save') {
      orgs.saveOnboardingProgress(ctx, req.auth.userId, 'workspace', values);
      return html(
        onboardingPage(req.csrfToken, {
          name: req.auth.name,
          values,
          creationKey: values.creationKey || newId(),
          message: undefined,
        }).replace(
          '<form',
          `${alertBox('success', 'Progress saved. You can come back to finish later.').value}<form`,
        ),
      );
    }
    try {
      const { orgId } = orgs.createOrganization(ctx, req.auth.userId, values);
      authSvc.switchOrg(ctx, req.auth.sessionId, req.auth.userId, orgId);
      return redirect('/app?notice=saved');
    } catch (e) {
      if (e instanceof AppError && e.status === 400)
        return html(
          onboardingPage(req.csrfToken, {
            name: req.auth.name,
            values,
            fields: e.fields,
            message: e.message,
            creationKey: values.creationKey,
          }),
          400,
        );
      throw e;
    }
  });
  r.post('/app/switch-workspace', (ctx, req) => {
    if (!req.auth) return redirect('/login');
    if (!authSvc.switchOrg(ctx, req.auth.sessionId, req.auth.userId, str(req.body.orgId)))
      throw new AppError(404, 'not_found', 'Not found.');
    return redirect('/app');
  });

  // ---- dashboard & search
  r.get(
    '/app',
    (ctx, req) =>
      guard(req) ??
      page(
        ctx,
        req,
        'Dashboard',
        'dashboard',
        dashboardPage(dashboard(ctx, actorOf(req)), noticeOf(req)),
      ),
  );
  r.get(
    '/app/search',
    (ctx, req) =>
      guard(req) ??
      page(
        ctx,
        req,
        'Search',
        '',
        searchPage(req.query.get('q') ?? '', search(ctx, actorOf(req), req.query.get('q') ?? '')),
      ),
  );

  // ---- agents
  r.get('/app/agents', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const f = { q: req.query.get('q') ?? undefined, status: req.query.get('status') ?? undefined };
    return page(
      ctx,
      req,
      'Agents',
      'agents',
      agentListPage(
        agents.listAgents(ctx, actorOf(req), f),
        f,
        can(req.auth!.role!, 'agent.edit'),
        noticeOf(req),
      ),
    );
  });
  r.get('/app/agents/new', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    if (!can(req.auth!.role!, 'agent.edit'))
      throw new AppError(403, 'forbidden', 'Your role cannot create agents.');
    return page(
      ctx,
      req,
      'New agent',
      'agents',
      newAgentPage(req.csrfToken, req.auth!.orgName ?? '', {}),
    );
  });
  r.post('/app/agents/new', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const b = req.body;
    const locales = Array.isArray(b.locales)
      ? b.locales.map(String)
      : b.locales
        ? [String(b.locales)]
        : [];
    const values = {
      name: str(b.name),
      purpose: str(b.purpose),
      businessName: str(b.businessName),
      locales,
    };
    const res = await withForm(() => agents.createAgent(ctx, actorOf(req), values));
    if (!res.ok)
      return page(
        ctx,
        req,
        'New agent',
        'agents',
        newAgentPage(
          req.csrfToken,
          req.auth!.orgName ?? '',
          values,
          res.error.fields,
          res.error.message,
        ),
        { status: 400 },
      );
    const brief = str(req.body.brief).trim();
    if (brief.length >= 6) {
      const t = await withForm(() => teachSvc.teach(ctx, actorOf(req), res.value.id, brief));
      if (t.ok) {
        teachSvc.applyTeachDraft(ctx, actorOf(req), res.value.id, t.value.id, {
          facts: t.value.proposal.facts.map((f) => f.id),
          rules: t.value.proposal.rules.map((x) => x.id),
        });
        return redirect(
          `/app/agents/${res.value.id}/build?tab=knowledge&notice=created&msg=${encodeURIComponent(`${t.value.proposal.facts.length} fact(s) and ${t.value.proposal.rules.length} rule(s) were drafted from your brief. Review and approve them below.`)}`,
        );
      }
    }
    return redirect(`/app/agents/${res.value.id}/build?tab=knowledge&notice=created`);
  });
  r.get('/app/agents/:id/build', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const tab = (BUILD_TABS as readonly string[]).includes(req.query.get('tab') ?? '')
      ? (req.query.get('tab') as BuildTab)
      : 'identity';
    const preview =
      req.query.get('publish') === 'preview' && can(req.auth!.role!, 'agent.publish')
        ? agents.publishPreview(ctx, actorOf(req), req.params.id)
        : null;
    const d = buildData(ctx, req, req.params.id, tab, { preview });
    return page(ctx, req, `${d.agent.name} · Builder`, 'agents', buildPage(d));
  });
  r.post('/app/agents/:id/build', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const id = req.params.id;
    const actor = actorOf(req);
    const tab = (BUILD_TABS as readonly string[]).includes(req.query.get('tab') ?? '')
      ? (req.query.get('tab') as BuildTab)
      : 'identity';
    const action = str(req.body.action) || 'save';
    const current = agents.getAgent(ctx, actor, id);
    if (action === 'preview_publish' && !can(actor.role, 'agent.edit'))
      return redirect(`/app/agents/${id}/build?tab=${tab}&publish=preview#publish`);
    let draft = mergeTab(current.draft, tab, req.body);
    draft = applyRowAction(draft, action);
    const name = tab === 'identity' ? str(req.body.name) : undefined;
    const res = await withForm(() =>
      agents.saveDraft(ctx, actor, id, draft, Number(str(req.body.revision)), name),
    );
    if (!res.ok) {
      if (req.wantsJson) throw res.error;
      const d = buildData(ctx, req, id, tab, {
        fields: res.error.fields,
        message: res.error.message,
      });
      d.draft = draft; // preserve unsaved input
      if (name !== undefined) d.agent = { ...d.agent, name: name || d.agent.name };
      return page(ctx, req, `${current.name} · Builder`, 'agents', buildPage(d), {
        status: res.error.status,
      });
    }
    if (req.wantsJson)
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ revision: res.value.revision }),
      };
    if (action === 'validate') {
      agents.validateAgent(ctx, actor, id);
      return redirect(`/app/agents/${id}/build?tab=${tab}&notice=validated`);
    }
    if (action === 'preview_publish')
      return redirect(`/app/agents/${id}/build?tab=${tab}&publish=preview#publish`);
    return redirect(
      `/app/agents/${id}/build?tab=${tab}&notice=draft_saved${action.includes(':') || action.startsWith('add_') ? `#main` : ''}`,
    );
  });
  r.post('/app/agents/:id/publish', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const res = await withForm(() =>
      agents.publish(ctx, actorOf(req), req.params.id, {
        confirm: true,
        previewToken: req.body.previewToken,
        note: req.body.note,
      }),
    );
    if (!res.ok) {
      const d = buildData(ctx, req, req.params.id, 'identity', { message: res.error.message });
      return page(ctx, req, 'Publish', 'agents', buildPage(d), { status: res.error.status });
    }
    return redirect(`/app/agents/${req.params.id}/build?notice=published`);
  });
  r.post('/app/agents/:id/pause', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const paused = str(req.body.paused) === '1';
    agents.setPaused(ctx, actorOf(req), req.params.id, paused);
    return redirect(
      `/app/agents/${req.params.id}/build?tab=settings&notice=${paused ? 'paused' : 'resumed'}`,
    );
  });
  r.post('/app/agents/:id/clone', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const a = agents.cloneAgent(ctx, actorOf(req), req.params.id);
    return redirect(`/app/agents/${a.id}/build?notice=cloned`);
  });
  r.post('/app/agents/:id/archive', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const res = await withForm(() =>
      agents.archive(ctx, actorOf(req), req.params.id, str(req.body.confirmName)),
    );
    if (!res.ok)
      return page(
        ctx,
        req,
        'Builder',
        'agents',
        buildPage(
          buildData(ctx, req, req.params.id, 'settings', {
            fields: res.error.fields,
            message: res.error.message,
          }),
        ),
        { status: 400 },
      );
    return redirect(`/app/agents/${req.params.id}/build?tab=settings&notice=archived`);
  });
  r.post('/app/agents/:id/knowledge', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const res = await withForm(() =>
      knowledge.uploadDocument(
        ctx,
        actorOf(req),
        req.params.id,
        str(req.body.filename),
        Buffer.from(str(req.body.content), 'utf8'),
      ),
    );
    if (!res.ok)
      return page(
        ctx,
        req,
        'Builder',
        'agents',
        buildPage(
          buildData(ctx, req, req.params.id, 'knowledge', {
            fields: res.error.fields,
            message: res.error.message,
          }),
        ),
        { status: 400 },
      );
    return redirect(`/app/agents/${req.params.id}/build?tab=knowledge&notice=uploaded`);
  });
  r.post('/app/agents/:id/knowledge/:doc', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    if (str(req.body.action) === 'remove') {
      knowledge.removeDocument(ctx, actorOf(req), req.params.id, req.params.doc);
      return redirect(`/app/agents/${req.params.id}/build?tab=knowledge&notice=doc_removed`);
    }
    knowledge.reindexDocument(ctx, actorOf(req), req.params.id, req.params.doc);
    return redirect(`/app/agents/${req.params.id}/build?tab=knowledge&notice=reindex`);
  });

  r.post('/app/agents/:id/teach', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const res = await withForm(() =>
      teachSvc.teach(ctx, actorOf(req), req.params.id, str(req.body.text)),
    );
    if (!res.ok)
      return page(
        ctx,
        req,
        'Builder',
        'agents',
        buildPage(
          buildData(ctx, req, req.params.id, 'knowledge', {
            fields: res.error.fields,
            message: res.error.message,
          }),
        ),
        { status: 400 },
      );
    return page(
      ctx,
      req,
      'Builder',
      'agents',
      buildPage(buildData(ctx, req, req.params.id, 'knowledge', { teach: res.value })),
    );
  });
  r.post('/app/agents/:id/teach/:tid/apply', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const sel = (v: unknown) =>
      Array.isArray(v) ? v.map(String) : typeof v === 'string' ? [v] : [];
    const out = teachSvc.applyTeachDraft(ctx, actorOf(req), req.params.id, req.params.tid, {
      facts: sel(req.body.facts),
      rules: sel(req.body.rules),
    });
    return redirect(
      `/app/agents/${req.params.id}/build?tab=knowledge&notice=draft_saved&msg=${encodeURIComponent(`${out.added} item(s) added as drafts. Approve them to deploy.`)}`,
    );
  });

  // ---- rehearse
  r.get('/app/agents/:id/rehearse', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const actor = actorOf(req);
    const agent = agents.getAgent(ctx, actor, req.params.id);
    const sid = req.query.get('session');
    const session = sid ? reh.getRehearsal(ctx, actor, sid) : null;
    if (session && session.agent_id !== agent.id)
      throw new AppError(404, 'not_found', 'Not found.');
    return page(
      ctx,
      req,
      `${agent.name} · Rehearse`,
      'agents',
      rehearsePage({
        agent,
        csrf: req.csrfToken,
        canRun: can(actor.role, 'rehearsal.run'),
        session,
        sessions: reh.listRehearsals(ctx, actor, agent.id),
        versions: agents
          .listVersions(ctx, actor, agent.id)
          .map((v) => ({ id: v.id, version_number: v.version_number })),
        selectedTurn: req.query.get('turn') ? Number(req.query.get('turn')) : null,
        evaluation: reh.latestEvaluation(ctx, actor, agent.id),
        notice: noticeOf(req),
        error: req.query.get('error') ?? undefined,
      }),
    );
  });
  r.post('/app/agents/:id/rehearse/start', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const res = await withForm(() =>
      reh.createRehearsal(ctx, actorOf(req), req.params.id, {
        source: str(req.body.source),
        versionId: str(req.body.versionId) || undefined,
        channel: str(req.body.channel),
        scenario: str(req.body.scenario),
      }),
    );
    if (!res.ok)
      return redirect(
        `/app/agents/${req.params.id}/rehearse?error=${encodeURIComponent(res.error.message)}`,
      );
    return redirect(`/app/agents/${req.params.id}/rehearse?session=${res.value}`);
  });
  r.post('/app/agents/:id/rehearse/:sid/turn', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const text = str(req.body.sample) || str(req.body.text);
    const res = await withForm(() =>
      reh.rehearsalTurn(ctx, actorOf(req), req.params.sid, {
        text,
        interrupted: str(req.body.interrupted) === 'on',
      }),
    );
    if (!res.ok)
      return redirect(
        `/app/agents/${req.params.id}/rehearse?session=${req.params.sid}&error=${encodeURIComponent(res.error.message)}`,
      );
    return redirect(`/app/agents/${req.params.id}/rehearse?session=${req.params.sid}`);
  });
  r.post('/app/agents/:id/evaluate', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    await reh.runEvaluation(ctx, actorOf(req), req.params.id);
    return redirect(`/app/agents/${req.params.id}/rehearse?notice=evaluated`);
  });

  // ---- history
  r.get('/app/agents/:id/history', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const actor = actorOf(req);
    const agent = agents.getAgent(ctx, actor, req.params.id);
    const cmp = req.query.get('compare');
    let compare = null;
    if (cmp) {
      const v = agents.getVersion(ctx, actor.orgId, agent.id, cmp);
      const snap = json<AgentDraft>(v.snapshot_json, {} as AgentDraft);
      compare = {
        version: v,
        changes: agents.diff(snap, agents.snapshotFromDraft(agent.draft)),
        facts: snap.facts.map((f) => ({ question: f.question, answer: f.answer })),
        rules: snap.rules.map((x) => x.text),
      };
    }
    const rb = req.query.get('rollback');
    let rollback = null;
    if (rb && can(actor.role, 'agent.publish')) {
      const res = await_safe(() => agents.rollbackPreview(ctx, actor, agent.id, rb));
      if (res) rollback = { versionId: rb, ...res };
    }
    return page(
      ctx,
      req,
      `${agent.name} · History`,
      'agents',
      historyPage({
        agent,
        csrf: req.csrfToken,
        canPublish: can(actor.role, 'agent.publish'),
        canEdit: can(actor.role, 'agent.edit'),
        versions: agents.listVersions(ctx, actor, agent.id),
        deployments: agents.listDeployments(ctx, actor, agent.id),
        compare,
        rollback,
        audit: listAudit(ctx, actor.orgId, 30, agent.id),
        notice: noticeOf(req),
      }),
    );
  });
  r.post('/app/agents/:id/rollback', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const res = await withForm(() =>
      agents.rollback(ctx, actorOf(req), req.params.id, str(req.body.versionId), {
        confirm: true,
        previewToken: req.body.previewToken,
        reason: req.body.reason,
      }),
    );
    if (!res.ok)
      return redirect(
        `/app/agents/${req.params.id}/history?notice=saved&msg=${encodeURIComponent('Not rolled back: ' + res.error.message)}`,
      );
    return redirect(`/app/agents/${req.params.id}/history?notice=rolled_back`);
  });
  r.post('/app/agents/:id/restore', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    agents.restoreToDraft(ctx, actorOf(req), req.params.id, str(req.body.versionId));
    return redirect(`/app/agents/${req.params.id}/build?notice=restored`);
  });

  // ---- inbound
  const inboundData = (
    ctx: Ctx,
    req: Req,
    extra: Partial<Parameters<typeof inboundPage>[0]> = {},
  ) => {
    const actor = actorOf(req);
    const st = inbound.inboundStatus(ctx, actor.orgId);
    const routes = inbound.listRoutes(ctx, actor.orgId);
    const route = routes[0];
    const v = route ? agents.activeVersion(ctx, actor.orgId, route.agent_id) : null;
    const org = orgs.getOrg(ctx, actor.orgId);
    const tab = (
      ['overview', 'calls', 'messages', 'missed'].includes(req.query.get('tab') ?? '')
        ? req.query.get('tab')
        : 'overview'
    ) as 'overview';
    return {
      tab,
      csrf: req.csrfToken,
      canManage: can(actor.role, 'routes.manage'),
      canSimulate: can(actor.role, 'calls.simulate'),
      status: st,
      numbers: inbound.listNumbers(ctx, actor.orgId),
      routes,
      agents: agents.listAgents(ctx, actor).map((a) => ({ id: a.id, name: a.name })),
      calls: conv.listConversations(ctx, actor, { direction: 'inbound', limit: 100 }).rows,
      callbacks: conv.listCallbacks(ctx, actor),
      hoursText: hoursToText(org.businessHours),
      maxCostPaise: v
        ? billing.maxCallCost(
            ctx,
            actor.orgId,
            'inbound',
            json<AgentDraft>(v.snapshot_json, {} as AgentDraft).settings.maxDurationSec,
          )
        : null,
      sim: null,
      notice: noticeOf(req),
      ...extra,
    };
  };
  r.get(
    '/app/calling/inbound',
    (ctx, req) =>
      guard(req) ?? page(ctx, req, 'Inbound', 'inbound', inboundPage(inboundData(ctx, req))),
  );
  r.post('/app/calling/inbound/numbers', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    inbound.addSimulatedNumber(ctx, actorOf(req), str(req.body.label));
    return redirect('/app/calling/inbound?notice=number_added');
  });
  r.post('/app/calling/inbound/routes', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const b = req.body;
    const res = await withForm(() =>
      inbound.upsertRoute(ctx, actorOf(req), {
        phoneNumberId: str(b.phoneNumberId),
        agentId: str(b.agentId),
        enabled: str(b.enabled) === 'on',
        respectBusinessHours: str(b.respectBusinessHours) === 'on',
        fallback: str(b.fallback),
        maxConcurrent: str(b.maxConcurrent),
      }),
    );
    if (!res.ok)
      return page(
        ctx,
        req,
        'Inbound',
        'inbound',
        inboundPage(inboundData(ctx, req, { error: res.error.message })),
        { status: 400 },
      );
    return redirect('/app/calling/inbound?notice=route_saved');
  });
  r.post('/app/calling/inbound/simulate', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const b = req.body;
    const res = await withForm(() =>
      inbound.simulateInboundCall(ctx, actorOf(req), {
        routeId: str(b.routeId),
        delivery: str(b.delivery),
        language: str(b.language),
        calendarScenario: str(b.calendarScenario),
        script: str(b.script),
      }),
    );
    if (!res.ok)
      return page(
        ctx,
        req,
        'Inbound',
        'inbound',
        inboundPage(inboundData(ctx, req, { error: res.error.message })),
        { status: res.error.status },
      );
    return page(
      ctx,
      req,
      'Inbound',
      'inbound',
      inboundPage(inboundData(ctx, req, { sim: res.value })),
    );
  });
  r.post('/app/callbacks/:id', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    conv.closeCallback(
      ctx,
      actorOf(req),
      req.params.id,
      str(req.body.status) === 'canceled' ? 'canceled' : 'done',
    );
    return redirect('/app/calling/inbound?tab=messages&notice=saved');
  });

  // ---- instant
  const instantData = (
    ctx: Ctx,
    req: Req,
    extra: Partial<Parameters<typeof instantPage>[0]> = {},
  ) => {
    const actor = actorOf(req);
    const list = agents.listAgents(ctx, actor).map((a) => {
      const v = agents.activeVersion(ctx, actor.orgId, a.id);
      return {
        id: a.id,
        name: a.name,
        instant: v ? !!json<AgentDraft>(v.snapshot_json, {} as AgentDraft).modes.instant : false,
        live: a.lifecycle === 'active',
      };
    });
    const first = list.find((a) => a.instant && a.live);
    const v = first ? agents.activeVersion(ctx, actor.orgId, first.id) : null;
    const tab = (
      ['activity', 'analytics', 'queue', 'sources'].includes(req.query.get('tab') ?? '')
        ? req.query.get('tab')
        : 'activity'
    ) as 'activity';
    const filter = req.query.get('status') ?? 'all';
    return {
      tab,
      csrf: req.csrfToken,
      canManage: can(actor.role, 'sources.manage'),
      canOperate: can(actor.role, 'calls.manage_jobs'),
      agents: list,
      sources: instant.listSources(ctx, actor.orgId),
      events: instant.listSourceEvents(ctx, actor.orgId),
      jobs: instant.listCallJobs(ctx, actor, filter),
      metrics: computeMetrics(ctx, actor, { direction: 'outbound' }),
      newSecret: null,
      lastResult: null,
      publicBaseUrl: ctx.config.publicBaseUrl,
      maxCostPaise: v
        ? billing.maxCallCost(
            ctx,
            actor.orgId,
            'outbound',
            json<AgentDraft>(v.snapshot_json, {} as AgentDraft).settings.maxDurationSec,
          )
        : null,
      notice: noticeOf(req),
      idempotencyKey: newId(),
      queueFilter: filter,
      ...extra,
    };
  };
  r.get(
    '/app/calling/instant',
    (ctx, req) =>
      guard(req) ?? page(ctx, req, 'Instant', 'instant', instantPage(instantData(ctx, req))),
  );
  r.post('/app/calling/instant/add', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const b = req.body;
    const res = await withForm(() =>
      instant.createManualCallJob(ctx, actorOf(req), {
        agentId: str(b.agentId),
        name: str(b.name),
        phone: str(b.phone),
        consentConfirmed: str(b.consentConfirmed) === 'on',
        consentText: str(b.consentText),
        idempotencyKey: str(b.idempotencyKey),
      }),
    );
    if (!res.ok)
      return page(
        ctx,
        req,
        'Instant',
        'instant',
        instantPage(
          instantData(ctx, req, {
            error: `${res.error.message} ${Object.values(res.error.fields ?? {}).join(' ')}`,
          }),
        ),
        { status: 400 },
      );
    return page(
      ctx,
      req,
      'Instant',
      'instant',
      instantPage(instantData(ctx, req, { lastResult: res.value })),
    );
  });
  r.post('/app/calling/instant/sources', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const res = await withForm(() =>
      instant.createLeadSource(ctx, actorOf(req), {
        name: str(req.body.name),
        agentId: str(req.body.agentId),
      }),
    );
    if (!res.ok)
      return page(
        ctx,
        req,
        'Instant',
        'instant',
        instantPage(instantData(ctx, req, { error: res.error.message })),
        { status: 400 },
      );
    req.query.set('tab', 'sources');
    return page(
      ctx,
      req,
      'Instant',
      'instant',
      instantPage(
        instantData(ctx, req, { newSecret: { sourceId: res.value.id, secret: res.value.secret } }),
      ),
    );
  });
  r.post('/app/calling/instant/sources/:id/test', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const out = instant.sendSourceTestEvent(ctx, actorOf(req), req.params.id, {
      name: str(req.body.name),
      phone: str(req.body.phone),
      consent: str(req.body.consent) === 'on',
      eventId: str(req.body.eventId) || undefined,
    });
    const b = out.body as {
      duplicate?: boolean;
      result?: string;
      reason?: string | null;
      job_id?: string | null;
      run_at?: string | null;
    };
    req.query.set('tab', 'activity');
    return page(
      ctx,
      req,
      'Instant',
      'instant',
      instantPage(
        instantData(ctx, req, {
          lastResult: {
            result: b.duplicate ? 'duplicate' : String(b.result),
            reason: b.reason ?? null,
            jobId: b.job_id ?? null,
            runAt: b.run_at ?? null,
          },
        }),
      ),
    );
  });
  r.post('/app/calling/instant/sources/:id/status', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    instant.setSourceStatus(
      ctx,
      actorOf(req),
      req.params.id,
      str(req.body.status) === 'paused' ? 'paused' : 'active',
    );
    return redirect('/app/calling/instant?tab=sources&notice=saved');
  });
  r.post('/app/calling/instant/sources/:id/rotate', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const { secret } = instant.rotateSourceSecret(ctx, actorOf(req), req.params.id);
    req.query.set('tab', 'sources');
    return page(
      ctx,
      req,
      'Instant',
      'instant',
      instantPage(instantData(ctx, req, { newSecret: { sourceId: req.params.id, secret } })),
    );
  });
  r.post('/app/calling/instant/jobs/:id', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const action = str(req.body.action);
    const res = await withForm(() =>
      action === 'retry'
        ? instant.retryCallJob(ctx, actorOf(req), req.params.id)
        : instant.cancelCallJob(ctx, actorOf(req), req.params.id),
    );
    if (!res.ok) {
      req.query.set('tab', 'queue');
      return page(
        ctx,
        req,
        'Instant',
        'instant',
        instantPage(instantData(ctx, req, { error: res.error.message })),
        { status: res.error.status },
      );
    }
    return redirect(
      `/app/calling/instant?tab=queue&notice=${action === 'retry' ? 'job_retry' : 'job_canceled'}`,
    );
  });

  // ---- results
  r.get('/app/results/conversations', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const actor = actorOf(req);
    const f = query(req);
    const list = conv.listConversations(ctx, actor, f);
    const open = f.open ? conv.getConversation(ctx, actor, f.open) : null;
    return page(
      ctx,
      req,
      'Conversations',
      'conversations',
      conversationsPage({
        rows: list.rows,
        nextCursor: list.nextCursor,
        filters: f,
        agents: agents
          .listAgents(ctx, actor, { status: 'all' })
          .map((a) => ({ id: a.id, name: a.name })),
        csrf: req.csrfToken,
        canExport: can(actor.role, 'exports.create'),
        exportLink: null,
        notice: noticeOf(req),
      }),
      { drawer: open ? conversationDrawer(open, f, f.dtab ?? 'transcript') : undefined },
    );
  });
  r.post('/app/results/conversations/export', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const actor = actorOf(req);
    const f = query(req);
    const e = exportsSvc.createExport(ctx, actor, 'conversations', f);
    const list = conv.listConversations(ctx, actor, f);
    return page(
      ctx,
      req,
      'Conversations',
      'conversations',
      conversationsPage({
        rows: list.rows,
        nextCursor: list.nextCursor,
        filters: f,
        agents: agents
          .listAgents(ctx, actor, { status: 'all' })
          .map((a) => ({ id: a.id, name: a.name })),
        csrf: req.csrfToken,
        canExport: true,
        exportLink: { id: e.id, token: e.token, rows: e.rows },
        notice: h``,
      }),
    );
  });
  const leadsData = (ctx: Ctx, req: Req, extra: Partial<Parameters<typeof leadsPage>[0]> = {}) => {
    const actor = actorOf(req);
    const f = query(req);
    const all = leadsSvc.listLeads(ctx, actor, {});
    const view = (['list', 'pipeline', 'cards'].includes(f.view ?? '') ? f.view : 'list') as 'list';
    return {
      summary: {
        total: all.length,
        qualified: all.filter((l) => l.status === 'qualified').length,
        pendingCallbacks: ctx.db.get<{ n: number }>(
          "SELECT COUNT(*) n FROM callback_tasks WHERE org_id = ? AND status = 'open'",
          actor.orgId,
        )!.n,
      },
      view,
      rows: leadsSvc.listLeads(ctx, actor, f),
      filters: f,
      open: f.open ? leadsSvc.getLead(ctx, actor, f.open) : null,
      csrf: req.csrfToken,
      canReview: can(actor.role, 'leads.review'),
      canExport: can(actor.role, 'exports.create'),
      exportLink: null,
      notice: noticeOf(req),
      ...extra,
    };
  };
  r.get('/app/results/leads', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const d = leadsData(ctx, req);
    return page(ctx, req, 'Leads', 'leads', leadsPage(d), {
      drawer: d.open ? leadDrawer(d) : undefined,
    });
  });
  r.post('/app/results/leads/export', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const e = exportsSvc.createExport(ctx, actorOf(req), 'leads', query(req));
    return page(
      ctx,
      req,
      'Leads',
      'leads',
      leadsPage(leadsData(ctx, req, { exportLink: { id: e.id, token: e.token, rows: e.rows } })),
    );
  });
  r.post('/app/results/leads/:id/review', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const res = await withForm(() =>
      leadsSvc.reviewLeadOutcome(ctx, actorOf(req), req.params.id, {
        status: str(req.body.status),
        reason: str(req.body.reason),
        notes: str(req.body.notes) || undefined,
      }),
    );
    if (!res.ok) {
      req.query.set('open', req.params.id);
      const d = leadsData(ctx, req, {
        error: { message: res.error.message, fields: res.error.fields },
      });
      return page(ctx, req, 'Leads', 'leads', leadsPage(d), { drawer: leadDrawer(d), status: 400 });
    }
    return redirect(`/app/results/leads?open=${req.params.id}&notice=reviewed`);
  });
  r.post('/app/results/leads/:id/callback', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const actor = actorOf(req);
    const lead = leadsSvc.getLead(ctx, actor, req.params.id);
    const phone = ctx.db.get<{ phone_e164: string }>(
      'SELECT phone_e164 FROM contacts WHERE org_id = ? AND id = ?',
      actor.orgId,
      lead.contact_id,
    )!.phone_e164;
    ctx.db.run(
      "INSERT INTO callback_tasks (id, org_id, lead_id, phone_e164, reason, status, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)",
      newId(),
      actor.orgId,
      lead.id,
      phone,
      str(req.body.reason).slice(0, 200) || 'Follow up',
      nowIso(ctx),
    );
    return redirect(`/app/results/leads?open=${lead.id}&notice=callback`);
  });
  r.post('/app/results/leads/:id/revoke-consent', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const actor = actorOf(req);
    const lead = leadsSvc.getLead(ctx, actor, req.params.id);
    consent.revokeConsent(
      ctx,
      actor,
      lead.contact_id,
      str(req.body.reason) || 'Revoked by operator',
    );
    return redirect(`/app/results/leads?open=${lead.id}&notice=consent_revoked`);
  });
  r.get('/app/results/performance', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const actor = actorOf(req);
    const f = query(req);
    if (f.range === '7' || f.range === '30') {
      const now = ctx.clock.now();
      f.from = new Date(now.getTime() - (Number(f.range) - 1) * 86400000)
        .toISOString()
        .slice(0, 10);
      f.to = now.toISOString().slice(0, 10);
    }
    return page(
      ctx,
      req,
      'Performance',
      'performance',
      performancePage(
        computeMetrics(ctx, actor, f),
        f,
        agents.listAgents(ctx, actor, { status: 'all' }).map((a) => ({ id: a.id, name: a.name })),
      ),
    );
  });

  // ---- billing
  const billingData = (ctx: Ctx, req: Req, error?: string, fields?: Record<string, string>) => {
    const actor = actorOf(req);
    return {
      spent24h: account.spentLast24h(ctx, actor.orgId),
      byAgent: account.spendByAgent(ctx, actor.orgId),
      profile: account.getBillingProfile(ctx, actor.orgId),
      fields,
      balance: billing.balance(ctx, actor.orgId),
      ledger: billing.ledger(ctx, actor.orgId),
      rate: billing.rateFor(ctx, actor.orgId),
      usage: billing.usageSummary(ctx, actor.orgId),
      settings: orgs.getOrg(ctx, actor.orgId),
      canManage: can(actor.role, 'billing.manage'),
      csrf: req.csrfToken,
      notice: noticeOf(req),
      error,
    };
  };
  r.get(
    '/app/billing',
    (ctx, req) =>
      guard(req) ?? page(ctx, req, 'Billing', 'billing', billingPage(billingData(ctx, req))),
  );
  r.post('/app/billing/adjust', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const amount = Number(str(req.body.amountPaise));
    const res = await withForm(() => {
      if (!Number.isSafeInteger(amount) || amount === 0)
        throw new AppError(
          400,
          'validation_failed',
          'Amount must be a non-zero whole number of paise.',
        );
      return billing.addAdjustment(ctx, actorOf(req), amount, str(req.body.reason));
    });
    if (!res.ok)
      return page(
        ctx,
        req,
        'Billing',
        'billing',
        billingPage(billingData(ctx, req, res.error.message)),
        { status: 400 },
      );
    return redirect('/app/billing?notice=adjusted');
  });

  // ---- settings
  const settingsData = (ctx: Ctx, req: Req, extra: Partial<SettingsData> = {}): SettingsData => {
    const actor = actorOf(req);
    const tabs = [
      'profile',
      'organization',
      'preferences',
      'members',
      'compliance',
      'callers',
      'credentials',
      'connections',
      'audit',
    ];
    const tab = (
      tabs.includes(req.query.get('tab') ?? '') ? req.query.get('tab') : 'organization'
    ) as SettingsData['tab'];
    const s = orgs.getOrg(ctx, actor.orgId);
    return {
      tab,
      csrf: req.csrfToken,
      profile: { name: req.auth!.name, email: req.auth!.email, role: actor.role },
      settings: s,
      hoursText: hoursToText(s.businessHours),
      members: orgs.listMembers(ctx, actor.orgId),
      invitations: can(actor.role, 'members.manage') ? orgs.listInvitations(ctx, actor.orgId) : [],
      newInvite: null,
      suppressions: consent.listSuppressions(ctx, actor.orgId),
      requests: can(actor.role, 'settings.manage')
        ? privacy.listComplianceRequests(ctx, actor)
        : [],
      deletionPreview: null,
      connections: connectors.listConnections(ctx, actor.orgId),
      rotatedSecret: null,
      audit: can(actor.role, 'audit.read') ? listAudit(ctx, actor.orgId, 100) : [],
      prefs: ctx.db.get<{
        caller_memory: number;
        default_locale: string;
        notify_new_results: number;
      }>(
        'SELECT caller_memory, default_locale, notify_new_results FROM org_settings WHERE org_id = ?',
        actor.orgId,
      )!,
      callers: account.rememberedCallers(ctx, actor),
      credentials: can(actor.role, 'credentials.manage')
        ? credentialsSvc.listCredentials(ctx, actor)
        : [],
      actions: can(actor.role, 'credentials.manage')
        ? credentialsSvc.listHttpActions(ctx, actor)
        : [],
      actionTest: null,
      bulkResult: null,
      can: {
        settings: can(actor.role, 'settings.manage'),
        members: can(actor.role, 'members.manage'),
        privacy: can(actor.role, 'privacy.request'),
        connectors: can(actor.role, 'connectors.manage'),
        audit: can(actor.role, 'audit.read'),
      },
      notice: noticeOf(req),
      ...extra,
    };
  };
  r.get(
    '/app/settings',
    (ctx, req) =>
      guard(req) ?? page(ctx, req, 'Settings', 'settings', settingsPage(settingsData(ctx, req))),
  );
  r.post('/app/settings/organization', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const b = req.body;
    req.query.set('tab', 'organization');
    const hours = hoursFromText(str(b.hours));
    const res = await withForm(() => {
      if (typeof hours === 'string')
        throw new AppError(400, 'validation_failed', 'Business hours need attention.', { hours });
      orgs.updateSettings(
        ctx,
        actorOf(req),
        {
          name: str(b.name),
          timezone: str(b.timezone),
          retentionDays: str(b.retentionDays),
          recordingPolicy: str(b.recordingPolicy),
          recentContactHours: str(b.recentContactHours),
          dailyOutboundCap: str(b.dailyOutboundCap),
          spendAlertPaise: str(b.spendAlertPaise),
          hardLimitPaise: str(b.hardLimitPaise),
        },
        hours,
      );
    });
    if (!res.ok) {
      const d = settingsData(ctx, req, { fields: res.error.fields, message: res.error.message });
      d.hoursText = str(b.hours);
      return page(ctx, req, 'Settings', 'settings', settingsPage(d), { status: 400 });
    }
    return redirect('/app/settings?tab=organization&notice=saved');
  });
  r.post('/app/settings/members/invite', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    req.query.set('tab', 'members');
    const res = await withForm(() =>
      orgs.createInvitation(ctx, actorOf(req), str(req.body.email), str(req.body.role)),
    );
    if (!res.ok)
      return page(
        ctx,
        req,
        'Settings',
        'settings',
        settingsPage(
          settingsData(ctx, req, { fields: res.error.fields, message: res.error.message }),
        ),
        { status: 400 },
      );
    return page(
      ctx,
      req,
      'Settings',
      'settings',
      settingsPage(
        settingsData(ctx, req, {
          newInvite: `${ctx.config.publicBaseUrl}/invite?token=${res.value.token}`,
        }),
      ),
    );
  });
  r.post('/app/settings/members/:userId/role', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    req.query.set('tab', 'members');
    const res = await withForm(() =>
      orgs.changeRole(ctx, actorOf(req), req.params.userId, str(req.body.role)),
    );
    if (!res.ok)
      return page(
        ctx,
        req,
        'Settings',
        'settings',
        settingsPage(settingsData(ctx, req, { message: res.error.message })),
        { status: res.error.status },
      );
    return redirect('/app/settings?tab=members&notice=role_changed');
  });
  r.post('/app/settings/dnc', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    req.query.set('tab', 'compliance');
    const res = await withForm(() =>
      consent.addSuppressionByUser(ctx, actorOf(req), str(req.body.phone), str(req.body.reason)),
    );
    if (!res.ok)
      return page(
        ctx,
        req,
        'Settings',
        'settings',
        settingsPage(
          settingsData(ctx, req, { fields: res.error.fields, message: res.error.message }),
        ),
        { status: 400 },
      );
    return redirect('/app/settings?tab=compliance&notice=dnc_added');
  });
  r.post('/app/settings/dnc/:id/remove', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    req.query.set('tab', 'compliance');
    const res = await withForm(() =>
      consent.removeSuppression(ctx, actorOf(req), req.params.id, str(req.body.reason)),
    );
    if (!res.ok)
      return page(
        ctx,
        req,
        'Settings',
        'settings',
        settingsPage(
          settingsData(ctx, req, { fields: res.error.fields, message: res.error.message }),
        ),
        { status: 400 },
      );
    return redirect('/app/settings?tab=compliance&notice=dnc_removed');
  });
  r.post('/app/settings/privacy/delete', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    req.query.set('tab', 'compliance');
    const b = req.body;
    const input = { subjectType: str(b.subjectType), subject: str(b.subject) };
    if (str(b.confirm) !== '1') {
      const res = await withForm(() => privacy.deletionPreview(ctx, actorOf(req), input));
      if (!res.ok)
        return page(
          ctx,
          req,
          'Settings',
          'settings',
          settingsPage(
            settingsData(ctx, req, { fields: res.error.fields, message: res.error.message }),
          ),
          { status: 400 },
        );
      return page(
        ctx,
        req,
        'Settings',
        'settings',
        settingsPage(settingsData(ctx, req, { deletionPreview: { ...res.value, ...input } })),
      );
    }
    const res = await withForm(() =>
      privacy.createDeletionRequest(ctx, actorOf(req), {
        ...input,
        confirm: true,
        previewToken: b.previewToken,
        ownerConfirmPhrase: str(b.ownerConfirmPhrase),
      }),
    );
    if (!res.ok)
      return page(
        ctx,
        req,
        'Settings',
        'settings',
        settingsPage(
          settingsData(ctx, req, { fields: res.error.fields, message: res.error.message }),
        ),
        { status: 400 },
      );
    return redirect('/app/settings?tab=compliance&notice=deletion_requested');
  });
  r.post('/app/settings/connections/:id/test', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const out = connectors.testConnection(ctx, actorOf(req), req.params.id);
    return redirect(
      `/app/settings?tab=connections&notice=connector_tested&msg=${encodeURIComponent(out.message)}`,
    );
  });
  r.post('/app/settings/connections/:id/toggle', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    connectors.setSimulatedConnector(
      ctx,
      actorOf(req),
      req.params.id,
      str(req.body.enabled) === '1',
    );
    return redirect('/app/settings?tab=connections&notice=saved');
  });
  r.post('/app/settings/connections/:id/rotate', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const { secret } = connectors.rotateSecret(ctx, actorOf(req), req.params.id);
    req.query.set('tab', 'connections');
    return page(
      ctx,
      req,
      'Settings',
      'settings',
      settingsPage(settingsData(ctx, req, { rotatedSecret: secret })),
    );
  });

  r.get('/app/billing/statement.csv', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    return {
      status: 200,
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': 'attachment; filename="codify-statement.csv"',
      },
      body: account.statementCsv(ctx, actorOf(req)),
    };
  });
  r.post('/app/billing/profile', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const b = req.body;
    const res = await withForm(() =>
      account.saveBillingProfile(ctx, actorOf(req), {
        legalName: str(b.legalName),
        stateCode: str(b.stateCode),
        gstin: str(b.gstin),
        address: str(b.address),
      }),
    );
    if (!res.ok)
      return page(
        ctx,
        req,
        'Billing',
        'billing',
        billingPage(billingData(ctx, req, res.error.message, res.error.fields)),
        { status: 400 },
      );
    return redirect('/app/billing?notice=saved');
  });
  const settingsForm = async (
    ctx: Ctx,
    req: Req,
    tab: string,
    fn: () => unknown,
    okNotice = 'saved',
  ) => {
    req.query.set('tab', tab);
    const res = await withForm(fn);
    if (!res.ok)
      return page(
        ctx,
        req,
        'Settings',
        'settings',
        settingsPage(
          settingsData(ctx, req, { fields: res.error.fields, message: res.error.message }),
        ),
        { status: 400 },
      );
    return redirect(`/app/settings?tab=${tab}&notice=${okNotice}`);
  };
  r.post('/app/settings/password', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    return settingsForm(ctx, req, 'profile', () =>
      account.changePassword(
        ctx,
        actorOf(req),
        req.auth!.sessionId,
        str(req.body.currentPassword),
        str(req.body.newPassword),
      ),
    );
  });
  r.post('/app/settings/preferences', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    return settingsForm(ctx, req, 'preferences', () =>
      account.updatePreferences(ctx, actorOf(req), {
        callerMemory: str(req.body.callerMemory) === 'on',
        defaultLocale: str(req.body.defaultLocale),
        notifyNewResults: str(req.body.notifyNewResults) === 'on',
      }),
    );
  });
  r.post('/app/settings/dnc/bulk', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    req.query.set('tab', 'compliance');
    const res = await withForm(() =>
      account.bulkAddSuppression(ctx, actorOf(req), str(req.body.numbers), str(req.body.reason)),
    );
    if (!res.ok)
      return page(
        ctx,
        req,
        'Settings',
        'settings',
        settingsPage(
          settingsData(ctx, req, { fields: res.error.fields, message: res.error.message }),
        ),
        { status: 400 },
      );
    return page(
      ctx,
      req,
      'Settings',
      'settings',
      settingsPage(settingsData(ctx, req, { bulkResult: res.value })),
    );
  });
  r.post('/app/settings/credentials', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    return settingsForm(ctx, req, 'credentials', () =>
      credentialsSvc.createCredential(ctx, actorOf(req), {
        name: str(req.body.name),
        secret: str(req.body.secret),
      }),
    );
  });
  r.post('/app/settings/credentials/:id/revoke', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    credentialsSvc.revokeCredential(ctx, actorOf(req), req.params.id);
    return redirect('/app/settings?tab=credentials&notice=saved');
  });
  r.post('/app/settings/actions', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const b = req.body;
    return settingsForm(ctx, req, 'credentials', () =>
      credentialsSvc.saveHttpAction(ctx, actorOf(req), {
        name: str(b.name),
        whenToUse: str(b.whenToUse),
        method: str(b.method),
        url: str(b.url),
        timeoutMs: str(b.timeoutMs),
        credentialId: str(b.credentialId) || undefined,
        query: [],
        headers: str(b.headerName) ? [{ name: str(b.headerName), value: str(b.headerValue) }] : [],
      }),
    );
  });
  r.post('/app/settings/actions/:id/test', async (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    req.query.set('tab', 'credentials');
    const out = await credentialsSvc.testHttpAction(
      ctx,
      actorOf(req),
      req.params.id,
      str(req.body.confirm) === '1',
    );
    return page(
      ctx,
      req,
      'Settings',
      'settings',
      settingsPage(settingsData(ctx, req, { actionTest: { id: req.params.id, ...out } })),
    );
  });

  // ---- support & gated
  r.get('/app/support', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    const orgId = req.auth!.orgId!;
    const n = (sql: string) => ctx.db.get<{ n: number }>(sql, orgId)!.n;
    const counts = {
      agents: n('SELECT COUNT(*) n FROM agents WHERE org_id = ?'),
      versions: n('SELECT COUNT(*) n FROM agent_versions WHERE org_id = ?'),
      call_sessions: n('SELECT COUNT(*) n FROM call_sessions WHERE org_id = ?'),
      rehearsals: n('SELECT COUNT(*) n FROM test_sessions WHERE org_id = ?'),
      open_callbacks: n(
        "SELECT COUNT(*) n FROM callback_tasks WHERE org_id = ? AND status = 'open'",
      ),
      queued_jobs: n("SELECT COUNT(*) n FROM call_jobs WHERE org_id = ? AND status = 'queued'"),
      dead_jobs: n("SELECT COUNT(*) n FROM jobs WHERE org_id = ? AND status = 'dead'"),
    };
    const dead = ctx.db.all<{ id: string; kind: string; last_error: string | null }>(
      "SELECT id, kind, last_error FROM jobs WHERE org_id = ? AND status = 'dead'",
      orgId,
    );
    return page(
      ctx,
      req,
      'Support',
      'support',
      supportPage(
        `diag-${orgId.slice(0, 8)}-${req.requestId.slice(0, 8)}`,
        dead,
        req.csrfToken,
        counts,
      ),
    );
  });
  r.post('/app/support/jobs/:id/requeue', (ctx, req) => {
    const g = guard(req);
    if (g) return g;
    if (!can(req.auth!.role!, 'settings.manage'))
      throw new AppError(403, 'forbidden', 'Not allowed.');
    requeueDeadJob(ctx, req.auth!.orgId!, req.params.id);
    return redirect('/app/support?notice=requeued');
  });
  registerPlatformPages(r, page, guard, noticeOf);
}

function await_safe<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch (e) {
    if (e instanceof AppError && e.status === 409) return null;
    throw e;
  }
}
