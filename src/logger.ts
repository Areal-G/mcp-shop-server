import { AsyncLocalStorage } from 'node:async_hooks';
import { pino, type Logger } from 'pino';
import type { LogLevel } from './config.js';

/** Per-request context: every log line written while handling a request carries its id. */
export interface RequestStore {
  requestId: string;
  /** Who is calling, for rate limits (platform/caller.ts): the client's address over HTTP, 'stdio' locally. */
  caller: string;
}

export const requestContext = new AsyncLocalStorage<RequestStore>();

const EMAIL_LIKE = /[^\s@"'<>()[\],;:]+@[^\s@"'<>()[\],;:]+\.[A-Za-z]{2,}/g;

/** Hides anything shaped like an email address (Stripe and Postgres messages can quote one back). */
export const scrubEmails = (text: string): string => text.replace(EMAIL_LIKE, '[email]');

/**
 * Errors keep what helps to debug them (type, message, code, stack, cause) and lose what can carry a shopper's
 * data: a Postgres error's `detail` is "Failing row contains (...)", with the email in it, and `where`,
 * `parameters` and the like can quote values too.
 */
export function serializeError(error: unknown, depth = 0): Record<string, unknown> {
  if (!(error instanceof Error)) return { message: scrubEmails(String(error)) };
  const fields = error as Error & { code?: unknown; status?: unknown; cause?: unknown };
  return {
    type: error.name,
    message: scrubEmails(error.message),
    ...(typeof fields.code === 'string' ? { code: fields.code } : {}),
    ...(typeof fields.status === 'number' ? { status: fields.status } : {}),
    ...(error.stack ? { stack: scrubEmails(error.stack) } : {}),
    ...(fields.cause !== undefined && depth < 3 ? { cause: serializeError(fields.cause, depth + 1) } : {}),
  };
}

/**
 * JSON logs on stderr. stdout belongs to the stdio transport, so nothing else may write there.
 * Logs never contain tool arguments (shoppers' emails), cart or order handles, or payment links; errors go through
 * serializeError.
 */
export function createLogger(level: LogLevel): Logger {
  return pino(
    {
      level,
      base: { service: 'mcp-shop-server' },
      timestamp: pino.stdTimeFunctions.isoTime,
      mixin: () => {
        const store = requestContext.getStore();
        return store ? { requestId: store.requestId } : {};
      },
      serializers: { err: serializeError },
      redact: {
        paths: ['authorization', '*.authorization', 'headers.authorization', 'args', '*.args', 'email', '*.email'],
        censor: '[redacted]',
      },
    },
    pino.destination(2),
  );
}

export type { Logger };
