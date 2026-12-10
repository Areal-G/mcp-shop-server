import { randomUUID } from 'node:crypto';
import type {
  CallToolResult,
  ClientCapabilities,
  InputRequiredResult,
  McpServer,
  RegisteredTool,
  ServerContext,
  ToolAnnotations,
} from '@modelcontextprotocol/server';
import type * as z from 'zod';
import { requestContext } from '../logger.js';
import { AppError } from '../platform/errors.js';
import { hitRateLimit } from '../platform/rate-limit.js';
import { callerKey, type ShopDeps } from './deps.js';

/**
 * Every tool goes through here: a per-caller rate limit before any work, one log line per call (never the
 * arguments: they hold emails and handles), and the error contract. Expected refusals (AppError) come back as a
 * tool error the model can act on; anything else is logged with its stack and the model sees only a request id.
 */

export interface ToolCall {
  ctx: ServerContext;
  deps: ShopDeps;
  requestId: string;
  /** Validated arguments, for binding a confirmation to exactly this call. */
  args: Record<string, unknown>;
  /** What a 2025-era client declared when it connected (2026 clients declare per request, in ctx). */
  connectedCapabilities: () => ClientCapabilities | undefined;
}

export type ToolReply<O> =
  { type: 'ok'; text: string; data: O } | { type: 'input_required'; result: InputRequiredResult };

export interface ToolSpec<I extends z.ZodObject, O extends z.ZodObject> {
  name: string;
  title: string;
  description: string;
  /**
   * Every call counts against the per-minute call limit. A checkout's first round also counts against the tighter
   * checkout limit; the round that carries the shopper's yes does not, so a confirmed checkout costs one.
   */
  limit: 'calls' | 'checkout';
  input: I;
  output: O;
  annotations: Omit<ToolAnnotations, 'title'>;
  run: (args: z.infer<I>, call: ToolCall) => Promise<ToolReply<z.infer<O>>>;
}

export function registerShopTool<I extends z.ZodObject, O extends z.ZodObject>(
  server: McpServer,
  deps: ShopDeps,
  spec: ToolSpec<I, O>,
): void {
  // The SDK types a callback's result against its outputSchema, which TypeScript cannot follow through a generic
  // schema. ToolSpec types each handler against its own schemas, and the SDK validates results at runtime.
  type RegisterView = (
    name: string,
    config: {
      title: string;
      description: string;
      inputSchema: z.ZodObject;
      outputSchema: z.ZodObject;
      annotations: ToolAnnotations;
    },
    callback: (args: Record<string, unknown>, ctx: ServerContext) => Promise<CallToolResult | InputRequiredResult>,
  ) => RegisteredTool;
  // eslint-disable-next-line @typescript-eslint/no-deprecated, @typescript-eslint/no-unnecessary-type-assertion
  const register = server.registerTool.bind(server) as unknown as RegisterView;

  register(
    spec.name,
    {
      title: spec.title,
      description: spec.description,
      inputSchema: spec.input,
      outputSchema: spec.output,
      annotations: {
        title: spec.title,
        openWorldHint: false,
        ...spec.annotations,
      },
    },
    (args, ctx) =>
      inRequestContext(() =>
        runTool(spec, deps, args as z.output<I>, ctx, () => {
          // The 2025-era handshake is the only place these are known for legacy clients.
          // eslint-disable-next-line @typescript-eslint/no-deprecated
          return server.server.getClientCapabilities();
        }),
      ),
  );
}

/** HTTP sets the request context per request; stdio gets one per call. */
export function inRequestContext<T>(work: () => Promise<T>): Promise<T> {
  return requestContext.getStore() ? work() : requestContext.run({ requestId: randomUUID(), caller: 'stdio' }, work);
}

async function runTool<I extends z.ZodObject, O extends z.ZodObject>(
  spec: ToolSpec<I, O>,
  deps: ShopDeps,
  args: z.infer<I>,
  ctx: ServerContext,
  connectedCapabilities: () => ClientCapabilities | undefined,
): Promise<CallToolResult | InputRequiredResult> {
  const started = performance.now();
  const requestId = requestContext.getStore()?.requestId ?? randomUUID();
  const ms = (): number => Math.round(performance.now() - started);
  try {
    const caller = callerKey();
    await hitRateLimit(deps.db, caller, 'calls', deps.limits.callsPerMinute);
    if (spec.limit === 'checkout' && !isFollowUp(args, ctx)) {
      await hitRateLimit(deps.db, caller, 'checkout', deps.limits.checkoutsPerMinute);
    }

    const reply = await spec.run(args, {
      ctx,
      deps,
      requestId,
      args,
      connectedCapabilities,
    });
    if (reply.type === 'input_required') {
      deps.logger.info({ tool: spec.name, ms: ms() }, 'tool call asked the shopper');
      return reply.result;
    }
    deps.logger.info({ tool: spec.name, ms: ms() }, 'tool call');
    return {
      content: [
        {
          type: 'text',
          text: `${reply.text}\n\n${JSON.stringify(reply.data)}`,
        },
      ],
      structuredContent: reply.data,
    };
  } catch (error) {
    if (error instanceof AppError) {
      deps.logger.info({ tool: spec.name, code: error.code, ms: ms() }, 'tool call refused');
      return errorResult(error.code, error.message, error.details);
    }
    deps.logger.error({ err: error, tool: spec.name }, 'tool call failed');
    return errorResult('internal', `Something went wrong on the shop's side (request ${requestId}). Try again.`, {
      request_id: requestId,
    });
  }
}

/** A round that answers an earlier one: sealed dialog state (verified by the SDK) or a confirmation token. */
function isFollowUp(args: Record<string, unknown>, ctx: ServerContext): boolean {
  return ctx.mcpReq.requestState() !== undefined || typeof args.confirmation === 'string';
}

/**
 * Errors go back as a result with isError, so the model can read them and correct itself: "[code] message", then
 * a JSON line for clients that parse it. No structuredContent: that must match the outputSchema, which describes
 * success.
 */
export function errorResult(code: string, message: string, details: Record<string, unknown>): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: `[${code}] ${message}\n${JSON.stringify({ error: { code, ...details } })}`,
      },
    ],
  };
}
