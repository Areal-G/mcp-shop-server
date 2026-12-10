import { randomUUID } from 'node:crypto';
import { createMcpExpressApp } from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { Db } from '../db/pool.js';
import { requestContext, type Logger } from '../logger.js';
import type { ShopDeps } from '../mcp/deps.js';
import { buildServer } from '../mcp/server.js';
import { callerFromIp } from '../platform/caller.js';
import { AppError } from '../platform/errors.js';
import { getOrder } from '../shop/checkout.js';
import { handleWebhook } from '../stripe/webhook.js';

export interface AppOptions {
  host: string;
  allowedHosts: string[];
  /** Full origins (scheme://host:port) a browser may call /mcp from; empty refuses every browser request. */
  allowedOrigins: string[];
  /** Express "trust proxy" hop count, so rate limits key on the real client address behind a proxy. */
  trustProxyHops: number;
  /** Every HTTP request, per client address, per minute (in memory, per instance). */
  httpRequestsPerMinute: number;
  webhookSecret: string;
  deps: ShopDeps;
  db: Db;
  logger: Logger;
}

export interface App {
  app: Express;
  startDraining: () => void;
  close: () => Promise<void>;
}

const PROBES = new Set(['/healthz', '/readyz']);

/** A fixed one-minute window per caller, kept in memory: a first line against floods on every route. */
function httpLimiter(perMinute: number) {
  let window = 0;
  let hits = new Map<string, number>();
  return (caller: string): boolean => {
    const now = Math.floor(Date.now() / 60_000);
    if (now !== window) {
      window = now;
      hits = new Map();
    }
    const count = (hits.get(caller) ?? 0) + 1;
    hits.set(caller, count);
    return count <= perMinute;
  };
}

/** The status a body-parser error carries (413 too large, 400 bad JSON), or 500 for anything else. */
function clientErrorStatus(error: unknown): number {
  const status = (error as { status?: unknown; statusCode?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 500 ? status : 500;
}

/**
 * Four things on one port:
 *   /mcp                the MCP endpoint (no sign-in: a shop is public; carts are protected by their handles)
 *   /webhooks/stripe    Stripe's signed events, read as raw bytes because the signature covers them exactly
 *   /checkout/return    where Stripe sends the shopper back: the order's status as JSON
 *   /healthz, /readyz   liveness and readiness
 * The MCP part keeps no sessions (MCP 2026-07-28 is stateless), so instances scale horizontally.
 */
export function createApp(options: AppOptions): App {
  const { logger, deps } = options;
  let draining = false;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', options.trustProxyHops);
  const allow = httpLimiter(options.httpRequestsPerMinute);

  app.use((req: Request, res: Response, next: NextFunction) => {
    const requestId = randomUUID();
    const started = performance.now();
    const store = { requestId, caller: callerFromIp(req.ip) };
    res.set('X-Request-Id', requestId);
    res.on('finish', () => {
      requestContext.run(store, () => {
        const line = {
          method: req.method,
          path: req.path,
          status: res.statusCode,
          ms: Math.round(performance.now() - started),
        };
        // Docker's healthcheck alone would write a line every few seconds.
        if (PROBES.has(req.path)) logger.debug(line, 'http request');
        else logger.info(line, 'http request');
      });
    });
    if (!PROBES.has(req.path) && !allow(store.caller)) {
      res.status(429).set('Retry-After', '60').json({ error: 'rate_limited' });
      return;
    }
    requestContext.run(store, next);
  });

  app.get('/healthz', (_req: Request, res: Response) => {
    res.json({ status: 'ok' });
  });
  app.get('/readyz', async (_req: Request, res: Response) => {
    if (draining) {
      res.status(503).json({ status: 'shutting down' });
      return;
    }
    try {
      await options.db.query('SELECT 1');
      res.json({ status: 'ready' });
    } catch (error) {
      logger.warn({ err: error }, 'readiness check failed');
      res.status(503).json({ status: 'database unavailable' });
    }
  });

  // Before any JSON parser: the signature is over the exact bytes Stripe sent.
  app.post(
    '/webhooks/stripe',
    express.raw({ type: '*/*', limit: '256kb' }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const result = await handleWebhook(
          options.db,
          logger,
          options.webhookSecret,
          body,
          req.header('stripe-signature'),
        );
        res.status(result.status).json(result.body);
      } catch (error) {
        next(error);
      }
    },
  );

  app.get('/checkout/return', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ref = typeof req.query.order_ref === 'string' ? req.query.order_ref : '';
      const order = await getOrder(options.db, deps.handles.open('order', ref));
      res.set('Cache-Control', 'no-store').json({ order: order.number, status: order.status });
    } catch (error) {
      if (error instanceof AppError) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      next(error);
    }
  });

  // MCP clients are not web pages: a request a browser marks with an Origin header is refused unless that exact
  // origin (scheme, host and port) is allowed. The SDK's own check below compares host names only.
  const origins = new Set(options.allowedOrigins);
  app.use('/mcp', (req: Request, res: Response, next: NextFunction) => {
    const origin = req.header('origin');
    if (origin !== undefined && !origins.has(origin)) {
      res.status(403).json({ error: 'origin_not_allowed' });
      return;
    }
    next();
  });

  // DNS-rebinding protection (Host header) and the JSON parser apply to the MCP endpoint.
  const mcpApp = createMcpExpressApp({
    host: options.host,
    allowedHosts: options.allowedHosts,
    // Without a list the SDK allows only localhost origins; with one, the exact check above already ran.
    ...(origins.size > 0 ? { allowedOrigins: [...origins].map((origin) => new URL(origin).hostname) } : {}),
    jsonLimit: '64kb',
  });
  const handler = createMcpHandler(() => buildServer(deps), {
    responseMode: 'json',
    // Only the SDK's message text: its other arguments can hold whole JSON-RPC messages, with emails and handles.
    logger: {
      debug: (message: unknown) => {
        logger.debug({ sdk: typeof message === 'string' ? message : 'debug' }, 'MCP SDK');
      },
      warn: (message: unknown) => {
        logger.warn({ sdk: typeof message === 'string' ? message : 'warning' }, 'MCP SDK warning');
      },
    },
    legacy: 'stateless',
    onerror: (error) => {
      logger.error({ err: error }, 'MCP transport error');
    },
  });
  const node = toNodeHandler(handler);
  mcpApp.all('/mcp', (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(node(req, res, req.body)).catch(next);
  });
  app.use(mcpApp);

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = clientErrorStatus(error);
    // A client's malformed or oversized request is its problem, not an alert.
    if (status < 500) logger.warn({ status, type: (error as { type?: unknown }).type }, 'bad request');
    else logger.error({ err: error }, 'unhandled request error');
    if (!res.headersSent)
      res.status(status).json({ error: status === 413 ? 'too_large' : status < 500 ? 'bad_request' : 'server_error' });
  });

  return {
    app,
    startDraining: () => {
      draining = true;
    },
    close: () => handler.close(),
  };
}
