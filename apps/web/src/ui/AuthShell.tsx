import type { ReactNode } from 'react';
import { Brand } from '@/ui/Brand';
import { Footer } from '@/ui/Footer';

/** Original "signal" artwork: a calm charcoal panel with one orange voice line (decorative). */
function SignalArt() {
  return (
    <svg className="signal-art" viewBox="0 0 420 120" aria-hidden="true" focusable="false">
      <path
        d="M0 60h60l10-18 12 40 14-62 14 78 14-56 12 30 10-12h40l8-10 10 26 12-44 12 52 10-24h40l10-8 10 18 10-10h102"
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M0 96h420" stroke="#F3F0E8" strokeOpacity="0.18" />
    </svg>
  );
}

/**
 * Sign-in, sign-up and recovery layout (v1.1 §3.3): charcoal panel with original voice artwork,
 * ivory form area, privacy-safe copy. Collapses to a single column on small screens.
 */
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
    <div className="auth-layout">
      <aside className="auth-panel" aria-label="Codify Voice">
        <Brand />
        <div className="stack">
          <h2>Voice agents that answer in Telugu and English.</h2>
          <p>
            Build an agent, teach it your business, and rehearse every conversation before a real
            caller hears it. Calls stay simulated until live calling is verified for your workspace.
          </p>
        </div>
        <SignalArt />
      </aside>
      <div className="main-col">
        <main id="main" className="auth-main">
          <section className="auth-card" aria-labelledby="auth-title">
            <h1 id="auth-title">{title}</h1>
            {lead ? <p className="muted">{lead}</p> : null}
            {children}
            {footer ? <p className="auth-footer-links">{footer}</p> : null}
          </section>
        </main>
        <Footer />
      </div>
    </div>
  );
}

const NOTICES: Record<string, string> = {
  signup: 'Check your email for a link to activate your account. It expires in 24 hours.',
  activated: 'Your account is active. Sign in to continue.',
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
