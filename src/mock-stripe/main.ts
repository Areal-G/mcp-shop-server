import { pino } from 'pino';
import * as z from 'zod';
import { createMockStripe } from './app.js';

/**
 * The mock Stripe as its own service (docker compose runs it next to the shop). A test double: it takes no money,
 * its /test routes have no sign-in, and it listens on 127.0.0.1 unless HOST says otherwise.
 */
const logger = pino(
  { base: { service: 'mock-stripe' }, timestamp: pino.stdTimeFunctions.isoTime },
  pino.destination(2),
);

const Env = z.object({
  PORT: z.coerce.number().int().min(1).max(65_535).default(12111),
  HOST: z.string().default('127.0.0.1'),
  STRIPE_SECRET_KEY: z.string().min(1),
  STRIPE_WEBHOOK_SECRET: z.string().min(1),
  WEBHOOK_URL: z.url(),
  PUBLIC_URL: z.url().optional(),
});

const parsed = Env.safeParse(
  Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined && value !== '')),
);
if (!parsed.success) {
  logger.fatal(
    { problems: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`) },
    'bad config',
  );
  process.exit(1);
}
const env = parsed.data;

const mock = createMockStripe({
  secretKey: env.STRIPE_SECRET_KEY,
  webhookSecret: env.STRIPE_WEBHOOK_SECRET,
  webhookUrl: env.WEBHOOK_URL,
  publicUrl: env.PUBLIC_URL ?? `http://localhost:${env.PORT}`,
  log: (level, message) => {
    logger[level](message);
  },
});
const server = mock.app.listen(env.PORT, env.HOST, (error?: Error) => {
  if (error) {
    logger.fatal({ err: error }, 'cannot listen');
    process.exit(1);
  }
  logger.info({ port: env.PORT, webhooks: env.WEBHOOK_URL }, 'mock Stripe listening');
});
const stop = (): void => {
  mock.close();
  server.close(() => process.exit(0));
  server.closeIdleConnections();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
