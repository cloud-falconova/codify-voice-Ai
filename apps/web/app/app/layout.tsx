import Link from 'next/link';
import type { ReactNode } from 'react';
import { logoutAction, switchWorkspaceAction } from '@/server/actions/auth';
import { csrfFor, loadMe, requireSession } from '@/server/auth';
import { Nav } from '@/ui/Nav';

export const dynamic = 'force-dynamic';

const ROLE_LABEL: Record<string, string> = {
  owner: 'Owner',
  admin: 'Admin',
  operator: 'Operator',
  viewer: 'Viewer',
};

export default async function AppLayout({ children }: { children: ReactNode }) {
  const session = await requireSession();
  const me = await loadMe(session);
  const csrf = csrfFor(session);
  return (
    <div className="shell">
      <header className="topbar">
        <Link href="/app" className="brand">
          <span className="dot" aria-hidden="true" /> codify<b>voice</b>
        </Link>
        {me.workspaces.length > 0 ? (
          <form action={switchWorkspaceAction} className="switcher">
            <input type="hidden" name="csrf" value={csrf} />
            <label htmlFor="ws" className="visually-hidden">
              Workspace
            </label>
            <select id="ws" name="org_id" defaultValue={me.workspace?.id ?? ''}>
              {me.workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name} · {ROLE_LABEL[w.role] ?? w.role}
                </option>
              ))}
            </select>
            <button type="submit" className="btn btn-secondary btn-small">
              Switch
            </button>
          </form>
        ) : null}
        <div className="who">
          <span>{me.user.name as string}</span>
          <form action={logoutAction}>
            <input type="hidden" name="csrf" value={csrf} />
            <button type="submit" className="btn btn-secondary btn-small">
              Sign out
            </button>
          </form>
        </div>
      </header>
      <div className="body">
        <Nav />
        <main id="main" className="content">
          {children}
        </main>
      </div>
    </div>
  );
}
