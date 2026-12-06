import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { assertIsTestDatabase, TEST_DATABASE_URL } from "./testDb";

/**
 * Runs once before the whole test suite: makes sure the test database exists,
 * wipes it, and applies every migration in order. Each run starts from exactly
 * the schema in migrations/, never from leftovers of an earlier run.
 */
export default async function globalSetup(): Promise<void> {
  const dbName = assertIsTestDatabase(TEST_DATABASE_URL);

  // CREATE DATABASE can't run while connected to the database being created,
  // so connect to the built-in "postgres" database on the same server.
  const adminUrl = new URL(TEST_DATABASE_URL);
  adminUrl.pathname = "/postgres";
  const admin = new Client({ connectionString: adminUrl.toString() });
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

  const client = new Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();
  try {
    await client.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    const dir = join(__dirname, "..", "migrations");
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
      await client.query(readFileSync(join(dir, file), "utf8"));
    }
  } finally {
    await client.end();
  }
}
