import { headers } from 'next/headers';
import Link from 'next/link';
import { apiReadiness } from '@/lib/status';
import { Brand } from '@/ui/Brand';
import { Footer } from '@/ui/Footer';

export const dynamic = 'force-dynamic';

const PHASES = [
  'Foundation and tooling',
  'Identity, tenancy and security',
  'Agents, knowledge and rehearsal',
  'Calling, campaigns and contacts',
  'Results, billing, developers and settings',
  'Media layer and hardening',
  'Live providers (gated)',
];

export default async function Home() {
  await headers(); // per-request rendering so the CSP nonce applies
  const api = await apiReadiness(process.env.CODIFY_API_URL);
  return (
    <>
      <main id="main" className="wrap">
        <Brand />
        <h1>Voice agents for Indian businesses, in Telugu and English.</h1>
        <p className="lead">
          This is the new Codify Voice platform under construction. The current product keeps
          running until each part is rebuilt here and passes the same tests. Every call is
          simulated.
        </p>
        <p className="row">
          <Link className="btn" href="/login">
            Sign in
          </Link>
          <Link className="btn btn-secondary" href="/signup">
            Create an account
          </Link>
        </p>
        <div className="grid">
          <section className="card" aria-labelledby="status-h">
            <h2 id="status-h">Platform status</h2>
            <ul className="checks">
              <li>
                <span>
                  {api.name}
                  <br />
                  <span className="muted">{api.detail}</span>
                </span>
                <span className={`badge ${api.state === 'ok' ? 'badge-ok' : 'badge-warn'}`}>
                  {api.state === 'ok'
                    ? 'Ready'
                    : api.state === 'unknown'
                      ? 'Not configured'
                      : 'Not ready'}
                </span>
              </li>
              <li>
                <span>
                  Voice media
                  <br />
                  <span className="muted">LiveKit layer runs with simulated speech only</span>
                </span>
                <span className="badge badge-warn">Simulated</span>
              </li>
              <li>
                <span>
                  Telephony and payments
                  <br />
                  <span className="muted">
                    Disabled until verified credentials and launch approval
                  </span>
                </span>
                <span className="badge badge-warn">Not connected</span>
              </li>
            </ul>
          </section>
          <section className="card card-inverse" aria-labelledby="phases-h">
            <h2 id="phases-h">Migration phases</h2>
            <ol className="phases">
              {PHASES.map((p, i) => (
                <li key={p} {...(i === 1 ? { 'aria-current': 'step' as const } : {})}>
                  {p}
                </li>
              ))}
            </ol>
          </section>
        </div>
      </main>
      <Footer />
    </>
  );
}
