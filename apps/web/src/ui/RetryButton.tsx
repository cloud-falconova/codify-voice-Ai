'use client';

import { useRouter } from 'next/navigation';
import { useTransition } from 'react';

/** Re-runs the server render of the current route, including shared layouts. */
export function RetryButton({ label = 'Try again' }: { label?: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <button
      type="button"
      className="btn"
      aria-disabled={pending}
      onClick={() => start(() => router.refresh())}
    >
      {pending ? 'Retrying…' : label}
    </button>
  );
}
