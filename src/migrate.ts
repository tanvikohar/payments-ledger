import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Pool } from "pg";
import { ConfigError, loadConfig } from "./config";
import { createPool } from "./db";

/** Folder of NNN_name.sql files, applied in filename order. */
export const MIGRATIONS_DIR = join(__dirname, "..", "migrations");

// Any fixed number works; it just has to be the same for every runner.
// Postgres advisory locks are application-defined locks identified by a number.
const MIGRATION_LOCK_ID = 727_001;

export class MigrationError extends Error {}

export interface MigrationResult {
  applied: string[];
  alreadyApplied: string[];
}

function checksum(sql: string): string {
  return createHash("sha256").update(sql).digest("hex");
}

function readMigrations(dir: string): Array<{ name: string; sql: string }> {
  const names = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  for (const name of names) {
    // A numeric prefix makes the order explicit. Without it, "add_index.sql"
    // would sort before "create_tables.sql" and run first.
    if (!/^\d+_[\w-]+\.sql$/.test(name)) {
      throw new MigrationError(`Migration file "${name}" must be named like 003_description.sql`);
    }
  }
  return names.map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") }));
}

/**
 * Applies every migration in `dir` that this database hasn't had yet.
 *
 * - Tracks applied files in schema_migrations, so running it again is a
 *   no-op. It's safe to run on every deploy.
 * - Each file runs in its own transaction together with its tracking row:
 *   a failing migration leaves no half-applied schema and isn't recorded.
 * - Holds an advisory lock for the whole run. If two instances start at once
 *   (a scaled deploy), the second waits, then finds nothing left to do.
 * - Stores a checksum of each file. Editing a migration after it has been
 *   applied is an error: the database wouldn't get the change, and its
 *   schema would silently differ from the code.
 */
export async function runMigrations(
  pool: Pool,
  dir: string = MIGRATIONS_DIR,
  log: (message: string) => void = console.log,
): Promise<MigrationResult> {
  const migrations = readMigrations(dir);
  // One dedicated connection: advisory locks belong to a session.
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_ID]);
    try {
      // Created under the lock, so two runners can't race to create it.
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          name       TEXT        PRIMARY KEY,
          checksum   TEXT        NOT NULL,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )`);

      const { rows } = await client.query<{ name: string; checksum: string }>(
        "SELECT name, checksum FROM schema_migrations",
      );
      const recorded = new Map(rows.map((r) => [r.name, r.checksum]));

      // Recorded but no longer on disk: usually older code deployed against a
      // newer database (a rollback). Worth a warning, not a refusal to start.
      const onDisk = new Set(migrations.map((m) => m.name));
      for (const name of recorded.keys()) {
        if (!onDisk.has(name)) log(`warning: ${name} is recorded as applied but missing from ${dir}`);
      }

      const result: MigrationResult = { applied: [], alreadyApplied: [] };
      for (const { name, sql } of migrations) {
        const sum = checksum(sql);
        const previous = recorded.get(name);
        if (previous !== undefined) {
          if (previous !== sum) {
            throw new MigrationError(
              `${name} has changed since it was applied. Never edit an applied migration; add a new one instead.`,
            );
          }
          result.alreadyApplied.push(name);
          continue;
        }

        try {
          await client.query("BEGIN");
          await client.query(sql);
          await client.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [name, sum]);
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK");
          throw new MigrationError(`${name} failed and was rolled back: ${(err as Error).message}`);
        }
        log(`applied ${name}`);
        result.applied.push(name);
      }
      return result;
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_ID]);
    }
  } finally {
    client.release();
  }
}

/** `npm run migrate` locally, `node dist/migrate.js` in the Docker image. */
async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl, { max: 1, ssl: config.databaseSsl });
  try {
    const { applied, alreadyApplied } = await runMigrations(pool);
    console.log(`migrations: ${applied.length} applied, ${alreadyApplied.length} already up to date`);
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    // Config and migration errors are written for humans; show just the message.
    console.error(err instanceof ConfigError || err instanceof MigrationError ? err.message : err);
    process.exit(1);
  });
}
