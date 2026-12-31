import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { Schemas } from '@/server/api';
import { authed, csrfFor, loadMe, requireSession } from '@/server/auth';
import { RehearsalStudio } from '@/ui/agents/Rehearsal';
import { PageHeader } from '@/ui/PageHeader';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Rehearse' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function RehearsePage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireSession();
  const [{ id }, me] = await Promise.all([params, loadMe(session)]);
  if (!UUID.test(id)) notFound();
  const base = `/v1/agents/${encodeURIComponent(id)}`;
  const [agent, catalog, versions, latest] = await Promise.all([
    authed<Schemas['AgentOut']>('GET', base, session),
    authed<Schemas['AgentCatalogOut']>('GET', '/v1/agents/catalog', session),
    authed<Schemas['VersionOut'][]>('GET', `${base}/versions`, session),
    authed<Schemas['EvaluationOut'] | null>('GET', `${base}/evaluations/latest`, session),
  ]);
  if (!agent.ok && agent.status === 404) notFound();
  if (!agent.ok || !catalog.ok || !versions.ok) throw new Error('rehearsal data unavailable');
  const role = me.workspace?.role;
  const canRun = role !== 'viewer' && agent.data.lifecycle !== 'archived';
  return (
    <>
      <PageHeader
        title={`Rehearse ${agent.data.name}`}
        description="Talk to the agent as a caller would, see a trace for every reply and run the evaluation suite."
        crumbs={[
          { href: '/app', label: 'Workspace' },
          { href: '/app/agents', label: 'Agents' },
          { href: `/app/agents/${id}`, label: agent.data.name },
          { label: 'Rehearse' },
        ]}
        actions={
          <Link className="btn btn-secondary" href={`/app/agents/${id}`}>
            Back to the builder
          </Link>
        }
      />
      <RehearsalStudio
        agentId={id}
        catalog={catalog.data}
        versions={versions.data}
        csrf={csrfFor(session)}
        canRun={canRun}
        latestEvaluation={latest.ok ? latest.data : null}
      />
    </>
  );
}
