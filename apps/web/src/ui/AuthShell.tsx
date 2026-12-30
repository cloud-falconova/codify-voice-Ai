import Link from 'next/link';
import type { ReactNode } from 'react';

export function AuthShell({
  title,
  lead,
  children,
  footer,
}: {
  title: string;
  lead?: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <main id="main" className="auth">
      <Link href="/" className="brand">
        <span className="dot" aria-hidden="true" /> codify<b>voice</b>
      </Link>
      <section className="card auth-card" aria-labelledby="auth-title">
        <h1 id="auth-title">{title}</h1>
        {lead ? <p className="muted">{lead}</p> : null}
        {children}
      </section>
      {footer ? <p className="auth-footer">{footer}</p> : null}
    </main>
  );
}

const NOTICES: Record<string, string> = {
  signup: 'If that email can be used, your account is ready. Sign in to continue.',
  signed_out: 'You have signed out.',
  signed_out_all: 'You have signed out on every device.',
  reset_done: 'Your password was changed. Sign in with the new password.',
  expired: 'Your session ended. Please sign in again.',
};

export function Notice({ code }: { code: string | undefined }) {
  const message = code ? NOTICES[code] : undefined;
  return message ? (
    <p role="status" className="alert alert-ok">
      {message}
    </p>
  ) : null;
}
