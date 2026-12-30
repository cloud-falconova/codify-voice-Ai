import type { Metadata } from 'next';
import Link from 'next/link';
import { forgotPasswordAction } from '@/server/actions/auth';
import { AuthShell } from '@/ui/AuthShell';
import { ActionForm, Field } from '@/ui/forms';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Reset your password' };

export default async function ForgotPage({
  searchParams,
}: {
  searchParams: Promise<{ sent?: string }>;
}) {
  const sent = (await searchParams).sent === '1';
  return (
    <AuthShell
      title="Reset your password"
      lead="We'll email you a link to choose a new password."
      footer={<Link href="/login">Back to sign in</Link>}
    >
      {sent ? (
        <p role="status" className="alert alert-ok">
          If an account uses that email, we&apos;ve sent a reset link. It expires in 30 minutes.
        </p>
      ) : null}
      <ActionForm
        className="stack-form"
        action={forgotPasswordAction}
        submit="Send reset link"
        label="Send reset link"
      >
        <Field
          name="email"
          label="Work email"
          type="email"
          autoComplete="email"
          inputMode="email"
        />
      </ActionForm>
    </AuthShell>
  );
}
