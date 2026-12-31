import type { Metadata } from 'next';
import Link from 'next/link';
import { LIFECYCLE_LABEL, LOCALE_NAME, PURPOSE_LABEL } from '@/lib/agents';
import { formatDateTime } from '@/lib/format';
import type { Schemas } from '@/server/api';
import { authed, loadMe, requireSession } from '@/server/auth';
import { Icon } from '@/ui/Icon';
import { PageHeader } from '@/ui/PageHeader';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Agents' };

const FILTERS = [
  { id: 'current', label: 'All current' },
  { id: 'live', label: 'Published' },
  { id: 'draft', label: 'Never published' },
  { id: 'paused', label: 'Paused' },
  { id: 'archived', label: 'Archived' },
] as const;
type Filter = (typeof FILTERS)[number]['id'];

const TONE: Record<Schemas['AgentListItemOut']['lifecycle'], string> = {
  draft: 'badge-neutral',
  active: 'badge-ok',
  paused: 'badge-warn',
  archived: 'badge-neutral',
};

export default async function AgentsPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; q?: string }>;
}) {
  const session = await requireSession();
  const [params, me] = await Promise.all([searchParams, loadMe(session)]);
  const status: Filter = FILTERS.some((f) => f.id === params.status)
    ? (params.status as Filter)
    : 'current';
  const q = (params.q ?? '').slice(0, 60);
  const query = new URLSearchParams({ status, ...(q ? { q } : {}) });
  const list = await authed<Schemas['AgentListItemOut'][]>('GET', `/v1/agents?${query}`, session);
  const role = me.workspace?.role;
  const canEdit = role === 'owner' || role === 'admin';
  return (
    <>
      <PageHeader
        title="Agents"
        description="Draft, rehearse and publish voice agents. Drafts never affect what is live until you publish."
        crumbs={[{ href: '/app', label: 'Workspace' }, { label: 'Agents' }]}
        actions={
          canEdit ? (
            <Link className="btn" href="/app/agents/new">
              <Icon name="plus" /> New agent
            </Link>
          ) : null
        }
      />
      <section className="card stack" aria-labelledby="agents-h">
        <h2 id="agents-h" className="visually-hidden">
          Agent list
        </h2>
        <nav aria-label="Filter agents" className="row">
          {FILTERS.map((f) => {
            const href = `/app/agents?${new URLSearchParams({ status: f.id, ...(q ? { q } : {}) })}`;
            return (
              <Link
                key={f.id}
                href={href}
                className="chip"
                aria-current={status === f.id ? 'page' : undefined}
              >
                {f.label}
              </Link>
            );
          })}
        </nav>
        <form method="get" className="inline" role="search" aria-label="Search agents">
          <input type="hidden" name="status" value={status} />
          <div className="field">
            <label htmlFor="agent-q">Search by name</label>
            <input id="agent-q" name="q" defaultValue={q} maxLength={60} className="input" />
          </div>
          <button type="submit" className="btn btn-secondary">
            Search
          </button>
        </form>
        {!list.ok ? (
          <p role="alert" className="alert alert-danger">
            {list.error.message}
          </p>
        ) : list.data.length === 0 ? (
          <div className="state">
            <p>
              {q
                ? `No agents match “${q}”.`
                : status === 'current'
                  ? 'No agents yet.'
                  : 'No agents in this view.'}
            </p>
            {canEdit && status === 'current' && !q ? (
              <Link className="btn" href="/app/agents/new">
                Create your first agent
              </Link>
            ) : null}
          </div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <caption className="visually-hidden">Agents</caption>
              <thead>
                <tr>
                  <th scope="col">Agent</th>
                  <th scope="col">Status</th>
                  <th scope="col">Live version</th>
                  <th scope="col">Draft checks</th>
                  <th scope="col">Languages</th>
                  <th scope="col">Last edited</th>
                </tr>
              </thead>
              <tbody>
                {list.data.map((a) => (
                  <tr key={a.id}>
                    <th scope="row">
                      <Link href={`/app/agents/${a.id}`}>{a.name}</Link>
                      <br />
                      <span className="muted">{PURPOSE_LABEL[a.purpose]}</span>
                    </th>
                    <td data-label="Status">
                      <span className={`badge ${TONE[a.lifecycle]}`}>
                        {LIFECYCLE_LABEL[a.lifecycle]}
                      </span>
                      {a.has_unpublished_changes && a.lifecycle !== 'archived' ? (
                        <>
                          <br />
                          <span className="muted">Unpublished changes</span>
                        </>
                      ) : null}
                    </td>
                    <td data-label="Live version">{a.live_version ? `v${a.live_version}` : '—'}</td>
                    <td data-label="Draft checks">
                      {a.blockers ? (
                        <span className="badge badge-warn">
                          {a.blockers} blocker{a.blockers === 1 ? '' : 's'}
                        </span>
                      ) : (
                        <span className="badge badge-ok">No blockers</span>
                      )}
                      {a.warnings ? (
                        <span className="muted">
                          {' '}
                          · {a.warnings} warning{a.warnings === 1 ? '' : 's'}
                        </span>
                      ) : null}
                    </td>
                    <td data-label="Languages">
                      {a.languages.map((code) => LOCALE_NAME[code] ?? code).join(', ')}
                    </td>
                    <td data-label="Last edited">
                      <time dateTime={a.draft_updated_at} suppressHydrationWarning>
                        {formatDateTime(a.draft_updated_at)}
                      </time>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
