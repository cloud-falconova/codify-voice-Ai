import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import Link from 'next/link';
import { createWorkspaceAction } from '@/server/actions/auth';
import type { Schemas } from '@/server/api';
import { authed, csrfFor, loadMe, requireSession } from '@/server/auth';
import { INVITE_COOKIE } from '@/server/session';
import { Dashboard } from '@/ui/dashboard/Dashboard';
import { ActionForm, Field } from '@/ui/forms';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Overview' };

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
  const session = await requireSession();
  const [{ notice }, me, jar] = await Promise.all([searchParams, loadMe(session), cookies()]);
  const pendingInvite = Boolean(jar.get(INVITE_COOKIE)?.value);
  const message = notice ? NOTICES[notice] : undefined;
  const csrf = csrfFor(session);
  const dashboard = me.workspace
    ? await authed<Schemas['DashboardOut']>('GET', '/v1/workspace/dashboard', session)
    : null;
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
      {dashboard?.ok ? (
        <Dashboard
          key={me.workspace?.id}
          widgets={dashboard.data.widgets}
          layout={dashboard.data.layout}
          generatedAt={dashboard.data.generated_at}
          csrf={csrf}
          workspaceName={me.workspace?.name ?? ''}
        />
      ) : dashboard ? (
        <section className="state" role="alert">
          <h1>Overview</h1>
          <p className="alert alert-danger">{dashboard.error.message}</p>
          <Link className="btn btn-secondary" href="/app">
            Try again
          </Link>
        </section>
      ) : (
        <section className="state">
          <h1>Create a workspace</h1>
          <p className="lead">You are not a member of any workspace yet.</p>
        </section>
      )}
      <section className="card" aria-labelledby="new-ws-h">
        <h2 id="new-ws-h">New workspace</h2>
        <p className="muted">
          A separate space with its own members, keys and data. You can switch between workspaces at
          the top of the page.
        </p>
        <ActionForm
          action={createWorkspaceAction}
          csrf={csrf}
          submit="Create workspace"
          label="Create workspace"
          className="stack-form"
        >
          <Field name="name" label="Workspace name" maxLength={120} autoComplete="organization" />
        </ActionForm>
      </section>
    </>
  );
}
