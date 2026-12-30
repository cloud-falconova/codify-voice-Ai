import type { ReactNode } from 'react';
import { logoutAction, switchWorkspaceAction } from '@/server/actions/auth';
import type { Schemas } from '@/server/api';
import { authed, csrfFor, loadMe, requireSession } from '@/server/auth';
import { Footer } from '@/ui/Footer';
import { Icon } from '@/ui/Icon';
import { Shell } from '@/ui/Shell';

export const dynamic = 'force-dynamic';

const ROLE_LABEL: Record<string, string> = {
  owner: 'Owner',
  admin: 'Admin',
  operator: 'Operator',
  viewer: 'Viewer',
};

export default async function AppLayout({ children }: { children: ReactNode }) {
  const session = await requireSession();
  // Independent reads in parallel (no request waterfall).
  const [me, shell] = await Promise.all([
    loadMe(session),
    authed<Schemas['PreferenceOut']>('GET', '/v1/workspace/preferences/shell', session),
  ]);
  const csrf = csrfFor(session);
  const sidebar = shell.ok && shell.data.value?.sidebar === 'collapsed' ? 'collapsed' : 'expanded';
  const topbar = (
    <>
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
        <Icon name="user" />
        <span className="who-name">{String(me.user.name)}</span>
        <form action={logoutAction}>
          <input type="hidden" name="csrf" value={csrf} />
          <button type="submit" className="btn btn-secondary btn-small">
            Sign out
          </button>
        </form>
      </div>
    </>
  );
  return (
    <Shell
      initialSidebar={sidebar}
      sidebarVersion={shell.ok ? shell.data.version : 0}
      csrf={csrf}
      topbar={topbar}
      footer={<Footer />}
    >
      {children}
    </Shell>
  );
}
