import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { loginAction } from '@/server/actions/auth';
import { currentSession } from '@/server/auth';
import { AuthShell, Notice } from '@/ui/AuthShell';
import { ActionForm, Field } from '@/ui/forms';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Sign in' };

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ notice?: string }>;
}) {
  const { notice } = await searchParams;
  if (notice !== 'expired' && (await currentSession())) redirect('/app');
  return (
    <AuthShell
      title="Sign in"
      footer={
        <>
          New to Codify Voice? <Link href="/signup">Create an account</Link>
        </>
      }
    >
      <Notice code={notice} />
      <ActionForm className="stack-form" action={loginAction} submit="Sign in" label="Sign in">
        <Field
          name="email"
          label="Work email"
          type="email"
          autoComplete="email"
          inputMode="email"
        />
        <Field name="password" label="Password" type="password" autoComplete="current-password" />
      </ActionForm>
      <p>
        <Link href="/forgot-password">Forgot your password?</Link>
      </p>
    </AuthShell>
  );
}
