import { formatDateTime } from '@/lib/format';
import type { Metadata } from 'next';
import { logoutEverywhereAction } from '@/server/actions/auth';
import {
  activateMfaAction,
  disableMfaAction,
  enrollMfaAction,
  regenerateCodesAction,
  revokeSessionAction,
} from '@/server/actions/workspace';
import type { Schemas } from '@/server/api';
import { authed, csrfFor, loadMe, requireSession } from '@/server/auth';
import { PageHeader } from '@/ui/PageHeader';
import { ActionForm, Field, Reveal } from '@/ui/forms';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Security' };

export default async function SecurityPage() {
  const session = await requireSession();
  const me = await loadMe(session);
  const csrf = csrfFor(session);
  const sessions = await authed<Schemas['SessionOut'][]>('GET', '/v1/me/sessions', session);
  const mfa = Boolean(me.user.mfa_enabled);
  return (
    <>
      <PageHeader
        title="Security"
        description="Protect your account and see where you are signed in."
        crumbs={[{ href: '/app', label: 'Workspace' }, { label: 'Security' }]}
      />
      <section className="card" aria-labelledby="mfa-h">
        <h2 id="mfa-h">Two-step verification</h2>
        {mfa ? (
          <>
            <p>
              <span className="badge badge-ok">On</span> You&apos;ll be asked for a code from your
              authenticator app when you sign in.
            </p>
            <h3>Recovery codes</h3>
            <ActionForm
              action={regenerateCodesAction}
              csrf={csrf}
              submit="Create new recovery codes"
              label="Create new recovery codes"
            >
              <Field
                name="code"
                label="Current code"
                inputMode="numeric"
                autoComplete="one-time-code"
                required={false}
                hint="From your authenticator app. Lost your phone? Use a recovery code instead."
              />
              <Field
                name="recovery_code"
                label="Or a recovery code"
                autoComplete="off"
                required={false}
                maxLength={20}
              />
              <Reveal
                name="codes"
                label="Recovery codes"
                note="Store them somewhere safe. Each works once."
              />
            </ActionForm>
            <h3>Turn off</h3>
            <ActionForm
              action={disableMfaAction}
              csrf={csrf}
              submit="Turn off two-step verification"
              danger
              label="Turn off two-step verification"
            >
              <Field
                name="password"
                label="Password"
                type="password"
                autoComplete="current-password"
              />
              <Field
                name="code"
                label="Current code"
                inputMode="numeric"
                autoComplete="one-time-code"
                required={false}
                hint="From your authenticator app. Lost your phone? Use a recovery code instead."
              />
              <Field
                name="recovery_code"
                label="Or a recovery code"
                autoComplete="off"
                required={false}
                maxLength={20}
              />
            </ActionForm>
          </>
        ) : (
          <>
            <p className="muted">
              Use an authenticator app such as Google Authenticator, Microsoft Authenticator or
              1Password.
            </p>
            <ActionForm
              action={enrollMfaAction}
              csrf={csrf}
              submit="Start setup"
              label="Start setup"
            >
              <Field
                name="password"
                label="Your password"
                type="password"
                autoComplete="current-password"
                hint="Confirms it's you before a new authenticator is linked to your account."
              />
              <Reveal
                name="secret"
                label="Setup key"
                note="In your app choose “enter a setup key”, paste this key, and pick time-based."
              />
            </ActionForm>
            <ActionForm action={activateMfaAction} csrf={csrf} submit="Turn on" label="Turn on">
              <Field
                name="code"
                label="6-digit code from your app"
                inputMode="numeric"
                autoComplete="one-time-code"
              />
              <Reveal
                name="codes"
                label="Recovery codes"
                note="Store them somewhere safe. Each works once if you lose your phone."
              />
            </ActionForm>
          </>
        )}
      </section>
      <section className="card" aria-labelledby="sessions-h">
        <h2 id="sessions-h">Where you&apos;re signed in</h2>
        {sessions.ok ? (
          <ul className="list">
            {sessions.data.map((s) => (
              <li key={s.id}>
                <span>
                  {s.user_agent ?? 'Unknown device'}
                  {s.current ? <span className="badge badge-ok">This device</span> : null}
                  <br />
                  <span className="muted">
                    Last active {formatDateTime(s.last_used_at)} ·{' '}
                    {s.auth_level === 'mfa' ? 'two-step verified' : 'password'}
                  </span>
                </span>
                {s.current ? null : (
                  <ActionForm
                    action={revokeSessionAction}
                    csrf={csrf}
                    submit="Sign out"
                    className="inline"
                    label="Sign out this session"
                    hidden={{ id: s.id }}
                  />
                )}
              </li>
            ))}
          </ul>
        ) : null}
        <form action={logoutEverywhereAction}>
          <input type="hidden" name="csrf" value={csrf} />
          <button type="submit" className="btn btn-danger">
            Sign out everywhere
          </button>
        </form>
      </section>
    </>
  );
}
