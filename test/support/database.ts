import { randomBytes } from 'node:crypto';
import { createPool, type Db } from '../../src/db/pool.js';
import { migrate } from '../../src/db/migrate.js';
import { seed } from '../../src/db/seed.js';
import { TEST_APP_PASSWORD } from './global-setup.js';

export interface TestDatabase {
  /** Connected as the owner: for test setup and for looking at what the server did. */
  db: Db;
  /** Connected as shop_app, the limited role the server runs as. */
  appDb: Db;
  name: string;
  /** Connection string for the owner, for tests that need their own pool. */
  ownerUrl: string;
  drop: () => Promise<void>;
}

/**
 * A fresh database per test file, created from TEST_DATABASE_URL (a role allowed to CREATE DATABASE) and dropped
 * afterwards, so files can run in parallel without seeing each other's writes. Migrated and seeded as the owner,
 * like production; the server under test connects as shop_app, so missing grants fail the tests.
 */
export async function createTestDatabase(options: { seed?: boolean } = {}): Promise<TestDatabase> {
  const adminUrl = process.env.TEST_DATABASE_URL;
  if (!adminUrl) throw new Error('TEST_DATABASE_URL is not set (see README: Running the tests).');
  const name = `shop_test_${randomBytes(6).toString('hex')}`;
  const admin = createPool(adminUrl);
  await admin.query(`CREATE DATABASE ${name}`);
  const ownerUrl = new URL(adminUrl);
  ownerUrl.pathname = `/${name}`;
  const db = createPool(ownerUrl.href);
  try {
    await migrate(db);
    if (options.seed !== false) await seed(db);
  } catch (error) {
    await db.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
    throw error;
  }
  const appUrl = new URL(ownerUrl.href);
  appUrl.username = 'shop_app';
  appUrl.password = TEST_APP_PASSWORD;
  const appDb = createPool(appUrl.href);
  return {
    db,
    appDb,
    name,
    ownerUrl: ownerUrl.href,
    async drop() {
      await appDb.end();
      await db.end();
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}
