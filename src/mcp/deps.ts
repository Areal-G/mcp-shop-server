import {
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  type ClientCapabilities,
  type RequestStateCodec,
  type ServerContext,
} from '@modelcontextprotocol/server';
import type { Db } from '../db/pool.js';
import { requestContext, type Logger } from '../logger.js';
import { Handles } from '../platform/handles.js';
import { deriveKey, type KeyPurpose } from '../platform/signing.js';
import type { StripeClient } from '../stripe/client.js';

/**
 * What a pending checkout confirmation carries between calls: the dialog's requestState, or the confirmation token
 * a client without dialogs passes back. Signed with a key only this server has; it holds no secrets.
 */
export interface CheckoutState {
  cartId: string;
  argsHash: string;
  /** The exact lines, prices and email the shopper is asked about, and the cart's checkout count. */
  fingerprint: string;
  issuedAt: number;
}

/** How long a shopper has to answer the checkout question. */
export const CONFIRM_WINDOW_MS = 10 * 60_000;

export interface ShopDeps {
  db: Db;
  logger: Logger;
  stripe: StripeClient;
  handles: Handles;
  holdMinutes: number;
  /** Base for the URLs Stripe sends the shopper back to. */
  publicUrl: string;
  limits: { callsPerMinute: number; checkoutsPerMinute: number; openCheckouts: number };
  /** Seals the state of a confirmation dialog (MCP requestState). */
  requestState: RequestStateCodec<CheckoutState>;
  /** Seals the confirmation token for clients that cannot show a dialog. */
  confirmations: RequestStateCodec<CheckoutState>;
}

export interface DepsOptions {
  db: Db;
  logger: Logger;
  stripe: StripeClient;
  signingSecret: string;
  holdMinutes: number;
  publicUrl: string;
  callsPerMinute: number;
  checkoutsPerMinute: number;
  /** Unpaid checkouts one caller may have open at once. */
  openCheckouts: number;
}

export function createDeps(options: DepsOptions): ShopDeps {
  // Each use gets its own key, so a value made for one can never be accepted as the other.
  const codec = (purpose: KeyPurpose, ttlSeconds: number) =>
    createRequestStateCodec<CheckoutState>({
      key: new Uint8Array(deriveKey(options.signingSecret, purpose)),
      ttlSeconds,
    });
  return {
    db: options.db,
    logger: options.logger,
    stripe: options.stripe,
    handles: new Handles(options.signingSecret),
    holdMinutes: options.holdMinutes,
    publicUrl: options.publicUrl.replace(/\/+$/, ''),
    limits: {
      callsPerMinute: options.callsPerMinute,
      checkoutsPerMinute: options.checkoutsPerMinute,
      openCheckouts: options.openCheckouts,
    },
    // Twice the window, so a late answer gets the shop's own "confirmation expired" message, not a protocol error.
    requestState: codec('request-state/start_checkout', (2 * CONFIRM_WINDOW_MS) / 1000),
    confirmations: codec('confirmation/start_checkout', (2 * CONFIRM_WINDOW_MS) / 1000),
  };
}

/** The caller for rate limits: set per HTTP request by the app (see platform/caller.ts), 'stdio' locally. */
export function callerKey(): string {
  return requestContext.getStore()?.caller ?? 'stdio';
}

/**
 * True when the client can show the shopper a form (MCP form elicitation). A 2026-07-28 client says so on every
 * request; a 2025-era client said so once when it connected (over stateless HTTP that is never known, so those
 * clients confirm in the chat instead).
 */
export function clientCanElicit(ctx: ServerContext, connected: ClientCapabilities | undefined): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const capabilities = (envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined) ?? connected;
  const elicitation = capabilities?.elicitation;
  if (!elicitation) return false;
  // `{}` predates the form/url split and means form support; URL-only clients cannot show a yes/no form.
  return Object.keys(elicitation).length === 0 || 'form' in elicitation;
}
