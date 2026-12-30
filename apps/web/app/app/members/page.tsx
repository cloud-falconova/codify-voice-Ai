import { randomUUID } from 'node:crypto';
import { formatDate } from '@/lib/format';
import type { Metadata } from 'next';
import {
  changeRoleAction,
  inviteAction,
  removeMemberAction,
  revokeInvitationAction,
} from '@/server/actions/workspace';
import type { Schemas } from '@/server/api';
import { authed, csrfFor, loadMe, requireSession } from '@/server/auth';
import { PageHeader } from '@/ui/PageHeader';
import { ActionForm, Field, Select } from '@/ui/forms';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Members' };

const ROLES = [
  { value: 'viewer', label: 'Viewer: read only' },
  { value: 'operator', label: 'Operator: run calls and review leads' },
  { value: 'admin', label: 'Admin: build agents and manage settings' },
];

export default async function MembersPage() {
  const session = await requireSession();
  const me = await loadMe(session);
  const csrf = csrfFor(session);
  const owner = me.workspace?.role === 'owner';
  const members = await authed<Schemas['MemberOut'][]>('GET', '/v1/workspace/members', session);
  const invites = owner
    ? await authed<Schemas['InvitationOut'][]>('GET', '/v1/workspace/invitations', session)
    : null;
  return (
    <>
      <PageHeader
        title="Members"
        description="Who can work in this workspace, and what they can do."
        crumbs={[{ href: '/app', label: 'Workspace' }, { label: 'Members' }]}
      />
      <section className="card" aria-labelledby="members-h">
        <h2 id="members-h">People in this workspace</h2>
        {members.ok ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Email</th>
                  <th scope="col">Role</th>
                  {owner ? <th scope="col">Two-step</th> : null}
                  {owner ? <th scope="col">Actions</th> : null}
                </tr>
              </thead>
              <tbody>
                {members.data.map((m) => (
                  <tr key={m.user_id}>
                    <td>{m.name}</td>
                    <td>{m.email}</td>
                    <td>{m.role}</td>
                    {owner ? (
                      <td>
                        {m.mfa_enabled ? (
                          <span className="badge badge-ok">On</span>
                        ) : (
                          <span className="badge badge-warn">Off</span>
                        )}
                      </td>
                    ) : null}
                    {owner ? (
                      <td className="actions">
                        <ActionForm
                          action={changeRoleAction}
                          csrf={csrf}
                          submit="Change role"
                          className="inline"
                          label={`Change role for ${m.name}`}
                          hidden={{ user_id: m.user_id }}
                        >
                          <Select
                            name="role"
                            label={`Role for ${m.name}`}
                            defaultValue={m.role}
                            options={[{ value: 'owner', label: 'Owner' }, ...ROLES]}
                          />
                        </ActionForm>
                        <ActionForm
                          action={removeMemberAction}
                          csrf={csrf}
                          submit="Remove"
                          danger
                          className="inline"
                          label={`Remove ${m.name}`}
                          hidden={{ user_id: m.user_id }}
                        />
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="alert alert-danger">{members.error.message}</p>
        )}
      </section>
      {owner ? (
        <section className="card" aria-labelledby="invite-h">
          <h2 id="invite-h">Invite someone</h2>
          <ActionForm
            action={inviteAction}
            hidden={{ idem: randomUUID() }}
            csrf={csrf}
            submit="Send invitation"
            label="Invite"
          >
            <Field name="email" label="Email" type="email" inputMode="email" autoComplete="off" />
            <Select name="role" label="Role" options={ROLES} defaultValue="viewer" />
          </ActionForm>
          {invites?.ok && invites.data.length > 0 ? (
            <>
              <h3>Pending invitations</h3>
              <ul className="list">
                {invites.data.map((i) => (
                  <li key={i.id}>
                    <span>
                      {i.email} · {i.role}
                      <br />
                      <span className="muted">Expires {formatDate(i.expires_at)}</span>
                    </span>
                    <ActionForm
                      action={revokeInvitationAction}
                      csrf={csrf}
                      submit="Revoke"
                      danger
                      className="inline"
                      label={`Revoke invitation for ${i.email}`}
                      hidden={{ id: i.id }}
                    />
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </section>
      ) : (
        <p className="muted">Only workspace owners can invite people or change roles.</p>
      )}
    </>
  );
}
