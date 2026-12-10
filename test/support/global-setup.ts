import { createPool } from '../../src/db/pool.js';

/** Password the integration tests give the runtime role (local test databases only). */
export const TEST_APP_PASSWORD = 'shop-app-test-password';

function adminPool() {
  const adminUrl = process.env.TEST_DATABASE_URL;
  if (!adminUrl) throw new Error('TEST_DATABASE_URL is not set (see README: Running the tests).');
  return createPool(adminUrl);
}

/**
 * Runs once before the integration tests. The runtime role belongs to the whole Postgres cluster, so it is
 * created and given a password here, once, instead of racing in every test file. The tests reset that role's
 * password, so they refuse to run against a cluster that holds the real shop database.
 */
export default async function setup(): Promise<() => Promise<void>> {
  const admin = adminPool();
  try {
    const { rows } = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'shop'");
    if (rows.length > 0) {
      throw new Error(
        'TEST_DATABASE_URL points at a Postgres that holds a "shop" database. The tests change the shop_app ' +
          'role, so use a separate, throwaway Postgres (see README: Running the tests).',
      );
    }
    await admin.query(`DO $$
      BEGIN
        CREATE ROLE shop_app NOLOGIN;
      EXCEPTION WHEN duplicate_object OR unique_violation THEN
        NULL;
      END
      $$`);
    await admin.query(`ALTER ROLE shop_app WITH LOGIN PASSWORD '${TEST_APP_PASSWORD}'`);
  } finally {
    await admin.end();
  }
  return teardown;
}

/** Drops test databases a crashed run left behind. */
async function teardown(): Promise<void> {
  const admin = adminPool();
  try {
    const { rows } = await admin.query<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE datname ~ '^shop_test_[0-9a-f]{12}$'",
    );
    for (const { datname } of rows) await admin.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}
