# payments-ledger

[![CI](https://github.com/tanvikohar/payments-ledger/actions/workflows/ci.yml/badge.svg)](https://github.com/tanvikohar/payments-ledger/actions/workflows/ci.yml)

A payments ledger API that stays correct under heavy concurrent load: no double-spending, no overdrafts, no deadlocks, and no duplicate payments on retry. Every one of those guarantees is checked by tests, including 1,000 simultaneous transfers.

**Stack:** TypeScript · Node.js · Express · PostgreSQL (raw SQL via node-postgres) · zod · Jest + supertest · Docker · GitHub Actions

**Live demo:** https://payments-ledger-2rys.onrender.com (hosted on Render's free tier, so the first request after a quiet period can take about a minute). Try `curl https://payments-ledger-2rys.onrender.com/health`.

## What it guarantees

| Problem | How it's prevented | Proven by |
|---|---|---|
| Two payments spend the same money at once | Both accounts are row-locked (`SELECT … FOR UPDATE`) before the balance is checked | 1,000 withdrawals race to drain an account that can afford 100: exactly 100 succeed |
| A→B and B→A at once freeze each other (deadlock) | Locks are always taken in account-id order, so a waiting cycle can't form | 500 A→B + 500 B→A at the same time: all succeed |
| A client retries after a timeout and pays twice | Required `Idempotency-Key` header; a retry gets the original transfer back | 1,000 requests over 100 keys: exactly 100 transfers |
| A crash halfway through leaves partial data | Each transfer is one database transaction: all of it commits or none of it does | A forced failure mid-transfer leaves no rows and no balance change |
| Money is created or destroyed | Double-entry bookkeeping: every transfer writes −amount and +amount | After every concurrency test: total balance unchanged, entries sum to zero |
| Rounding errors | Money is integer cents (`BIGINT`), never floating point | Validation rejects fractional amounts |

## Architecture

```mermaid
flowchart LR
    Client["Client<br/>(curl, app, another service)"] -->|"HTTP + JSON"| API

    subgraph API["Express API (Node.js)"]
        direction TB
        Routes["Routes<br/>validate input with zod"] --> Service["createTransfer()<br/>transaction, locks, idempotency"]
        Service --> Pool["Connection pool<br/>(10 connections)"]
    end

    Pool -->|"SQL"| DB[("PostgreSQL 16<br/>accounts · transfers<br/>ledger_entries · idempotency_keys")]
```

### What happens during a transfer

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant P as PostgreSQL

    C->>A: POST /transfers with Idempotency-Key
    A->>A: Validate body and key
    A->>P: BEGIN
    A->>P: INSERT key ... ON CONFLICT DO NOTHING
    alt key already used
        P-->>A: existing transfer
        A-->>C: 201 original transfer (Idempotent-Replayed: true), or 409 if the body differs
    else new key
        A->>P: Lock lower account id, then higher (FOR UPDATE)
        A->>A: Check funds
        A->>P: INSERT transfer and two ledger entries (-amount, +amount)
        A->>P: UPDATE both balances, link key to transfer
        A->>P: COMMIT
        A-->>C: 201 transfer
    end
```

Any error before `COMMIT` rolls the whole transaction back, including the idempotency key, so a failed attempt can be retried.

## API

| Method | Path | Description |
|---|---|---|
| `GET` | `/` | Short description of the API: an HTML page in browsers, JSON for API clients |
| `GET` | `/health` | 200 if the API can reach the database, 503 if not |
| `POST` | `/accounts` | Create an account: `{ "name": "Alice", "initialBalanceCents": 10000 }` |
| `GET` | `/accounts/:id` | Get an account and its balance |
| `POST` | `/transfers` | Move money. Requires an `Idempotency-Key` header: `{ "fromAccountId": 1, "toAccountId": 2, "amountCents": 2500 }` |

Errors always have the shape `{ "error": { "code": "...", "message": "..." } }`:

| Status | When |
|---|---|
| 400 | Invalid body, id or idempotency key |
| 404 | Account doesn't exist |
| 409 | Idempotency key reused with a different request |
| 422 | Valid request refused by a business rule: `insufficient_funds`, `same_account`, `balance_limit_exceeded` |
| 500 | Unexpected error (details are logged, never returned) |

```bash
curl -X POST localhost:3000/transfers \
  -H 'content-type: application/json' \
  -H 'Idempotency-Key: 9f1c2b7e-order-42' \
  -d '{"fromAccountId":1,"toAccountId":2,"amountCents":2500}'
```

## Running it

**With Docker** (no other setup needed):

```bash
docker compose up --build
./scripts/smoke-test.sh          # end-to-end check against the running API
```

**Locally** (Node 20+ and PostgreSQL 16):

```bash
npm ci
createdb ledger
export DATABASE_URL=postgres://localhost:5432/ledger
npm run migrate                  # applies any new files in migrations/
npm run dev
```

**Tests:** `npm test` runs all 111 tests against a separate `ledger_test` database, which is created and rebuilt from `migrations/` on every run, using the same migration runner as production. Point it elsewhere with `TEST_DATABASE_URL`; it refuses any database whose name doesn't end in `_test`.

## Configuration and deployment

All settings come from environment variables and are validated at startup. A missing or malformed value stops the app with a message naming the variable (never its value, since `DATABASE_URL` contains the password).

| Variable | Default | Notes |
|---|---|---|
| `DATABASE_URL` | (required) | `postgres://user:password@host:5432/db` |
| `PORT` | `3000` | Render sets `10000` |
| `HOST` | `0.0.0.0` | All interfaces, so the platform's router can reach the container |
| `DATABASE_SSL` | `require` if `NODE_ENV=production`, else `disable` | `disable`, `require` (encrypted, certificate not verified) or `verify-full` (certificate and hostname verified) |
| `DATABASE_CA_CERT` | (none) | PEM certificate for `verify-full` with a private CA |
| `DATABASE_POOL_SIZE` | `10` | Max database connections per instance |

**Migrations** (`src/migrate.ts`) run automatically when the container starts, before the server. Applied files are recorded in a `schema_migrations` table, so a restart applies nothing. Each file runs in its own transaction. A Postgres advisory lock stops two instances starting at the same time from both migrating. If a migration fails, the server doesn't start, so new code never runs against an old schema.

**Deploying to Render:** create a Postgres database and a Docker web service in the same region, set `DATABASE_URL` to the database's *Internal* URL, and set the health check path to `/health`. Render's internal connections use self-signed certificates, so `require` (the production default) is the strongest TLS mode they support.

## Design decisions

- **Pessimistic locking instead of `SERIALIZABLE` isolation.** `SERIALIZABLE` would also prevent double-spending, but it does so by aborting conflicting transactions, and every caller would then need retry logic. On a busy account that becomes a storm of aborts and retries. Row locks make conflicting transfers wait in line instead, which is simpler to reason about and predictable under contention.
- **Lock ordering by account id.** Deadlocks need a cycle: one transaction holding A and waiting for B, another holding B and waiting for A. If every transaction locks the lower id first, that cycle can't form.
- **Locking, then checking funds.** Reading the balance before taking the lock is a check-then-act race: two transfers could both see enough money. The check happens only after the row is locked.
- **Idempotency key claimed first, through a unique index.** `INSERT … ON CONFLICT DO NOTHING` on the key's primary key makes a second request with the same key wait for the first to finish, then return its result. A naive "look up the key, insert if missing" lets two simultaneous retries both run. The concurrency tests catch that version.
- **Idempotency keys are required, and failures aren't stored.** For a payments API, a request that can't be retried safely is a bug waiting for the first timeout. Failed attempts roll back completely, so retrying them is safe and runs again.
- **Stored balances plus a ledger.** The balance column makes reads fast and gives the transfer a single row to lock. The ledger entries are the audit trail. Tests check that the two always agree.
- **The database enforces the rules too.** `CHECK (balance_cents >= 0)`, positive amounts and no self-transfers are constraints in the schema. A bug in the application code still can't produce an overdraft.
- **Raw SQL, no ORM.** The correctness of this service depends on exactly which statements run, in what order and with which locks. Raw SQL keeps that visible.
- **Integer cents in a JS-safe range.** Amounts are `BIGINT` cents in Postgres, but are limited to 2^53 − 1 so they round-trip exactly through JSON numbers. Larger values are rejected rather than silently rounded.

## Testing

- **111 tests** across accounts, transfers, idempotency, health, concurrency, configuration and migrations, run in CI on Node 20 and 24 against a real PostgreSQL 16.
- **Stress tests** (`tests/concurrency.test.ts`) run 1,000 transfers at once and then check the invariants: money conserved, no negative balances, every transfer has exactly two entries that cancel out, and every balance equals its starting balance plus its ledger entries. Random scenarios use a fixed seed (`STRESS_SEED`) so failures are reproducible.
- **The tests were checked by breaking the code.** Removing the row lock, locking in the wrong order, or using a naive idempotency check each makes the concurrency tests fail.
- **CI also builds the Docker image,** starts the stack with docker compose and runs an end-to-end smoke test over HTTP.

## Benchmark

`npm run bench` sends transfers over HTTP to the server running as a separate process, then verifies the ledger invariants.

Measured on an Apple M1 (8 cores, 8 GB RAM), Node 20, PostgreSQL 16, with the client, server and database all on the same laptop. Server pool: 10 connections. One representative run. Across four runs, 50-client throughput ranged from 1,546 to 1,818 transfers/sec.

| Scenario | Concurrent clients | Requests | Transfers/sec | p50 | p95 | p99 |
|---|---:|---:|---:|---:|---:|---:|
| Random transfers between 1,000 accounts | 1 | 1,000 | 315 | 3.4 ms | 4.0 ms | 7.3 ms |
| Random transfers between 1,000 accounts | 50 | 5,000 | 1,818 | 26.3 ms | 34.4 ms | 57.8 ms |
| A↔B between the same 2 accounts | 50 | 5,000 | 882 | 53.6 ms | 66.6 ms | 117.7 ms |

All 11,500 transfers in the run succeeded, and the invariants held afterwards.

**Reading the numbers:**
- **One client:** each transfer is a full transaction of about 8 SQL statements plus a durable commit, which takes roughly 3 ms.
- **50 clients:** throughput rises about 5.8×. It's capped by the 10 database connections; the extra clients queue for a free connection, which is why latency rises.
- **Hot accounts:** when every transfer touches the same two rows, the row locks make them run one at a time. Throughput roughly halves. That's the price of correctness on a single hot account, and the main scaling limit (see below).

## Limitations

- **No authentication or authorization.** Anyone who can reach the API can move money between any accounts.
- **`initialBalanceCents` is a demo shortcut.** It creates money without a ledger entry. A real system would fund accounts through a deposit from a dedicated source account.
- **Hot accounts serialize.** Transfers touching the same account run one at a time (see the benchmark). Real systems spread a hot account's balance over several sub-account rows, or batch its updates.
- **Idempotency keys are global and kept forever.** In production they would be scoped per client and expire, for example after 24 hours, with a cleanup job.
- **Waiting requests hold a database connection.** A burst of retries on one slow key or account can use up the pool. A `lock_timeout` would cap the wait.
- **Single currency, no transaction history endpoint, no pagination.**
- **Migrations only go forward.** There are no down migrations, so undoing a schema change means writing a new migration. Because each file runs inside a transaction, statements that can't run in one (such as `CREATE INDEX CONCURRENTLY`) aren't supported.
- **TLS on Render's internal network isn't certificate-verified.** Traffic is encrypted, but a machine inside the private network could impersonate the database. Render's internal certificates are self-signed, so `verify-full` isn't possible there.
- **Demo credentials:** the docker compose database password is hard-coded.
- **Benchmark caveat:** everything ran on one laptop, so the absolute numbers are mainly useful for comparing the scenarios with each other.

## Project structure

```
migrations/            SQL schema (001 tables, 002 idempotency keys)
src/
  app.ts               Express app setup (used by the server and the tests)
  server.ts            Entry point, graceful shutdown
  config.ts            Environment variables, validated at startup
  migrate.ts           Migration runner (npm run migrate)
  db.ts                Connection pool, TLS settings, transaction helper, BIGINT handling
  errors.ts            Error responses
  transfers.ts         Transfer logic: locking, idempotency, double entry
  routes/              home (landing page), accounts, transfers, health
tests/                 Jest tests, test database setup, shared invariant checks
scripts/
  smoke-test.sh        End-to-end check against a running API
  benchmark.ts         Load test (npm run bench)
.github/workflows/     CI: tests on Node 20 and 24, Docker build and smoke test
```

## Acknowledgements

Built with AI pair programming (Claude). I set the plan and requirements, ran and reviewed every step, and can walk through each design decision.
