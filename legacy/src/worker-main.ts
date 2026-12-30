import { createContext } from './app.ts';
import { log } from './lib/log.ts';
import { startWorkerLoop } from './domain/worker.ts';

/** Separate worker process: durable DB queue (knowledge indexing, call jobs, retention). */
const ctx = createContext();
const stop = startWorkerLoop(ctx, Number(process.env.WORKER_INTERVAL_MS ?? 1000));
log('info', 'worker_started', { pid: process.pid });
const keepAlive = setInterval(() => {}, 1 << 30);
const shutdown = () => {
  stop();
  clearInterval(keepAlive);
  ctx.db.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
