import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import Link from 'next/link';
import { activateAccountAction } from '@/server/actions/auth';
import { ACTIVATE_COOKIE } from '@/server/session';
import { AuthShell } from '@/ui/AuthShell';
import { ActionForm, Field } from '@/ui/forms';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Activate your account' };

/** Opening the emailed link proves the address belongs to the person signing up. */
export default async function ActivatePage() {
  const hasToken = Boolean((await cookies()).get(ACTIVATE_COOKIE)?.value);
  return (
    <AuthShell
      title="Activate your account"
      lead="One more step: confirm this is your email address."
      footer={<Link href="/login">Back to sign in</Link>}
    >
      {hasToken ? (
        <ActionForm
          className="stack-form"
          action={activateAccountAction}
          submit="Activate account"
          label="Activate account"
        >
          <Field
            name="password"
            label="Password"
            type="password"
            autoComplete="current-password"
            hint="The password you chose when you signed up."
          />
        </ActionForm>
      ) : (
        <p className="alert alert-danger" role="alert">
          This activation link is invalid or has expired. <Link href="/signup">Sign up again</Link>.
        </p>
      )}
    </AuthShell>
  );
}
