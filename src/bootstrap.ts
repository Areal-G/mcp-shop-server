import { pino } from 'pino';
import type { StdioConfig } from './config.js';
import { createPool, type Db } from './db/pool.js';
import { createLogger, serializeError, type Logger } from './logger.js';
import { createDeps, type ShopDeps } from './mcp/deps.js';
import { sweepExpired } from './shop/checkout.js';
import { purgeOld } from './shop/housekeeping.js';
import { createStripeClient, type StripeClient } from './stripe/client.js';

/** What both entry points start with: logger, pool, Stripe client, the tools' dependencies and the background jobs. */
export interface Runtime {
  logger: Logger;
  db: Db;
  stripe: StripeClient;
  deps: ShopDeps;
  /** Stops the background jobs, waits for a running one to finish, then closes the pool. */
  close: () => Promise<void>;
}

const SWEEP_INTERVAL_MS = 30_000;
const HOUSEKEEPING_INTERVAL_MS = 10 * 60_000;
const FIRST_HOUSEKEEPING_MS = 30_000;

/** Runs `job` on a timer, never two at once; `stop` waits for the run in progress. */
function every(intervalMs: number, job: () => Promise<void>, firstAfterMs = intervalMs) {
  let running: Promise<void> | undefined;
  let stopped = false;
  const run = (): void => {
    if (running || stopped) return;
    running = job().finally(() => {
      running = undefined;
    });
  };
  const first = setTimeout(run, firstAfterMs);
  const timer = setInterval(run, intervalMs);
  first.unref();
  timer.unref();
  return async (): Promise<void> => {
    stopped = true;
    clearTimeout(first);
    clearInterval(timer);
    await running;
  };
}

export function createRuntime(config: StdioConfig): Runtime {
  const logger = createLogger(config.LOG_LEVEL);
  const db = createPool(config.DATABASE_URL, (error) => {
    logger.error({ err: error }, 'idle database connection failed');
  });
  const stripe = createStripeClient({ apiBase: config.STRIPE_API_BASE, secretKey: config.STRIPE_SECRET_KEY });
  const deps = createDeps({
    db,
    logger,
    stripe,
    signingSecret: config.SIGNING_SECRET,
    holdMinutes: config.HOLD_MINUTES,
    publicUrl: config.PUBLIC_URL,
    callsPerMinute: config.RATE_LIMIT_CALLS_PER_MINUTE,
    checkoutsPerMinute: config.RATE_LIMIT_CHECKOUTS_PER_MINUTE,
    openCheckouts: config.MAX_OPEN_CHECKOUTS_PER_CALLER,
  });

  // Holds that ran out are released within about SWEEP_INTERVAL_MS of their end. Several instances (and stdio
  // processes) may sweep at once: each claims its orders with SKIP LOCKED.
  const stopSweep = every(
    SWEEP_INTERVAL_MS,
    () =>
      sweepExpired(db, stripe, logger).then(
        (released) => {
          if (released > 0) logger.info({ released }, 'released expired holds');
        },
        (error: unknown) => {
          logger.warn({ err: error }, 'hold sweep failed');
        },
      ),
    SWEEP_INTERVAL_MS,
  );
  const stopHousekeeping = every(
    HOUSEKEEPING_INTERVAL_MS,
    () =>
      purgeOld(db).then(
        (carts) => {
          if (carts > 0) logger.info({ carts }, 'removed abandoned carts');
        },
        (error: unknown) => {
          logger.warn({ err: error }, 'housekeeping failed');
        },
      ),
    FIRST_HOUSEKEEPING_MS,
  );

  return {
    logger,
    db,
    stripe,
    deps,
    async close() {
      await Promise.all([stopSweep(), stopHousekeeping()]);
      await db.end();
    },
  };
}

/**
 * Runs an entry point's startup. A failure, there or later, is logged as one JSON line on stderr (with its stack
 * and cause) and ends the process with code 1.
 */
export function runMain(main: () => void | Promise<void>): void {
  const fatal = pino(
    { base: { service: 'mcp-shop-server' }, timestamp: pino.stdTimeFunctions.isoTime },
    pino.destination(2),
  );
  const die = (message: string) => (error: unknown) => {
    fatal.fatal({ err: serializeError(error) }, message);
    process.exit(1);
  };
  process.on('unhandledRejection', die('unhandled promise rejection'));
  process.on('uncaughtException', die('uncaught exception'));
  Promise.resolve().then(main).catch(die('could not start'));
}
