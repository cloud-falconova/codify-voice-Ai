import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { Schemas } from '@/server/api';
import { authed, csrfFor, loadMe, requireSession } from '@/server/auth';
import { History } from '@/ui/agents/History';
import { PageHeader } from '@/ui/PageHeader';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Agent history' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function AgentHistoryPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireSession();
  const [{ id }, me] = await Promise.all([params, loadMe(session)]);
  if (!UUID.test(id)) notFound();
  const base = `/v1/agents/${encodeURIComponent(id)}`;
  const [agent, versions, deployments] = await Promise.all([
    authed<Schemas['AgentOut']>('GET', base, session),
    authed<Schemas['VersionOut'][]>('GET', `${base}/versions`, session),
    authed<Schemas['DeploymentOut'][]>('GET', `${base}/deployments`, session),
  ]);
  if (!agent.ok && agent.status === 404) notFound();
  if (!agent.ok || !versions.ok || !deployments.ok) throw new Error('agent history unavailable');
  const role = me.workspace?.role;
  const manager = role === 'owner' || role === 'admin';
  const archived = agent.data.lifecycle === 'archived';
  return (
    <>
      <PageHeader
        title={`${agent.data.name}: history`}
        description="Every published version and every change of the live version, newest first."
        crumbs={[
          { href: '/app', label: 'Workspace' },
          { href: '/app/agents', label: 'Agents' },
          { href: `/app/agents/${id}`, label: agent.data.name },
          { label: 'History' },
        ]}
        actions={
          <Link className="btn btn-secondary" href={`/app/agents/${id}`}>
            Back to the builder
          </Link>
        }
      />
      <History
        agentId={id}
        versions={versions.data}
        deployments={deployments.data}
        csrf={csrfFor(session)}
        canPublish={manager && !archived}
        canEdit={manager && !archived}
      />
    </>
  );
}
