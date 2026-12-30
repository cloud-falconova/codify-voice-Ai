import { randomUUID } from 'node:crypto';
import type { Metadata } from 'next';
import { createAgentAction } from '@/server/actions/agents';
import type { Schemas } from '@/server/api';
import { authed, csrfFor, loadMe, requireSession } from '@/server/auth';
import { PageHeader } from '@/ui/PageHeader';
import { ActionForm, Field } from '@/ui/forms';
import { WizardChoices } from '@/ui/agents/WizardChoices';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'New agent' };

export default async function NewAgentPage() {
  const session = await requireSession();
  const me = await loadMe(session);
  const role = me.workspace?.role;
  const crumbs = [
    { href: '/app', label: 'Workspace' },
    { href: '/app/agents', label: 'Agents' },
    { label: 'New agent' },
  ];
  if (role !== 'owner' && role !== 'admin') {
    return (
      <>
        <PageHeader title="New agent" crumbs={crumbs} />
        <p className="muted">Only owners and admins can create agents.</p>
      </>
    );
  }
  const catalog = await authed<Schemas['AgentCatalogOut']>('GET', '/v1/agents/catalog', session);
  if (!catalog.ok) throw new Error(`agent catalog unavailable (${catalog.status})`);
  return (
    <>
      <PageHeader
        title="New agent"
        description="Three quick steps. You get a starter draft you can edit, rehearse and publish when it is ready."
        crumbs={crumbs}
      />
      <section className="card wizard" aria-labelledby="wizard-h">
        <h2 id="wizard-h" className="visually-hidden">
          Create an agent
        </h2>
        <ActionForm
          action={createAgentAction}
          csrf={csrfFor(session)}
          hidden={{ idem: randomUUID() }}
          submit="Create draft"
          label="Create an agent"
        >
          <WizardChoices
            purposes={catalog.data.purposes}
            available={catalog.data.available_purposes}
            locales={catalog.data.locales}
          />
          <fieldset className="field wizard-step">
            <legend>
              <span className="step-index">Step 3 of 3</span> Name it
            </legend>
            <Field
              name="business_name"
              label="Business name callers will hear"
              maxLength={80}
              autoComplete="organization"
            />
            <Field
              name="name"
              label="Agent name (for your team)"
              maxLength={60}
              defaultValue="Front desk"
              autoComplete="off"
            />
          </fieldset>
        </ActionForm>
      </section>
    </>
  );
}
