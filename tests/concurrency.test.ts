import { Pool } from "pg";
import { createPool } from "../src/db";
import { HttpError } from "../src/errors";
import { createTransfer, TransferInput } from "../src/transfers";
import { expectBalancesMatchLedger, expectLedgerConsistent } from "./invariants";
import { TEST_DATABASE_URL, truncateAll } from "./testDb";

/*
 * Stress tests: 1,000 transfers at once, then check the ledger invariants.
 *
 * These call createTransfer directly, not over HTTP. The races being tested
 * happen in Postgres, and how many transactions truly run at the same time is
 * set by the pool size, not by the HTTP layer. The HTTP path is covered by the
 * smaller concurrency tests in transfers.test.ts and idempotency.test.ts.
 */

jest.setTimeout(60_000);

// 40 connections: enough for heavy lock contention, well under Postgres's
// default max_connections of 100.
const POOL_SIZE = 40;
let pool: Pool;

beforeAll(() => {
  pool = createPool(TEST_DATABASE_URL, { max: POOL_SIZE });
});
beforeEach(() => truncateAll(pool));
afterAll(() => pool.end());

/**
 * Small seeded random number generator (mulberry32). Same seed, same
 * "random" transfers, so a failure can be reproduced exactly.
 */
function seededRandom(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const SEED = Number(process.env.STRESS_SEED ?? 42);

/** Inserts accounts directly in SQL (faster than 1,000 HTTP calls) and returns their ids. */
async function createAccounts(balances: number[]): Promise<number[]> {
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO accounts (name, balance_cents)
     SELECT 'stress-' || i, b FROM unnest($1::bigint[]) WITH ORDINALITY AS t(b, i)
     ORDER BY i
     RETURNING id::int`,
    [balances],
  );
  return rows.map((r) => r.id);
}

async function balanceOf(id: number): Promise<number> {
  const { rows } = await pool.query("SELECT balance_cents::int AS b FROM accounts WHERE id = $1", [id]);
  return rows[0].b;
}

async function transferCount(): Promise<number> {
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM transfers");
  return rows[0].n;
}

/**
 * Starts every transfer at once and waits for all of them. Each outcome is
 * "ok", "replayed", an expected business error code, or "UNEXPECTED: ..."
 * (e.g. a Postgres deadlock, error 40P01), which no test should ever see.
 */
async function runConcurrently(jobs: Array<{ input: TransferInput; key: string }>): Promise<string[]> {
  const settled = await Promise.allSettled(jobs.map((j) => createTransfer(pool, j.input, j.key)));
  return settled.map((s) => {
    if (s.status === "fulfilled") return s.value.replayed ? "replayed" : "ok";
    const err = s.reason;
    if (err instanceof HttpError) return err.code;
    return `UNEXPECTED: ${err?.code ?? ""} ${err?.message ?? err}`;
  });
}

function tally(outcomes: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const o of outcomes) counts[o] = (counts[o] ?? 0) + 1;
  return counts;
}

let keyCounter = 0;
const uniqueKey = () => `stress-${++keyCounter}`;

describe(`1,000 concurrent transfers (seed ${SEED})`, () => {
  it("random transfers between 20 accounts: money conserved, nothing negative, ledger matches balances", async () => {
    const random = seededRandom(SEED);
    const startBalance = 10_000;
    const ids = await createAccounts(Array(20).fill(startBalance));

    const jobs = Array.from({ length: 1_000 }, () => {
      const from = ids[Math.floor(random() * ids.length)];
      let to = ids[Math.floor(random() * ids.length)];
      while (to === from) to = ids[Math.floor(random() * ids.length)];
      // Amounts up to 30% of a starting balance, so plenty of transfers
      // run out of funds and the insufficient-funds path is exercised too.
      const amountCents = 1 + Math.floor(random() * 3_000);
      return { input: { fromAccountId: from, toAccountId: to, amountCents }, key: uniqueKey() };
    });

    const counts = tally(await runConcurrently(jobs));

    // Only two outcomes are acceptable: success or a clean insufficient-funds
    // rejection. A deadlock or constraint violation would show up here.
    const { ok = 0, insufficient_funds = 0, ...unexpected } = counts;
    expect(unexpected).toEqual({});
    expect(ok + insufficient_funds).toBe(1_000);
    expect(ok).toBeGreaterThan(0);
    expect(await transferCount()).toBe(ok);

    await expectLedgerConsistent(pool, 20 * startBalance);
    await expectBalancesMatchLedger(pool, new Map(ids.map((id) => [id, startBalance])));
  });

  it("500 A->B and 500 B->A at the same time: no deadlocks, exact final balances", async () => {
    const [a, b] = await createAccounts([1_000_000, 1_000_000]);
    const jobs = Array.from({ length: 1_000 }, (_, i) =>
      i % 2 === 0
        ? { input: { fromAccountId: a, toAccountId: b, amountCents: 7 }, key: uniqueKey() }
        : { input: { fromAccountId: b, toAccountId: a, amountCents: 3 }, key: uniqueKey() },
    );

    const counts = tally(await runConcurrently(jobs));

    expect(counts).toEqual({ ok: 1_000 });
    expect(await balanceOf(a)).toBe(1_000_000 - 500 * 7 + 500 * 3);
    expect(await balanceOf(b)).toBe(1_000_000 + 500 * 7 - 500 * 3);
    await expectLedgerConsistent(pool, 2_000_000);
    await expectBalancesMatchLedger(pool, new Map([[a, 1_000_000], [b, 1_000_000]]));
  });

  it("1,000 withdrawals racing to drain one account: exactly the affordable 100 succeed", async () => {
    const [source, ...sinks] = await createAccounts([100 * 50, ...Array(10).fill(0)]);
    const jobs = Array.from({ length: 1_000 }, (_, i) => ({
      input: { fromAccountId: source, toAccountId: sinks[i % sinks.length], amountCents: 50 },
      key: uniqueKey(),
    }));

    const counts = tally(await runConcurrently(jobs));

    expect(counts).toEqual({ ok: 100, insufficient_funds: 900 });
    expect(await balanceOf(source)).toBe(0);
    await expectLedgerConsistent(pool, 5_000);
  });

  it("1,000 requests sharing 100 idempotency keys: exactly 100 transfers happen", async () => {
    const ids = await createAccounts(Array(10).fill(100_000));
    // Key k always carries the same body; each key is sent 10 times.
    const jobs = Array.from({ length: 1_000 }, (_, i) => {
      const k = i % 100;
      return {
        input: { fromAccountId: ids[k % 10], toAccountId: ids[(k + 1) % 10], amountCents: 100 + k },
        key: `shared-key-${k}`,
      };
    });

    const counts = tally(await runConcurrently(jobs));

    expect(counts).toEqual({ ok: 100, replayed: 900 });
    expect(await transferCount()).toBe(100);
    await expectLedgerConsistent(pool, 10 * 100_000);
    await expectBalancesMatchLedger(pool, new Map(ids.map((id) => [id, 100_000])));
  });
});
