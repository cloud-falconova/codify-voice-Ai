'use client';

/** Last-resort boundary when the root layout itself fails. Renders its own document. */
export default function GlobalError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en-IN">
      <body>
        <main id="main" className="state state-center">
          <h1>Codify Voice is having trouble</h1>
          <p>The application failed to start this page. Your data is unchanged.</p>
          <button type="button" className="btn" onClick={reset}>
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
