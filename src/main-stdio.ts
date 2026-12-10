import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createRuntime, runMain } from './bootstrap.js';
import { loadStdioConfig } from './config.js';
import { buildServer } from './mcp/server.js';

/**
 * Local mode for Claude Desktop / Claude Code: the client starts this process and talks over stdin/stdout. Logs go
 * to stderr only. Payments still complete through the webhook, so the HTTP server (or the compose stack) must be
 * running to receive them; this process also sweeps expired holds, which settles any payment whose webhook it missed.
 */
const SHUTDOWN_GRACE_MS = 10_000;

runMain(async () => {
  const config = loadStdioConfig();
  const runtime = createRuntime(config);
  // Fail at start, not on the first tool call, when the database is unreachable.
  await runtime.db.query('SELECT 1');

  const handle = serveStdio(() => buildServer(runtime.deps));
  runtime.logger.info('shop MCP server on stdio');

  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), SHUTDOWN_GRACE_MS).unref();
    handle
      .close()
      .then(() => runtime.close())
      .then(
        () => process.exit(0),
        (error: unknown) => {
          runtime.logger.error({ err: error }, 'shutdown failed');
          process.exit(1);
        },
      );
  };
  process.stdin.on('end', stop);
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
});
