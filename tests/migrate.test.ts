import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { MIGRATIONS_DIR, MigrationError, runMigrations } from "../src/migrate";
import { ensureTestDatabase, TEST_DATABASE_URL, wipeSchema, withDatabaseName } from "./testDb";

// A database of its own: these tests drop everything, which would break the
// shared ledger_test schema the other test files rely on.
const MIGRATE_TEST_URL = withDatabaseName(TEST_DATABASE_URL, "ledger_migrate_test");
const quiet = () => {};

let pool: Pool;
let tempDirs: string[] = [];

/** A throwaway migrations folder with the given files. */
function migrationsDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ledger-migrations-"));
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  tempDirs.push(dir);
  return dir;
}

async function tables(): Promise<string[]> {
  const { rows } = await pool.query(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
  );
  return rows.map((r) => r.tablename);
}

async function recorded(): Promise<string[]> {
  const { rows } = await pool.query("SELECT name FROM schema_migrations ORDER BY name");
  return rows.map((r) => r.name);
}

beforeAll(async () => {
  await ensureTestDatabase(MIGRATE_TEST_URL);
  pool = new Pool({ connectionString: MIGRATE_TEST_URL, max: 5 });
});
beforeEach(() => wipeSchema(pool));
afterEach(() => {
  tempDirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
  tempDirs = [];
});
afterAll(() => pool.end());

describe("runMigrations", () => {
  it("applies the real migrations to an empty database and records them", async () => {
    const result = await runMigrations(pool, MIGRATIONS_DIR, quiet);

    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
    expect(result).toEqual({ applied: files, alreadyApplied: [] });
    expect(await recorded()).toEqual(files);
    expect(await tables()).toEqual([
      "accounts",
      "idempotency_keys",
      "ledger_entries",
      "schema_migrations",
      "transfers",
    ]);
  });

  it("does nothing the second time (safe to run on every deploy)", async () => {
    await runMigrations(pool, MIGRATIONS_DIR, quiet);
    const second = await runMigrations(pool, MIGRATIONS_DIR, quiet);
    expect(second.applied).toEqual([]);
    expect(second.alreadyApplied).toHaveLength(readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).length);
  });

  it("applies only new files when a migration is added later", async () => {
    const dir = migrationsDir({ "001_a.sql": "CREATE TABLE a (id int);" });
    await runMigrations(pool, dir, quiet);
    writeFileSync(join(dir, "002_b.sql"), "CREATE TABLE b (id int);");

    const result = await runMigrations(pool, dir, quiet);

    expect(result).toEqual({ applied: ["002_b.sql"], alreadyApplied: ["001_a.sql"] });
    expect(await tables()).toEqual(["a", "b", "schema_migrations"]);
  });

  it("is safe when several instances run it at the same time", async () => {
    // Five separate pools = five separate "servers" starting at once.
    const pools = Array.from({ length: 5 }, () => new Pool({ connectionString: MIGRATE_TEST_URL, max: 1 }));
    try {
      const results = await Promise.all(pools.map((p) => runMigrations(p, MIGRATIONS_DIR, quiet)));

      // Exactly one runner applied each file; the others found it done.
      const totalApplied = results.reduce((n, r) => n + r.applied.length, 0);
      expect(totalApplied).toBe(readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).length);
      expect(new Set(await recorded()).size).toBe(totalApplied);
    } finally {
      await Promise.all(pools.map((p) => p.end()));
    }
  });

  it("rolls back a failing migration completely and doesn't record it", async () => {
    const dir = migrationsDir({
      "001_ok.sql": "CREATE TABLE ok (id int);",
      // Creates a table, then fails: the table must not survive.
      "002_bad.sql": "CREATE TABLE half_done (id int); SELECT 1 / 0;",
      "003_after.sql": "CREATE TABLE after_bad (id int);",
    });

    await expect(runMigrations(pool, dir, quiet)).rejects.toThrow(/002_bad\.sql failed and was rolled back/);

    expect(await tables()).toEqual(["ok", "schema_migrations"]);
    expect(await recorded()).toEqual(["001_ok.sql"]);
  });

  it("refuses to continue if an applied migration was edited", async () => {
    const dir = migrationsDir({ "001_a.sql": "CREATE TABLE a (id int);" });
    await runMigrations(pool, dir, quiet);
    writeFileSync(join(dir, "001_a.sql"), "CREATE TABLE a (id bigint);");

    await expect(runMigrations(pool, dir, quiet)).rejects.toThrow(/001_a\.sql has changed since it was applied/);
  });

  it("rejects files without a numeric prefix, before touching the database", async () => {
    const dir = migrationsDir({ "001_a.sql": "CREATE TABLE a (id int);", "add_index.sql": "SELECT 1;" });

    await expect(runMigrations(pool, dir, quiet)).rejects.toThrow(MigrationError);
    expect(await tables()).toEqual([]);
  });

  it("warns, but keeps going, when an applied migration is missing from disk", async () => {
    const dir = migrationsDir({ "001_a.sql": "CREATE TABLE a (id int);", "002_b.sql": "CREATE TABLE b (id int);" });
    await runMigrations(pool, dir, quiet);
    rmSync(join(dir, "002_b.sql"));

    const messages: string[] = [];
    const result = await runMigrations(pool, dir, (m) => messages.push(m));

    expect(result.alreadyApplied).toEqual(["001_a.sql"]);
    expect(messages).toEqual([expect.stringContaining("002_b.sql is recorded as applied but missing")]);
  });

  it("releases its lock, so a later run isn't blocked after a failure", async () => {
    const bad = migrationsDir({ "001_bad.sql": "SELECT 1 / 0;" });
    await expect(runMigrations(pool, bad, quiet)).rejects.toThrow();

    const good = migrationsDir({ "001_good.sql": "CREATE TABLE good (id int);" });
    await expect(runMigrations(pool, good, quiet)).resolves.toEqual({ applied: ["001_good.sql"], alreadyApplied: [] });
  });
});
