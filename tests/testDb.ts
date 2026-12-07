import { Pool } from "pg";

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

export async function truncateAll(pool: Pool): Promise<void> {
  await pool.query("TRUNCATE idempotency_keys, ledger_entries, transfers, accounts RESTART IDENTITY CASCADE");
}
