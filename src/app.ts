import { fakeAdapters, type Adapters } from './adapters/index.ts';
import { loadConfig, type AppConfig } from './config.ts';
import { Db } from './db/db.ts';
import { systemClock, type Clock } from './lib/clock.ts';
import type { Ctx } from './domain/context.ts';

export function createContext(
  opts: { config?: Partial<AppConfig>; adapters?: Partial<Adapters>; clock?: Clock } = {},
): Ctx {
  const config = loadConfig(opts.config);
  const db = new Db(config.databasePath);
  db.migrate();
  return { db, config, clock: opts.clock ?? systemClock, adapters: fakeAdapters(opts.adapters) };
}
