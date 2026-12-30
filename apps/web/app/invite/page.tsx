import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import Link from 'next/link';
import { acceptInvitationAction } from '@/server/actions/auth';
import { csrfFor, currentSession } from '@/server/auth';
import { INVITE_COOKIE } from '@/server/session';
import { AuthShell } from '@/ui/AuthShell';
import { ActionForm } from '@/ui/forms';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Invitation' };

export default async function InvitePage() {
  const hasInvite = Boolean((await cookies()).get(INVITE_COOKIE)?.value);
  const session = await currentSession();
  if (!hasInvite) {
    return (
      <AuthShell title="Invitation">
        <p className="alert alert-danger" role="alert">
          This invitation link is invalid or has expired. Ask the workspace owner for a new one.
        </p>
      </AuthShell>
    );
  }
  if (!session) {
    return (
      <AuthShell
        title="You're invited"
        lead="Sign in or create an account with the email address the invitation was sent to, then come back to this page."
      >
        <p className="row">
          <Link className="btn" href="/login">
            Sign in
          </Link>
          <Link className="btn btn-secondary" href="/signup">
            Create an account
          </Link>
        </p>
      </AuthShell>
    );
  }
  return (
    <AuthShell
      title="Join the workspace"
      lead="Accepting adds you to the workspace that invited you."
    >
      <ActionForm
        action={acceptInvitationAction}
        csrf={csrfFor(session)}
        submit="Accept invitation"
        label="Accept invitation"
      />
    </AuthShell>
  );
}
