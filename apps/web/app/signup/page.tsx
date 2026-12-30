import type { Metadata } from 'next';
import Link from 'next/link';
import { signupAction } from '@/server/actions/auth';
import { AuthShell } from '@/ui/AuthShell';
import { ActionForm, Field } from '@/ui/forms';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Create your account' };

export default function SignupPage() {
  return (
    <AuthShell
      title="Create your account"
      lead="Every call stays simulated until your workspace is verified for live calling."
      footer={
        <>
          Already have an account? <Link href="/login">Sign in</Link>
        </>
      }
    >
      <ActionForm
        className="stack-form"
        action={signupAction}
        submit="Create account"
        label="Create account"
      >
        <Field name="name" label="Your name" autoComplete="name" maxLength={120} />
        <Field
          name="email"
          label="Work email"
          type="email"
          autoComplete="email"
          inputMode="email"
        />
        <Field
          name="password"
          label="Password"
          type="password"
          autoComplete="new-password"
          hint="At least 12 characters. A short sentence works well."
        />
        <Field
          name="workspace"
          label="Workspace name"
          autoComplete="organization"
          maxLength={120}
        />
      </ActionForm>
    </AuthShell>
  );
}
