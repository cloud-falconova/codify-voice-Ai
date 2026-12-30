import { randomUUID } from 'node:crypto';
import { formatDate } from '@/lib/format';
import type { Metadata } from 'next';
import {
  createApiKeyAction,
  revokeApiKeyAction,
  rotateApiKeyAction,
} from '@/server/actions/workspace';
import type { Schemas } from '@/server/api';
import { authed, csrfFor, loadMe, requireSession } from '@/server/auth';
import { PageHeader } from '@/ui/PageHeader';
import { ActionForm, Checkbox, Field, Reveal, Select } from '@/ui/forms';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Developers' };

const SCOPES = [
  { value: 'read', label: 'Read agents, calls, leads, metrics and balance (always included)' },
  { value: 'calls:write', label: 'Queue and cancel consented calls' },
  { value: 'agents:write', label: 'Edit drafts and publish with preview and confirm' },
];

export default async function DevelopersPage() {
  const session = await requireSession();
  const me = await loadMe(session);
  const csrf = csrfFor(session);
  const role = me.workspace?.role;
  if (role !== 'owner' && role !== 'admin') {
    return (
      <>
        <PageHeader
          title="Developers"
          description="API keys for connecting your CRM, backend or scripts. Every key is scoped and logged."
          crumbs={[{ href: '/app', label: 'Workspace' }, { label: 'Developers' }]}
        />
        <p className="muted">Only owners and admins can manage API keys.</p>
      </>
    );
  }
  const keys = await authed<Schemas['ApiKeyOut'][]>('GET', '/v1/workspace/api-keys', session);
  return (
    <>
      <PageHeader
        title="Developers"
        description="API keys for connecting your CRM, backend or scripts. Every key is scoped and logged."
        crumbs={[{ href: '/app', label: 'Workspace' }, { label: 'Developers' }]}
      />
      <section className="card" aria-labelledby="new-key-h">
        <h2 id="new-key-h">Create an API key</h2>
        <ActionForm
          action={createApiKeyAction}
          hidden={{ idem: randomUUID() }}
          csrf={csrf}
          submit="Create key"
          label="Create key"
        >
          <Field name="name" label="Key name" maxLength={60} autoComplete="off" />
          <fieldset className="field">
            <legend>Permissions</legend>
            {SCOPES.map((s) => (
              <div className="field-check" key={s.value}>
                <input
                  id={`scope-${s.value}`}
                  type="checkbox"
                  name="scopes"
                  value={s.value}
                  defaultChecked={s.value === 'read'}
                  disabled={s.value === 'read'}
                />
                <label htmlFor={`scope-${s.value}`}>{s.label}</label>
              </div>
            ))}
          </fieldset>
          <Checkbox
            name="calling_consent_attested"
            label="Calls placed with this key only reach people who consented (required for calls)"
          />
          <Select
            name="expires_in_days"
            label="Expires after"
            defaultValue="90"
            options={[
              { value: '30', label: '30 days' },
              { value: '90', label: '90 days' },
              { value: '365', label: '1 year' },
            ]}
          />
          <Reveal
            name="token"
            label="Your new API key"
            note="Copy it now. It is shown once and stored only as a hash."
          />
        </ActionForm>
      </section>
      <section className="card" aria-labelledby="keys-h">
        <h2 id="keys-h">Keys</h2>
        {keys.ok && keys.data.length > 0 ? (
          <ul className="list">
            {keys.data.map((k) => (
              <li key={k.id}>
                <span>
                  <strong>{k.name}</strong> <code>cvk_{k.prefix}_…</code>
                  <br />
                  <span className="muted">
                    {k.scopes.join(', ')} ·{' '}
                    {k.state === 'revoked'
                      ? 'Revoked'
                      : k.state === 'expired'
                        ? `Expired ${formatDate(k.expires_at)}`
                        : `Expires ${formatDate(k.expires_at)}`}
                  </span>
                </span>
                {k.state === 'expired' ? (
                  <span className="badge badge-warn">Expired · create a new key</span>
                ) : null}
                {k.state !== 'active' ? null : (
                  <span className="row">
                    <ActionForm
                      action={rotateApiKeyAction}
                      csrf={csrf}
                      submit="Rotate"
                      className="inline"
                      label={`Rotate ${k.name}`}
                      hidden={{ id: k.id }}
                    >
                      <Reveal
                        name="token"
                        label="New secret"
                        note="Copy it now. The previous secret has stopped working."
                      />
                    </ActionForm>
                    <ActionForm
                      action={revokeApiKeyAction}
                      csrf={csrf}
                      submit="Revoke"
                      danger
                      className="inline"
                      label={`Revoke ${k.name}`}
                      hidden={{ id: k.id }}
                    />
                  </span>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">No keys yet.</p>
        )}
      </section>
    </>
  );
}
