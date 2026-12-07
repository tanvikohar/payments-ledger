/**
 * Load test for POST /transfers over real HTTP.
 *
 *   npm run bench                     (BENCH_REQUESTS=10000 npm run bench for a longer run)
 *
 * Starts the compiled server as a separate process (pool of 10 connections,
 * same as production), seeds accounts, then sends transfers from N concurrent
 * clients and reports throughput and latency percentiles. Afterwards it
 * checks the ledger invariants: a benchmark that's fast but wrong is useless.
 *
 * Uses the disposable test database (wiped first, like the test suite).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { performance } from "node:perf_hooks";
import { Pool } from "pg";
import resetTestDatabase from "../tests/globalSetup";
import { TEST_DATABASE_URL } from "../tests/testDb";

const PORT = Number(process.env.BENCH_PORT ?? 3998);
const BASE_URL = `http://localhost:${PORT}`;
const REQUESTS = Number(process.env.BENCH_REQUESTS ?? 5_000);

interface TransferBody {
  fromAccountId: number;
  toAccountId: number;
  amountCents: number;
}

interface Result {
  scenario: string;
  concurrency: number;
  requests: number;
  perSecond: number;
  p50: number;
  p95: number;
  p99: number;
  statuses: Record<number, number>;
}

async function startServer(): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["dist/server.js"], {
    env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL, PORT: String(PORT) },
    stdio: ["ignore", "ignore", "inherit"],
  });
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${BASE_URL}/health`)).ok) return child;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  child.kill();
  throw new Error(`Server did not become healthy on port ${PORT}`);
}

async function seedAccounts(pool: Pool, count: number, balanceCents: number): Promise<number[]> {
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO accounts (name, balance_cents)
     SELECT 'bench-' || g, $2 FROM generate_series(1, $1) AS g
     RETURNING id::int`,
    [count, balanceCents],
  );
  return rows.map((r) => r.id);
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

/** `concurrency` clients each send one request at a time until `total` have been sent. */
async function run(
  scenario: string,
  concurrency: number,
  total: number,
  nextBody: (i: number) => TransferBody,
): Promise<Result> {
  const latencies: number[] = [];
  const statuses: Record<number, number> = {};
  let issued = 0;

  async function client() {
    while (issued < total) {
      const body = nextBody(issued++);
      const start = performance.now();
      const res = await fetch(`${BASE_URL}/transfers`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
        body: JSON.stringify(body),
      });
      await res.arrayBuffer(); // read the whole response before stopping the clock
      latencies.push(performance.now() - start);
      statuses[res.status] = (statuses[res.status] ?? 0) + 1;
    }
  }

  const start = performance.now();
  await Promise.all(Array.from({ length: concurrency }, client));
  const seconds = (performance.now() - start) / 1000;

  latencies.sort((a, b) => a - b);
  return {
    scenario,
    concurrency,
    requests: total,
    perSecond: total / seconds,
    p50: percentile(latencies, 50),
    p95: percentile(latencies, 95),
    p99: percentile(latencies, 99),
    statuses,
  };
}

async function checkInvariants(pool: Pool, expectedTotal: bigint): Promise<string> {
  const { rows } = await pool.query(`
    SELECT (SELECT sum(balance_cents) FROM accounts)::text AS total,
           (SELECT count(*) FROM accounts WHERE balance_cents < 0)::int AS negative,
           (SELECT coalesce(sum(amount_cents), 0) FROM ledger_entries)::text AS entries_sum,
           (SELECT count(*) FROM transfers)::int AS transfers`);
  const r = rows[0];
  const ok = BigInt(r.total) === expectedTotal && r.negative === 0 && r.entries_sum === "0";
  if (!ok) throw new Error(`Invariant violated: ${JSON.stringify(r)}`);
  return `money conserved, no negative balances, entries sum to zero (${r.transfers} transfers checked)`;
}

async function main() {
  await resetTestDatabase();
  const pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 2 });
  const server = await startServer();

  try {
    const spread = await seedAccounts(pool, 1_000, 1_000_000);
    const [hotA, hotB] = await seedAccounts(pool, 2, 100_000_000);
    const expectedTotal = 1_000n * 1_000_000n + 2n * 100_000_000n;

    const randomSpread = (): TransferBody => {
      const from = spread[Math.floor(Math.random() * spread.length)];
      let to = spread[Math.floor(Math.random() * spread.length)];
      while (to === from) to = spread[Math.floor(Math.random() * spread.length)];
      return { fromAccountId: from, toAccountId: to, amountCents: 1 + Math.floor(Math.random() * 100) };
    };
    const hotPair = (i: number): TransferBody =>
      i % 2 === 0
        ? { fromAccountId: hotA, toAccountId: hotB, amountCents: 7 }
        : { fromAccountId: hotB, toAccountId: hotA, amountCents: 3 };

    // Warm-up: lets Node, the connection pool and Postgres caches settle. Not reported.
    await run("warm-up", 10, 500, randomSpread);

    const results = [
      await run("1 client, 1,000 accounts", 1, Math.min(REQUESTS, 1_000), randomSpread),
      await run("50 clients, 1,000 accounts", 50, REQUESTS, randomSpread),
      await run("50 clients, 2 hot accounts (A<->B)", 50, REQUESTS, hotPair),
    ];

    const pg = (await pool.query("SHOW server_version")).rows[0].server_version;
    console.log(
      `\nMachine: ${os.cpus()[0].model}, ${os.cpus().length} cores, ${Math.round(os.totalmem() / 2 ** 30)} GB RAM; ` +
        `Node ${process.version}; Postgres ${pg}; server pool size 10; client, server and Postgres on the same machine.\n`,
    );
    console.log("| Scenario | Concurrent clients | Requests | Transfers/sec | p50 | p95 | p99 | Responses |");
    console.log("|---|---:|---:|---:|---:|---:|---:|---|");
    for (const r of results) {
      const responses = Object.entries(r.statuses).map(([s, n]) => `${n} × ${s}`).join(", ");
      console.log(
        `| ${r.scenario} | ${r.concurrency} | ${r.requests.toLocaleString("en-US")} | ${Math.round(r.perSecond).toLocaleString("en-US")} ` +
          `| ${r.p50.toFixed(1)} ms | ${r.p95.toFixed(1)} ms | ${r.p99.toFixed(1)} ms | ${responses} |`,
      );
    }
    console.log(`\nAfter the run: ${await checkInvariants(pool, expectedTotal)}.`);
  } finally {
    server.kill("SIGTERM");
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
