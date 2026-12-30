import { forbidden } from '../lib/errors.ts';
import type { Actor, Role } from './context.ts';

/** Permission → minimum role. Roles are ordered owner > admin > operator > viewer. */
const PERMISSIONS = {
  'org.read': 'viewer',
  'agent.read': 'viewer',
  'agent.edit': 'admin',
  'agent.publish': 'admin',
  'agent.archive': 'admin',
  'rehearsal.run': 'operator',
  'calls.read': 'viewer',
  'calls.simulate': 'operator',
  'calls.manage_jobs': 'operator',
  'leads.read': 'viewer',
  'leads.review': 'operator',
  'contacts.view_full': 'operator',
  'routes.manage': 'admin',
  'sources.manage': 'admin',
  'billing.read': 'viewer',
  'billing.manage': 'owner',
  'settings.manage': 'admin',
  'members.manage': 'owner',
  'connectors.manage': 'admin',
  'exports.create': 'admin',
  'privacy.request': 'owner',
  'audit.read': 'admin',
  'developers.read': 'admin',
  'developers.manage': 'admin',
  'campaigns.read': 'viewer',
  'campaigns.manage': 'admin',
  'campaigns.launch': 'admin',
  'contacts.manage': 'operator',
  'credentials.manage': 'admin',
} as const satisfies Record<string, Role>;

export type Permission = keyof typeof PERMISSIONS;

const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2, owner: 3 };

export function can(role: Role, permission: Permission): boolean {
  return RANK[role] >= RANK[PERMISSIONS[permission]];
}

export function require(actor: Actor, permission: Permission): void {
  if (!can(actor.role, permission)) throw forbidden();
}
