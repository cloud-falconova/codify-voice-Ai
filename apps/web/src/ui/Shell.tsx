'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, useTransition, type ReactNode } from 'react';
import { NAV, isActive } from '@/lib/nav';
import { saveSidebarAction } from '@/server/actions/preferences';
import { Brand } from '@/ui/Brand';
import { Dialog } from '@/ui/Dialog';
import { Icon } from '@/ui/Icon';
import { SearchPalette } from '@/ui/SearchPalette';

type Sidebar = 'expanded' | 'collapsed';

function NavList({ pathname, onNavigate }: { pathname: string; onNavigate?: () => void }) {
  return (
    <nav aria-label="Workspace">
      <ul>
        {NAV.map((item) => {
          const active = isActive(pathname, item.href);
          return (
            <li key={item.href}>
              <Link
                href={item.href}
                className="nav-link"
                aria-current={active ? 'page' : undefined}
                {...(onNavigate ? { onClick: onNavigate } : {})}
              >
                <Icon name={item.icon} />
                <span className="nav-label">{item.label}</span>
                <span className="nav-tip" aria-hidden="true">
                  {item.label}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/**
 * Persistent application shell (requirements v1.1 U3). The layout that renders it is shared by every
 * workspace page, so this component (and its state) survives client navigation.
 */
export function Shell({
  initialSidebar,
  sidebarVersion,
  csrf,
  topbar,
  footer,
  children,
}: {
  initialSidebar: Sidebar;
  sidebarVersion: number;
  csrf: string;
  topbar: ReactNode;
  footer: ReactNode;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const [sidebar, setSidebar] = useState<Sidebar>(initialSidebar);
  // The drawer is open for the route it was opened on, so any navigation (links, back/forward)
  // closes it without an effect.
  const [drawerFor, setDrawerFor] = useState<string | null>(null);
  const drawerOpen = drawerFor === pathname;
  const [searchOpen, setSearchOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const version = useRef(sidebarVersion);
  const [, startTransition] = useTransition();

  const toggle = () => {
    const next: Sidebar = sidebar === 'expanded' ? 'collapsed' : 'expanded';
    setSidebar(next);
    startTransition(async () => {
      const r = await saveSidebarAction(next, version.current, csrf);
      if (r.ok) {
        version.current = r.version;
        setNotice('');
      } else {
        setNotice(`Your sidebar choice was not saved: ${r.message}`);
      }
    });
  };

  // Ctrl/⌘+K and "/" open search, unless the user is typing in a field.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing =
        !!target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
      if ((e.key === 'k' || e.key === 'K') && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setSearchOpen(true);
      } else if (e.key === '/' && !typing) {
        e.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const closeSearch = useCallback(() => setSearchOpen(false), []);
  const closeDrawer = useCallback(() => setDrawerFor(null), []);
  const expanded = sidebar === 'expanded';

  return (
    <div className="shell" data-sidebar={sidebar}>
      <aside className="rail" id="primary-rail" aria-label="Primary">
        <div className="rail-head">
          <Brand href="/app" />
          <button
            type="button"
            className="btn rail-toggle icon-btn"
            aria-expanded={expanded}
            aria-controls="primary-rail"
            aria-label={expanded ? 'Collapse sidebar' : 'Expand sidebar'}
            title={expanded ? 'Collapse sidebar' : 'Expand sidebar'}
            onClick={toggle}
          >
            <Icon name="chevronLeft" />
          </button>
        </div>
        <NavList pathname={pathname} />
        <p className="rail-foot">All calls are simulated until live calling is verified.</p>
      </aside>

      <div className="main-col">
        <header className="topbar">
          <button
            type="button"
            className="btn btn-secondary icon-btn topbar-menu"
            aria-label="Open navigation"
            aria-haspopup="dialog"
            onClick={() => setDrawerFor(pathname)}
          >
            <Icon name="menu" />
          </button>
          <button
            type="button"
            className="search-trigger"
            aria-haspopup="dialog"
            onClick={() => setSearchOpen(true)}
          >
            <Icon name="search" />
            <span>Search members, keys and pages…</span>
            <span className="kbd" aria-hidden="true">
              Ctrl&nbsp;K
            </span>
          </button>
          <div className="topbar-actions">{topbar}</div>
        </header>
        {notice ? (
          <p role="status" className="alert alert-warn">
            {notice}
          </p>
        ) : null}
        <main id="main" className="content" tabIndex={-1} key={pathname}>
          {children}
        </main>
        {footer}
      </div>

      <Dialog open={drawerOpen} onClose={closeDrawer} title="Navigation" className="drawer">
        <div className="rail">
          <NavList pathname={pathname} onNavigate={closeDrawer} />
        </div>
      </Dialog>
      <SearchPalette open={searchOpen} onClose={closeSearch} />
    </div>
  );
}
