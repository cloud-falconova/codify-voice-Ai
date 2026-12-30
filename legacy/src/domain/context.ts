import type { AppConfig } from '../config.ts';
import type { Db } from '../db/db.ts';
import type { Clock } from '../lib/clock.ts';
import type { Adapters } from '../adapters/index.ts';

export type Role = 'owner' | 'admin' | 'operator' | 'viewer';
export const ROLES: readonly Role[] = ['owner', 'admin', 'operator', 'viewer'];

/** Shared dependencies for every domain service (UI, REST and worker use the same layer). */
export interface Ctx {
  db: Db;
  clock: Clock;
  config: AppConfig;
  adapters: Adapters;
}

/** Authenticated principal. org_id always comes from verified membership, never the client. */
export interface Actor {
  userId: string;
  orgId: string;
  role: Role;
  source: 'web' | 'api' | 'system' | 'worker' | 'webhook';
}

export const systemActor = (orgId: string, source: Actor['source'] = 'system'): Actor => ({
  userId: 'system',
  orgId,
  role: 'owner',
  source,
});

export const nowIso = (ctx: Ctx): string => ctx.clock.now().toISOString();
