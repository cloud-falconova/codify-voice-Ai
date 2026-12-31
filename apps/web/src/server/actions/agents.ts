'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { echo, fieldErrors, text, type FormState } from '@/lib/forms';
import type { Draft } from '@/lib/agents';
import { call, type ApiResult, type Schemas } from '@/server/api';
import { currentSession, requireActionSession } from '@/server/auth';
import { csrfValid } from '@/server/session';

/** Result of an action called from a client component (no form). */
export type Result<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
      fields?: Record<string, string>;
    };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXPIRED = {
  ok: false as const,
  status: 401,
  code: 'unauthenticated',
  message: 'Your session ended. Sign in again to continue.',
};
const BAD_ID = { ok: false as const, status: 404, code: 'not_found', message: 'Not found.' };

/** Ids from the browser only ever become one URL path segment, after a strict format check. */
function seg(id: string): string | null {
  return UUID.test(id) ? encodeURIComponent(id) : null;
}

function toResult<T>(r: ApiResult<T>): Result<T> {
  if (r.ok) return { ok: true, data: r.data };
  return {
    ok: false,
    status: r.status,
    code: r.error.code,
    message: r.error.message,
    ...(r.error.fields ? { fields: r.error.fields } : {}),
  };
}

async function run<T>(
  csrf: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string | null,
  body?: unknown,
): Promise<Result<T>> {
  if (path === null) return BAD_ID;
  const s = await currentSession();
  if (!s || !csrfValid(s.sid, csrf)) return EXPIRED;
  return toResult(await call<T>(method, path, { token: s.at, body }));
}

const agentPath = (id: string, rest = '') => {
  const a = seg(id);
  return a === null ? null : `/v1/agents/${a}${rest}`;
};

const versionPath = (id: string, versionId: string, rest: string) => {
  const a = seg(id);
  const v = seg(versionId);
  return a === null || v === null ? null : `/v1/agents/${a}/versions/${v}${rest}`;
};

// ---- builder (called from client components)

export async function saveDraftAction(
  agentId: string,
  payload: { draft: Draft; revision: number; name: string },
  csrf: string,
): Promise<Result<Schemas['DraftSavedOut']>> {
  // No revalidation: the builder already holds the saved state, and a refresh mid-typing would
  // reset the page.
  return run(csrf, 'PUT', agentPath(agentId, '/draft'), payload);
}

export async function loadAgentAction(
  agentId: string,
  csrf: string,
): Promise<Result<Schemas['AgentOut']>> {
  return run(csrf, 'GET', agentPath(agentId));
}

export async function readinessAction(
  agentId: string,
  csrf: string,
): Promise<Result<Schemas['ReadinessOut']>> {
  return run(csrf, 'GET', agentPath(agentId, '/readiness'));
}

export async function validationAction(
  agentId: string,
  csrf: string,
): Promise<Result<Schemas['ValidationOut']>> {
  return run(csrf, 'GET', agentPath(agentId, '/validation'));
}

export async function publishPreviewAction(
  agentId: string,
  csrf: string,
): Promise<Result<Schemas['PublishPreviewOut']>> {
  return run(csrf, 'POST', agentPath(agentId, '/publish/preview'));
}

export async function publishAction(
  agentId: string,
  previewToken: string,
  note: string,
  csrf: string,
): Promise<Result<Schemas['VersionOut']>> {
  const r = await run<Schemas['VersionOut']>(csrf, 'POST', agentPath(agentId, '/publish'), {
    confirm: true,
    preview_token: previewToken,
    note: note.trim() || null,
  });
  if (r.ok) revalidatePath('/app', 'layout');
  return r;
}

export async function rollbackPreviewAction(
  agentId: string,
  versionId: string,
  csrf: string,
): Promise<Result<Schemas['RollbackPreviewOut']>> {
  return run(csrf, 'POST', versionPath(agentId, versionId, '/rollback/preview'));
}

export async function rollbackAction(
  agentId: string,
  versionId: string,
  previewToken: string,
  reason: string,
  csrf: string,
): Promise<Result<Schemas['VersionOut']>> {
  const r = await run<Schemas['VersionOut']>(
    csrf,
    'POST',
    versionPath(agentId, versionId, '/rollback'),
    { confirm: true, preview_token: previewToken, reason: reason.trim() || null },
  );
  if (r.ok) revalidatePath('/app', 'layout');
  return r;
}

export async function restoreAction(
  agentId: string,
  versionId: string,
  csrf: string,
): Promise<Result<Schemas['DraftSavedOut']>> {
  const r = await run<Schemas['DraftSavedOut']>(
    csrf,
    'POST',
    versionPath(agentId, versionId, '/restore'),
  );
  if (r.ok) revalidatePath('/app', 'layout');
  return r;
}

export async function teachAction(
  agentId: string,
  value: string,
  csrf: string,
): Promise<Result<Schemas['TeachOut']>> {
  return run(csrf, 'POST', agentPath(agentId, '/teach'), { text: value });
}

export async function applyTeachAction(
  agentId: string,
  teachId: string,
  facts: string[],
  rules: string[],
  csrf: string,
): Promise<Result<Schemas['TeachAppliedOut']>> {
  const t = seg(teachId);
  // No revalidation: the builder reloads the draft itself, keeping focus and other state.
  return run<Schemas['TeachAppliedOut']>(
    csrf,
    'POST',
    t === null ? null : agentPath(agentId, `/teach/${t}/apply`),
    { facts: facts.slice(0, 100), rules: rules.slice(0, 100) },
  );
}

// ---- rehearsals

