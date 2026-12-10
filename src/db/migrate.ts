import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './pool.js';

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../db/migrations');
// Any constant works; it only has to be the same for every instance so two never migrate at once.
const LOCK_KEY = 4_721_993;

/**
 * Applies the SQL files in db/migrations in name order, each in its own transaction, once.
 * An advisory lock lets several instances start together without racing. Each applied file's checksum is kept,
 * and a file edited after it was applied stops the run: the database and the code would disagree about the schema.
 */
export async function migrate(db: Db, dir = MIGRATIONS_DIR): Promise<string[]> {
  const client = await db.connect();
  const applied: string[] = [];
  try {
    // A schema change may take longer than the pool's 10 s statement limit, but must not queue behind a long
    // transaction for ever while blocking everyone else: wait at most 30 s for each lock.
    await client.query(`SET statement_timeout = 0`);
    await client.query(`SET lock_timeout = '30s'`);
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Map(
      (await client.query<{ name: string; checksum: string }>('SELECT name, checksum FROM schema_migrations')).rows.map(
        (row) => [row.name, row.checksum],
      ),
    );
    const files = (await readdir(dir)).filter((file) => file.endsWith('.sql')).sort();
    for (const file of files) {
      const sql = await readFile(path.join(dir, file), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const previous = done.get(file);
      if (previous !== undefined) {
        if (previous !== checksum) {
          throw new Error(`Migration ${file} changed after it was applied. Add a new migration instead.`);
        }
        continue;
      }
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [file, checksum]);
        await client.query('COMMIT');
      } catch (error) {
        // A failed ROLLBACK (lost connection) must not hide the migration's own error.
        await client.query('ROLLBACK').catch(() => undefined);
        throw new Error(`Migration ${file} failed: ${(error as Error).message}`, { cause: error });
      }
      applied.push(file);
    }
    return applied;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
    await client.query('RESET statement_timeout; RESET lock_timeout').catch(() => undefined);
    client.release();
  }
}

/** Lets the runtime role (created by migration 0002) sign in, with the given password. */
export async function enableAppRole(db: Db, password: string): Promise<void> {
  const client = await db.connect();
  try {
    // ALTER ROLE takes no bind parameters; escapeLiteral quotes the password safely.
    await client.query(`ALTER ROLE shop_app WITH LOGIN PASSWORD ${client.escapeLiteral(password)}`);
  } finally {
    client.release();
  }
}

// `tsx src/db/migrate.ts` / `node dist/db/migrate.js`, as the database owner.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { createPool } = await import('./pool.js');
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const db = createPool(url);
  try {
    const applied = await migrate(db);
    console.error(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date.');
    if (process.env.APP_DB_PASSWORD) {
      await enableAppRole(db, process.env.APP_DB_PASSWORD);
      console.error('Runtime role shop_app can sign in.');
    }
  } finally {
    await db.end();
  }
}
