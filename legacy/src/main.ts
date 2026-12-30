import { createContext } from './app.ts';
import { createAppServer } from './http/server.ts';
import { log } from './lib/log.ts';
import { startWorkerLoop } from './domain/worker.ts';

const ctx = createContext();
const { server } = createAppServer(ctx);
const stopWorker = ctx.config.workerInline ? startWorkerLoop(ctx) : () => {};
server.listen(ctx.config.port, ctx.config.host, () => {
  log('info', 'listening', {
    url: `http://${ctx.config.host}:${ctx.config.port}`,
    workerInline: ctx.config.workerInline,
    env: ctx.config.env,
  });
  if (!process.env.APP_SECRET_KEY)
    log(
      'warn',
      'APP_SECRET_KEY not set: using an ephemeral key; sessions and stored secrets reset on restart',
    );
});
const shutdown = () => {
  stopWorker();
  server.close(() => {
    ctx.db.close();
    process.exit(0);
  });
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
