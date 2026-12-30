import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import Link from 'next/link';
import { resetPasswordAction } from '@/server/actions/auth';
import { RESET_COOKIE } from '@/server/session';
import { AuthShell } from '@/ui/AuthShell';
import { ActionForm, Field } from '@/ui/forms';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Choose a new password' };

export default async function ResetPage() {
  const hasToken = Boolean((await cookies()).get(RESET_COOKIE)?.value);
  return (
    <AuthShell title="Choose a new password" footer={<Link href="/login">Back to sign in</Link>}>
      {hasToken ? (
        <ActionForm
          className="stack-form"
          action={resetPasswordAction}
          submit="Change password"
          label="Change password"
        >
          <Field
            name="password"
            label="New password"
            type="password"
            autoComplete="new-password"
            hint="At least 12 characters. Changing it signs you out everywhere."
          />
        </ActionForm>
      ) : (
        <p className="alert alert-danger" role="alert">
          This link is invalid or has expired.{' '}
          <Link href="/forgot-password">Request a new one</Link>.
        </p>
      )}
    </AuthShell>
  );
}
