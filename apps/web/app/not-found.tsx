import type { Metadata } from 'next';
import Link from 'next/link';
import { Footer } from '@/ui/Footer';

export const metadata: Metadata = { title: 'Page not found' };

/** Same response for missing and forbidden resources, so existence is never revealed. */
export default function NotFound() {
  return (
    <>
      <main id="main" className="state state-center">
        <h1>Page not found</h1>
        <p className="muted">
          This page doesn&apos;t exist, or you don&apos;t have access to it. Check the address, or
          go to your workspace.
        </p>
        <div className="row">
          <Link className="btn" href="/app">
            Go to your workspace
          </Link>
          <Link className="btn btn-secondary" href="/">
            Home
          </Link>
        </div>
      </main>
      <Footer />
    </>
  );
}
