import Link from 'next/link';

/**
 * Original Codify Voice mark: a charcoal disc with an orange voice arc and three speech bars.
 * The wordmark hides when the sidebar collapses, leaving the mark (v1.1 U3.2).
 */
export function BrandMark() {
  return (
    <svg viewBox="0 0 32 32" className="brand-mark" aria-hidden="true" focusable="false">
      <circle cx="16" cy="16" r="15" fill="#303B3B" stroke="#F3F0E8" strokeOpacity="0.35" />
      <path
        d="M9.5 21.5a9 9 0 0 1 0-11"
        fill="none"
        stroke="#F4510B"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
      <path
        d="M14 12.5v7M18 10v12M22 13.5v5"
        stroke="#F3F0E8"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function Brand({ href = '/' }: { href?: string }) {
  return (
    <Link href={href} className="brand" aria-label="Codify Voice home">
      <BrandMark />
      <span className="brand-word" translate="no">
        codify<b>voice</b>
      </span>
    </Link>
  );
}
