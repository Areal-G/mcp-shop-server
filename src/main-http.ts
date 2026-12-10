import { setTimeout as sleep } from 'node:timers/promises';
import { createRuntime, runMain } from './bootstrap.js';
import { loadHttpConfig } from './config.js';
import { createApp } from './http/app.js';

/** Below compose's stop_grace_period (20 s), so the process ends itself before Docker kills it. */
const SHUTDOWN_GRACE_MS = 15_000;

runMain(async () => {
  const config = loadHttpConfig();
  const runtime = createRuntime(config);
  const { logger, db } = runtime;
  // Fail at start, not on the first request, when the database is unreachable.
  await db.query('SELECT 1');

  const { app, startDraining, close } = createApp({
    host: config.HOST,
    allowedHosts: config.ALLOWED_HOSTS,
    allowedOrigins: config.ALLOWED_ORIGINS,
    trustProxyHops: config.TRUST_PROXY_HOPS,
    httpRequestsPerMinute: config.RATE_LIMIT_HTTP_PER_MINUTE,
    webhookSecret: config.STRIPE_WEBHOOK_SECRET,
    deps: runtime.deps,
    db,
    logger,
  });

  // Express 5 hands a listen error (port in use) to this callback; without the check it would be logged as success.
  const server = app.listen(config.PORT, config.HOST, (error?: Error) => {
    if (error) {
      logger.fatal({ err: error, port: config.PORT }, 'cannot listen');
      process.exit(1);
    }
    logger.info(
      { url: `${config.PUBLIC_URL}/mcp`, stripe: config.STRIPE_API_BASE, holdMinutes: config.HOLD_MINUTES },
      'shop MCP server listening',
    );
  });

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down');
    setTimeout(() => {
      logger.error('shutdown took too long; exiting');
      process.exit(1);
    }, SHUTDOWN_GRACE_MS).unref();
    // 1. Readiness goes red first, so a load balancer stops sending new requests here.
    startDraining();
    await sleep(config.DRAIN_DELAY_MS);
    // 2. Stop taking connections and let the requests in flight finish.
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
      server.closeIdleConnections();
    });
    // 3. Then the MCP handler, the background jobs and the pool.
    await close();
    await runtime.close();
  };
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      shutdown(signal).then(
        () => process.exit(0),
        (error: unknown) => {
          logger.error({ err: error }, 'shutdown failed');
          process.exit(1);
        },
      );
    });
  }
});
