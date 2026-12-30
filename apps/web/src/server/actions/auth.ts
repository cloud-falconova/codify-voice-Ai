'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { echo, fieldErrors, text, type FormState } from '@/lib/forms';
import { call, type Schemas } from '@/server/api';
import {
  clearSession,
  currentSession,
  replaceAccessToken,
  requestContext,
  requireActionSession,
  setSession,
} from '@/server/auth';
import {
  ACTIVATE_COOKIE,
  INVITE_COOKIE,
  MFA_COOKIE,
  RESET_COOKIE,
  cookieOptions,
  parsePendingMfa,
  seal,
} from '@/server/session';

const SIGNUP_RENAME = { workspace_name: 'workspace' };

export async function signupAction(_: FormState, form: FormData): Promise<FormState> {
  const r = await call('POST', '/v1/auth/signup', {
    ...(await requestContext()),
    body: {
      name: text(form, 'name'),
      email: text(form, 'email'),
      password: text(form, 'password'),
      workspace_name: text(form, 'workspace'),
    },
  });
  if (!r.ok) {
    const fields = fieldErrors(r.error.fields, SIGNUP_RENAME);
    return { error: r.error.message, ...(fields ? { fields } : {}), values: echo(form) };
  }
  redirect('/login?notice=signup');
}

export async function activateAccountAction(_: FormState, form: FormData): Promise<FormState> {
  const jar = await cookies();
  const token = jar.get(ACTIVATE_COOKIE)?.value;
  if (!token) return { error: 'This activation link is invalid or has expired.' };
  const r = await call('POST', '/v1/auth/signup/activate', {
    ...(await requestContext()),
    body: { token, password: text(form, 'password') },
  });
  if (!r.ok) {
    const fields = fieldErrors(r.error.fields);
    return { error: r.error.message, ...(fields ? { fields } : {}) };
  }
  jar.delete(ACTIVATE_COOKIE);
  redirect('/login?notice=activated');
}

export async function loginAction(_: FormState, form: FormData): Promise<FormState> {
  const r = await call<Schemas['LoginOut']>('POST', '/v1/auth/login', {
    ...(await requestContext()),
    body: { email: text(form, 'email'), password: text(form, 'password') },
  });
  if (!r.ok) return { error: r.error.message, values: echo(form) };
  if (r.data.status === 'mfa_required' && r.data.mfa_token) {
    (await cookies()).set(
      MFA_COOKIE,
      seal({ mfa: r.data.mfa_token, exp: Date.now() + 4.5 * 60_000 }, 'mfa'),
      cookieOptions(300),
    );
    redirect('/login/verify');
  }
  if (!r.data.tokens) return { error: 'Sign-in failed. Please try again.' };
  await setSession(r.data.tokens);
  redirect('/app');
}

export async function verifyMfaAction(_: FormState, form: FormData): Promise<FormState> {
  const jar = await cookies();
  const pending = parsePendingMfa(jar.get(MFA_COOKIE)?.value);
  if (!pending) redirect('/login?notice=expired');
  const useRecovery = text(form, 'method') === 'recovery';
  const value = text(form, 'code').trim();
  const r = await call<Schemas['TokenOut']>('POST', '/v1/auth/mfa/verify', {
    ...(await requestContext()),
    body: useRecovery
      ? { mfa_token: pending.mfa, recovery_code: value }
      : { mfa_token: pending.mfa, code: value.replace(/\s/g, '') },
  });
  if (!r.ok) {
    if (r.error.code === 'unauthenticated') redirect('/login?notice=expired');
    return { error: r.error.message, fields: { code: r.error.message } };
  }
  jar.delete(MFA_COOKIE);
  await setSession(r.data);
  redirect('/app');
}

export async function forgotPasswordAction(_: FormState, form: FormData): Promise<FormState> {
  const r = await call('POST', '/v1/auth/password-reset/request', {
    ...(await requestContext()),
    body: { email: text(form, 'email') },
  });
  if (!r.ok && r.status !== 400) return { error: r.error.message, values: echo(form) };
  redirect('/forgot-password?sent=1');
}

export async function resetPasswordAction(_: FormState, form: FormData): Promise<FormState> {
  const jar = await cookies();
  const token = jar.get(RESET_COOKIE)?.value;
  if (!token) return { error: 'This link is invalid or has expired.' };
  const r = await call('POST', '/v1/auth/password-reset/confirm', {
    body: { token, password: text(form, 'password') },
  });
  if (!r.ok) {
    const fields = fieldErrors(r.error.fields);
    return { error: r.error.message, ...(fields ? { fields } : {}) };
  }
  jar.delete(RESET_COOKIE);
  await clearSession();
  redirect('/login?notice=reset_done');
}

export async function logoutAction(form: FormData): Promise<void> {
  const s = await requireActionSession(form);
  await call('POST', '/v1/auth/logout', { token: s.at });
  await clearSession();
  redirect('/login?notice=signed_out');
}

export async function logoutEverywhereAction(form: FormData): Promise<void> {
  const s = await requireActionSession(form);
  await call('POST', '/v1/auth/logout-all', { token: s.at });
  await clearSession();
  redirect('/login?notice=signed_out_all');
}

export async function switchWorkspaceAction(form: FormData): Promise<void> {
  const s = await requireActionSession(form);
  const r = await call<Schemas['AccessTokenOut']>('POST', '/v1/auth/switch', {
    token: s.at,
    body: { org_id: text(form, 'org_id') },
  });
  if (r.ok) await replaceAccessToken(s, r.data);
  redirect('/app');
}

export async function createWorkspaceAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const r = await call<Schemas['AccessTokenOut']>('POST', '/v1/me/workspaces', {
    token: s.at,
    body: { name: text(form, 'name') },
  });
  if (!r.ok) {
    const fields = fieldErrors(r.error.fields);
    return { error: r.error.message, ...(fields ? { fields } : {}), values: echo(form) };
  }
  await replaceAccessToken(s, r.data);
  redirect('/app?notice=workspace_created');
}

export async function acceptInvitationAction(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireActionSession(form);
  const jar = await cookies();
  const token = jar.get(INVITE_COOKIE)?.value;
  if (!token) return { error: 'This invitation link is invalid or has expired.' };
  const r = await call<Schemas['AccessTokenOut']>('POST', '/v1/invitations/accept', {
    token: s.at,
    body: { token },
  });
  if (!r.ok) return { error: r.error.message };
  jar.delete(INVITE_COOKIE);
  await replaceAccessToken(s, r.data);
  redirect('/app?notice=joined');
}

export async function hasSession(): Promise<boolean> {
  return (await currentSession()) !== null;
}
