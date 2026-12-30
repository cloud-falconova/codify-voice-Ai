'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { echo, fieldErrors, text, type FormState } from '@/lib/forms';
import { call, type ApiResult, type Schemas } from '@/server/api';
import { requireActionSession } from '@/server/auth';

function failed(r: ApiResult<unknown>, form: FormData): FormState {
  if (r.ok) return {};
  // Only an ended session goes back to sign-in; a wrong password or code is a form error.
  if (r.status === 401 && r.error.code === 'unauthenticated') redirect('/login?notice=expired');
  const fields = fieldErrors(r.error.fields);
  return { error: r.error.message, ...(fields ? { fields } : {}), values: echo(form) };
}

/** Either the authenticator code or a recovery code, whichever the person filled in. */
function secondFactor(form: FormData): { code: string } | { recovery_code: string } | null {
  const code = text(form, 'code').replace(/\s/g, '');
  const recovery = text(form, 'recovery_code').trim();
  if (code) return { code };
  return recovery ? { recovery_code: recovery } : null;
}

const NEED_FACTOR: FormState = {
  error: 'Enter the 6-digit code from your app, or one of your recovery codes.',
  fields: { code: 'Enter the code from your app, or use a recovery code below.' },
};

function done(notice: string, extra: Partial<FormState> = {}): FormState {
  revalidatePath('/app', 'layout');
  return { notice, ...extra };
}

// ---- members and invitations

export async function inviteAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const r = await call<Schemas['InvitationOut']>('POST', '/v1/workspace/invitations', {
    token: s.at,
    // A fresh key per submission; a retried network request with the same form is deduplicated.
    idempotencyKey: text(form, 'idem') || randomUUID(),
    body: { email: text(form, 'email'), role: text(form, 'role') },
  });
  if (!r.ok) return failed(r, form);
  return done(`Invitation sent to ${r.data.email}.`);
}

export async function revokeInvitationAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const id = encodeURIComponent(text(form, 'id'));
  const r = await call('DELETE', `/v1/workspace/invitations/${id}`, { token: s.at });
  return r.ok ? done('Invitation revoked.') : failed(r, form);
}

export async function changeRoleAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const id = encodeURIComponent(text(form, 'user_id'));
  const r = await call('PATCH', `/v1/workspace/members/${id}`, {
    token: s.at,
    body: { role: text(form, 'role') },
  });
  return r.ok ? done('Role updated.') : failed(r, form);
}

export async function removeMemberAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const id = encodeURIComponent(text(form, 'user_id'));
  const r = await call('DELETE', `/v1/workspace/members/${id}`, { token: s.at });
  return r.ok ? done('Member removed.') : failed(r, form);
}

// ---- API keys

export async function createApiKeyAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const scopes = form.getAll('scopes').filter((v): v is string => typeof v === 'string');
  const r = await call<Schemas['ApiKeyOut']>('POST', '/v1/workspace/api-keys', {
    token: s.at,
    idempotencyKey: text(form, 'idem') || randomUUID(),
    body: {
      name: text(form, 'name'),
      scopes,
      expires_in_days: Number(text(form, 'expires_in_days') || '90'),
      calling_consent_attested: text(form, 'calling_consent_attested') === 'yes',
    },
  });
  if (!r.ok) return failed(r, form);
  if (!r.data.token) {
    return done(
      'This key was created by an earlier attempt, so its secret cannot be shown again. Revoke it below and create a new key.',
    );
  }
  return done(`Key “${r.data.name}” created.`, { reveal: { token: r.data.token } });
}

export async function rotateApiKeyAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const id = encodeURIComponent(text(form, 'id'));
  const r = await call<Schemas['ApiKeyOut']>('POST', `/v1/workspace/api-keys/${id}/rotate`, {
    token: s.at,
  });
  if (!r.ok || !r.data.token) return failed(r, form);
  return done('Key rotated. The old secret no longer works.', { reveal: { token: r.data.token } });
}

export async function revokeApiKeyAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const id = encodeURIComponent(text(form, 'id'));
  const r = await call('DELETE', `/v1/workspace/api-keys/${id}`, { token: s.at });
  return r.ok ? done('Key revoked.') : failed(r, form);
}

// ---- two-step verification and sessions

export async function enrollMfaAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const r = await call<Schemas['EnrollmentOut']>('POST', '/v1/me/mfa/enroll', {
    token: s.at,
    body: { password: text(form, 'password') },
  });
  if (!r.ok) return failed(r, form);
  return {
    notice: 'Add this key to your authenticator app, then enter the 6-digit code it shows.',
    reveal: { secret: r.data.secret, uri: r.data.otpauth_uri },
  };
}

export async function activateMfaAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const r = await call<Schemas['RecoveryCodesOut']>('POST', '/v1/me/mfa/activate', {
    token: s.at,
    body: { code: text(form, 'code').replace(/\s/g, '') },
  });
  if (!r.ok) return { ...failed(r, form), fields: { code: r.error.message } };

  return done('Two-step verification is on.', { reveal: { codes: r.data.recovery_codes } });
}

export async function disableMfaAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const factor = secondFactor(form);
  if (!factor) return NEED_FACTOR;
  const r = await call('POST', '/v1/me/mfa/disable', {
    token: s.at,
    body: { password: text(form, 'password'), ...factor },
  });
  return r.ok ? done('Two-step verification is off.') : failed(r, form);
}

export async function regenerateCodesAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const factor = secondFactor(form);
  if (!factor) return NEED_FACTOR;
  const r = await call<Schemas['RecoveryCodesOut']>('POST', '/v1/me/mfa/recovery-codes', {
    token: s.at,
    body: factor,
  });
  if (!r.ok) return failed(r, form);
  return done('New recovery codes created. The old ones no longer work.', {
    reveal: { codes: r.data.recovery_codes },
  });
}

export async function revokeSessionAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const id = encodeURIComponent(text(form, 'id'));
  const r = await call('DELETE', `/v1/me/sessions/${id}`, { token: s.at });
  return r.ok ? done('Session signed out.') : failed(r, form);
}
