import { Client, Pool } from "pg";

// Tests wipe tables, so they must never point at the dev database.
// No user in the URL: pg falls back to the OS user, like psql does.
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://localhost:5433/ledger_test";

export function assertIsTestDatabase(url: string): string {
  const name = new URL(url).pathname.slice(1);
  if (!name.endsWith("_test")) {
    throw new Error(`Refusing to run tests against "${name}": database name must end in _test`);
  }
  return name;
}

/** The same server and credentials as `url`, but a different database. */
export function withDatabaseName(url: string, name: string): string {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
}

/** Creates the (test) database in `url` if it doesn't exist yet. */
export async function ensureTestDatabase(url: string): Promise<void> {
  const dbName = assertIsTestDatabase(url);
  // CREATE DATABASE can't run while connected to the database being created,
  // so connect to the built-in "postgres" database on the same server.
  const admin = new Client({ connectionString: withDatabaseName(url, "postgres") });
  await admin.connect();
  try {
    const { rowCount } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [dbName]);
    if (rowCount === 0) {
      // Identifiers can't be query parameters; dbName is checked above and quoted here.
      await admin.query(`CREATE DATABASE "${dbName.replace(/"/g, '""')}"`);
    }
  } finally {
    await admin.end();
  }
}

/** Drops every table, including schema_migrations, leaving an empty database. */
export async function wipeSchema(pool: Pool): Promise<void> {
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
}

export async function truncateAll(pool: Pool): Promise<void> {
  await pool.query("TRUNCATE idempotency_keys, ledger_entries, transfers, accounts RESTART IDENTITY CASCADE");
}
