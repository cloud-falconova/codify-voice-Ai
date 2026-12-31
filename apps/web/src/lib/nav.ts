import type { IconName } from '@/ui/Icon';

export interface NavItem {
  href: string;
  label: string;
  icon: IconName;
  /** Words that also find this page in search. */
  keywords: string;
}

/** Workspace navigation for the screens that exist in this phase (requirements v1.1 U3). */
export const NAV: readonly NavItem[] = [
  {
    href: '/app',
    label: 'Overview',
    icon: 'overview',
    keywords: 'dashboard home widgets command center',
  },
  {
    href: '/app/agents',
    label: 'Agents',
    icon: 'bot',
    keywords: 'agent builder draft publish rehearse knowledge voice assistant',
  },
  {
    href: '/app/members',
    label: 'Members',
    icon: 'members',
    keywords: 'team invite roles people access',
  },
  {
    href: '/app/developers',
    label: 'Developers',
    icon: 'developers',
    keywords: 'api keys integration tokens',
  },
  {
    href: '/app/security',
    label: 'Security',
    icon: 'security',
    keywords: 'mfa two-step sessions password devices',
  },
];

export function isActive(pathname: string, href: string): boolean {
  return href === '/app'
    ? pathname === '/app'
    : pathname === href || pathname.startsWith(`${href}/`);
}
