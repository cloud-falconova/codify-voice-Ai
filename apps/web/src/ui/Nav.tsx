'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

const ITEMS = [
  { href: '/app', label: 'Overview' },
  { href: '/app/members', label: 'Members' },
  { href: '/app/developers', label: 'Developers' },
  { href: '/app/security', label: 'Security' },
];

export function Nav() {
  const path = usePathname();
  return (
    <nav aria-label="Workspace" className="rail">
      <ul>
        {ITEMS.map((i) => (
          <li key={i.href}>
            <Link href={i.href} aria-current={path === i.href ? 'page' : undefined}>
              {i.label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
