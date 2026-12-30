import { cookies } from 'next/headers';
import Link from 'next/link';
import { createWorkspaceAction } from '@/server/actions/auth';
import { csrfFor, loadMe, requireSession } from '@/server/auth';
import { INVITE_COOKIE } from '@/server/session';
import { ActionForm, Field } from '@/ui/forms';

export const dynamic = 'force-dynamic';

const NOTICES: Record<string, string> = {
  workspace_created: 'Workspace created.',
  joined: 'You joined the workspace.',
  csrf: 'That form had expired. Please try again.',
};

export default async function Overview({
  searchParams,
}: {
  searchParams: Promise<{ notice?: string }>;
}) {
  const { notice } = await searchParams;
  const session = await requireSession();
  const me = await loadMe(session);
  const pendingInvite = Boolean((await cookies()).get(INVITE_COOKIE)?.value);
  const message = notice ? NOTICES[notice] : undefined;
  const mfa = Boolean(me.user.mfa_enabled);
  return (
    <>
      {message ? (
        <p role="status" className="alert alert-ok">
          {message}
        </p>
      ) : null}
      {pendingInvite ? (
        <p className="alert alert-info">
          You have a pending invitation. <Link href="/invite">Review it</Link>.
        </p>
      ) : null}
      {me.workspace ? (
        <>
          <h1>{me.workspace.name}</h1>
          <p className="lead">
            Welcome, {me.user.name as string}. Calls in this workspace are simulated until live
            calling is verified.
          </p>
          <section className="card" aria-labelledby="setup-h">
            <h2 id="setup-h">Get set up</h2>
            <ul className="checks">
              <li>
                <span>
                  Turn on two-step verification
                  <br />
                  <span className="muted">Protects your account if your password leaks.</span>
                </span>
                {mfa ? (
                  <span className="badge badge-ok">Done</span>
                ) : (
                  <Link href="/app/security">Set up</Link>
                )}
              </li>
              <li>
                <span>
                  Invite your team
                  <br />
                  <span className="muted">Owners, admins, operators and viewers.</span>
                </span>
                <Link href="/app/members">Invite</Link>
              </li>
              <li>
                <span>
                  Connect your systems
                  <br />
                  <span className="muted">Scoped API keys for your CRM or backend.</span>
                </span>
                <Link href="/app/developers">Create a key</Link>
              </li>
            </ul>
          </section>
        </>
      ) : (
        <>
          <h1>Create a workspace</h1>
          <p className="lead">You are not a member of any workspace yet.</p>
        </>
      )}
      <section className="card" aria-labelledby="new-ws-h">
        <h2 id="new-ws-h">New workspace</h2>
        <ActionForm
          action={createWorkspaceAction}
          csrf={csrfFor(session)}
          submit="Create workspace"
          label="Create workspace"
        >
          <Field name="name" label="Workspace name" maxLength={120} autoComplete="organization" />
        </ActionForm>
      </section>
    </>
  );
}
