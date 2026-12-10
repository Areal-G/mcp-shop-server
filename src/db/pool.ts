import pg from 'pg';

export type Db = pg.Pool;
export type Queryable = pg.Pool | pg.PoolClient;

/**
 * A connection pool. An idle connection can fail at any time (database restart, failover, an admin ending it);
 * pg reports that as an 'error' event, which would crash the process with no listener. The pool drops the broken
 * connection and opens a new one on the next query, so the event only needs to be reported.
 */
export function createPool(connectionString: string, onIdleError: (error: Error) => void = () => undefined): Db {
  const pool = new pg.Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    // A runaway query must not hold a connection forever.
    statement_timeout: 10_000,
    application_name: 'mcp-shop-server',
    // Every timestamp the server reads or writes is UTC, whatever the database's default time zone.
    options: '-c TimeZone=UTC',
  });
  pool.on('error', onIdleError);
  return pool;
}

/** The single row an INSERT ... RETURNING or a lookup by key must produce; a missing row is a bug, not data. */
export function onlyRow<T>(result: { rows: T[] }): T {
  const row = result.rows[0];
  if (row === undefined) throw new Error('Expected a row, got none');
  return row;
}

/** Runs `work` in a transaction; rolls back on any error and always releases the connection. */
export async function inTransaction<T>(db: Db, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
