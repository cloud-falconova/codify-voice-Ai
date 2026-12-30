import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { verifyMfaAction } from '@/server/actions/auth';
import { MFA_COOKIE, parsePendingMfa } from '@/server/session';
import { AuthShell } from '@/ui/AuthShell';
import { ActionForm, Field } from '@/ui/forms';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Two-step verification' };

export default async function VerifyPage({
  searchParams,
}: {
  searchParams: Promise<{ method?: string }>;
}) {
  if (!parsePendingMfa((await cookies()).get(MFA_COOKIE)?.value)) redirect('/login?notice=expired');
  const recovery = (await searchParams).method === 'recovery';
  return (
    <AuthShell
      title="Two-step verification"
      lead={
        recovery
          ? 'Enter one of your recovery codes. Each code works once.'
          : 'Enter the 6-digit code from your authenticator app.'
      }
    >
      <ActionForm
        action={verifyMfaAction}
        submit="Verify"
        label="Verify"
        hidden={{ method: recovery ? 'recovery' : 'totp' }}
      >
        {recovery ? (
          <Field name="code" label="Recovery code" autoComplete="off" maxLength={20} />
        ) : (
          <Field
            name="code"
            label="Authentication code"
            autoComplete="one-time-code"
            inputMode="numeric"
            maxLength={8}
          />
        )}
      </ActionForm>
      <p>
        {recovery ? (
          <Link href="/login/verify">Use your authenticator app instead</Link>
        ) : (
          <Link href="/login/verify?method=recovery">Use a recovery code</Link>
        )}
      </p>
    </AuthShell>
  );
}
