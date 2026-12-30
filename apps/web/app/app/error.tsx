'use client';

import Link from 'next/link';

/**
 * Error boundary for workspace pages: the shell and navigation stay usable. `digest` identifies the
 * server log entry without exposing internal details to the browser.
 */
export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <section className="state" role="alert" aria-labelledby="err-h">
      <h1 id="err-h">This page didn&apos;t load</h1>
      <p className="muted">
        Something went wrong while loading it. Your data is unchanged. Try again, or go back to the
        overview.
      </p>
      {error.digest ? (
        <p className="muted">
          Reference: <code>{error.digest}</code>
        </p>
      ) : null}
      <div className="row">
        <button type="button" className="btn" onClick={reset}>
          Try again
        </button>
        <Link className="btn btn-secondary" href="/app">
          Go to overview
        </Link>
      </div>
    </section>
  );
}