export async function startRehearsalAction(
  agentId: string,
  options: {
    source: 'draft' | 'version';
    versionId: string | null;
    channel: 'text' | 'voice_sim';
    scenario: Schemas['RehearsalIn']['scenario'];
  },
  csrf: string,
): Promise<Result<Schemas['RehearsalOut']>> {
  const versionId = options.versionId && seg(options.versionId) ? options.versionId : null;
  return run(csrf, 'POST', agentPath(agentId, '/rehearsals'), {
    source: options.source,
    version_id: options.source === 'version' ? versionId : null,
    channel: options.channel,
    scenario: options.scenario,
  });
}

export async function loadRehearsalAction(
  rehearsalId: string,
  csrf: string,
): Promise<Result<Schemas['RehearsalOut']>> {
  const r = seg(rehearsalId);
  return run(csrf, 'GET', r === null ? null : `/v1/rehearsals/${r}`);
}

export async function rehearsalTurnAction(
  rehearsalId: string,
  said: string,
  interrupted: boolean,
  csrf: string,
): Promise<Result<Schemas['TurnResultOut']>> {
  const r = seg(rehearsalId);
  return run(csrf, 'POST', r === null ? null : `/v1/rehearsals/${r}/turns`, {
    text: said.slice(0, 1000),
    interrupted,
  });
}

export async function evaluationAction(
  agentId: string,
  csrf: string,
): Promise<Result<Schemas['EvaluationOut']>> {
  return run(csrf, 'POST', agentPath(agentId, '/evaluations'));
}

// ---- forms (work without JavaScript)

function failed(r: ApiResult<unknown>, form: FormData): FormState {
  if (r.ok) return {};
  if (r.status === 401 && r.error.code === 'unauthenticated') redirect('/login?notice=expired');
  const fields = fieldErrors(r.error.fields);
  return { error: r.error.message, ...(fields ? { fields } : {}), values: echo(form) };
}

function done(notice: string): FormState {
  revalidatePath('/app', 'layout');
  return { notice };
}

export async function createAgentAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const locales = form.getAll('locales').filter((v): v is string => typeof v === 'string');
  const r = await call<Schemas['AgentOut']>('POST', '/v1/agents', {
    token: s.at,
    idempotencyKey: text(form, 'idem') || undefined,
    body: {
      name: text(form, 'name'),
      purpose: text(form, 'purpose'),
      business_name: text(form, 'business_name'),
      locales,
    },
  });
  if (!r.ok) {
    const state = failed(r, form);
    const values = { ...state.values, locales: locales.join(',') };
    if (locales.length === 0) {
      return {
        ...state,
        values,
        fields: { ...state.fields, locales: 'Pick at least one language.' },
      };
    }
    return { ...state, values };
  }
  revalidatePath('/app', 'layout');
  redirect(`/app/agents/${r.data.id}`);
}

export async function pauseAgentAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const path = agentPath(text(form, 'agent_id'), '/pause');
  if (!path) return { error: 'Not found.' };
  const paused = text(form, 'paused') === 'true';
  const r = await call('POST', path, {
    token: s.at,
    body: { paused, reason: text(form, 'reason') || null },
  });
  return r.ok ? done(paused ? 'Paused. It no longer answers.' : 'Resumed.') : failed(r, form);
}

export async function archiveAgentAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const path = agentPath(text(form, 'agent_id'), '/archive');
  if (!path) return { error: 'Not found.' };
  const r = await call('POST', path, {
    token: s.at,
    body: { confirm_name: text(form, 'confirm_name') },
  });
  return r.ok ? done('Archived. Versions and rehearsal history are kept.') : failed(r, form);
}

export async function cloneAgentAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const path = agentPath(text(form, 'agent_id'), '/clone');
  if (!path) return { error: 'Not found.' };
  const r = await call<Schemas['AgentOut']>('POST', path, { token: s.at });
  if (!r.ok) return failed(r, form);
  revalidatePath('/app', 'layout');
  redirect(`/app/agents/${r.data.id}`);
}

export async function setCalendarAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const enabled = text(form, 'enabled') === 'true';
  const r = await call('PUT', '/v1/workspace/connections/calendar', {
    token: s.at,
    body: { enabled },
  });
  return r.ok
    ? done(enabled ? 'Simulated calendar connected.' : 'Simulated calendar disconnected.')
    : failed(r, form);
}

const MAX_UPLOAD = 200 * 1024;

export async function uploadDocumentAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const path = agentPath(text(form, 'agent_id'), '/documents');
  if (!path) return { error: 'Not found.' };
  const file = form.get('file');
  if (!(file instanceof File) || file.size === 0) {
    return {
      error: 'Choose a file to upload.',
      fields: { file: 'Choose a .txt, .md or .csv file.' },
    };
  }
  if (file.size > MAX_UPLOAD) {
    return { error: 'Files must be 200 KB or smaller.', fields: { file: 'Too large.' } };
  }
  const content = Buffer.from(await file.arrayBuffer()).toString('base64');
  const r = await call('POST', path, {
    token: s.at,
    body: { filename: file.name.slice(0, 200), content_base64: content },
  });
  return r.ok ? done(`“${file.name}” uploaded. Indexing runs in the background.`) : failed(r, form);
}

export async function reindexDocumentAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const d = seg(text(form, 'document_id'));
  const path = d === null ? null : agentPath(text(form, 'agent_id'), `/documents/${d}/reindex`);
  if (!path) return { error: 'Not found.' };
  const r = await call('POST', path, { token: s.at });
  return r.ok ? done('Re-indexing started.') : failed(r, form);
}

export async function removeDocumentAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const d = seg(text(form, 'document_id'));
  const path = d === null ? null : agentPath(text(form, 'agent_id'), `/documents/${d}`);
  if (!path) return { error: 'Not found.' };
  const r = await call('DELETE', path, { token: s.at });
  return r.ok ? done('Document removed.') : failed(r, form);
}
