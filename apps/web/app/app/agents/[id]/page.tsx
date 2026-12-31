import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { connectionLabel, isTab, LIFECYCLE_LABEL, PURPOSE_LABEL } from '@/lib/agents';
import {
  archiveAgentAction,
  cloneAgentAction,
  pauseAgentAction,
  setCalendarAction,
} from '@/server/actions/agents';
import type { Schemas } from '@/server/api';
import { authed, csrfFor, loadMe, requireSession } from '@/server/auth';
import { AgentBuilder } from '@/ui/agents/Builder';
import { ActionForm, Field } from '@/ui/forms';
import { PageHeader } from '@/ui/PageHeader';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Agent builder' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function AgentPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const session = await requireSession();
  const [{ id }, { tab }, me] = await Promise.all([params, searchParams, loadMe(session)]);
  if (!UUID.test(id)) notFound();
  const base = `/v1/agents/${encodeURIComponent(id)}`;
  const [agent, catalog, validation, readiness, documents, connections] = await Promise.all([
    authed<Schemas['AgentOut']>('GET', base, session),
    authed<Schemas['AgentCatalogOut']>('GET', '/v1/agents/catalog', session),
    authed<Schemas['ValidationOut']>('GET', `${base}/validation`, session),
    authed<Schemas['ReadinessOut']>('GET', `${base}/readiness`, session),
    authed<Schemas['DocumentOut'][]>('GET', `${base}/documents`, session),
    authed<Schemas['ConnectionOut'][]>('GET', '/v1/workspace/connections', session),
  ]);
  if (!agent.ok && agent.status === 404) notFound();
  if (!agent.ok || !catalog.ok || !validation.ok || !readiness.ok || !documents.ok) {
    throw new Error('agent data unavailable');
  }
  const a = agent.data;
  const role = me.workspace?.role;
  const manager = role === 'owner' || role === 'admin';
  const csrf = csrfFor(session);
  const calendar = connections.ok ? connections.data.find((c) => c.kind === 'calendar') : undefined;
  return (
    <>
      <PageHeader
        title={a.name}
        description={
          <>
            {PURPOSE_LABEL[a.purpose]} · {LIFECYCLE_LABEL[a.lifecycle]} · You are editing the draft.
            Live conversations use{' '}
            {a.active_version ? `version ${a.active_version.version_number}` : 'no version yet'}.
          </>
        }
        crumbs={[
          { href: '/app', label: 'Workspace' },
          { href: '/app/agents', label: 'Agents' },
          { label: a.name },
        ]}
      />
      <AgentBuilder
        key={a.id}
        agent={a}
        catalog={catalog.data}
        validation={validation.data}
        readiness={readiness.data}
        documents={documents.data}
        csrf={csrf}
        canEdit={manager}
        canPublish={manager}
        initialTab={isTab(tab) ? tab : 'identity'}
        simulatedKinds={
          connections.ok ? connections.data.filter((c) => c.is_simulated).map((c) => c.kind) : []
        }
      />
      {manager ? (
        <section className="card stack" aria-labelledby="manage-h">
          <h2 id="manage-h">Manage</h2>
          <div className="manage-grid">
            {calendar ? (
              <div className="stack">
                <h3>Calendar connection</h3>
                <p className="muted">
                  {calendar.is_simulated ? 'Simulated calendar' : calendar.provider}:{' '}
                  <strong>{connectionLabel(calendar.status, calendar.is_simulated)}</strong>.{' '}
                  {calendar.status_reason}
                </p>
                <ActionForm
                  action={setCalendarAction}
                  csrf={csrf}
                  hidden={{ enabled: calendar.status === 'verified' ? 'false' : 'true' }}
                  submit={
                    calendar.status === 'verified'
                      ? 'Disconnect the simulated calendar'
                      : 'Connect the simulated calendar'
                  }
                  label="Calendar connection"
                />
              </div>
            ) : null}
            {a.active_version && a.lifecycle !== 'archived' ? (
              <div className="stack">
                <h3>{a.lifecycle === 'paused' ? 'Resume' : 'Pause'}</h3>
                <p className="muted">
                  {a.lifecycle === 'paused'
                    ? 'Paused agents do not answer. Resuming uses the live version again.'
                    : 'Pausing stops this agent answering without changing any version.'}
                </p>
                <ActionForm
                  action={pauseAgentAction}
                  csrf={csrf}
                  hidden={{ agent_id: a.id, paused: a.lifecycle === 'paused' ? 'false' : 'true' }}
                  submit={a.lifecycle === 'paused' ? 'Resume agent' : 'Pause agent'}
                  label={a.lifecycle === 'paused' ? 'Resume agent' : 'Pause agent'}
                />
              </div>
            ) : null}
            <div className="stack">
              <h3>Clone</h3>
              <p className="muted">Start a new draft from this agent&apos;s current draft.</p>
              <ActionForm
                action={cloneAgentAction}
                csrf={csrf}
                hidden={{ agent_id: a.id }}
                submit="Clone agent"
                label="Clone agent"
              />
            </div>
            {a.lifecycle !== 'archived' ? (
              <div className="stack">
                <h3>Archive</h3>
                <p className="muted">
                  Archiving stops edits and publishing. Versions and rehearsals are kept.
                </p>
                <ActionForm
                  action={archiveAgentAction}
                  csrf={csrf}
                  hidden={{ agent_id: a.id }}
                  submit="Archive agent"
                  label="Archive agent"
                  danger
                >
                  <Field
                    name="confirm_name"
                    label={`Type “${a.name}” to confirm`}
                    maxLength={60}
                    autoComplete="off"
                  />
                </ActionForm>
              </div>
            ) : null}
          </div>
        </section>
      ) : null}
    </>
  );
}
