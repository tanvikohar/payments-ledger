import { Pool } from "pg";
import { runMigrations } from "../src/migrate";
import { ensureTestDatabase, TEST_DATABASE_URL, wipeSchema } from "./testDb";

/**
 * Runs once before the whole test suite: makes sure the test database exists,
 * wipes it, and applies every migration with the same runner production uses.
 * Each run starts from exactly the schema in migrations/, never from leftovers
 * of an earlier run.
 */
export default async function globalSetup(): Promise<void> {
  await ensureTestDatabase(TEST_DATABASE_URL);

  const pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
  try {
    await wipeSchema(pool);
    await runMigrations(pool, undefined, () => {});
  } finally {
    await pool.end();
  }
}
