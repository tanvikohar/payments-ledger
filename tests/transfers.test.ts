import { randomUUID } from "node:crypto";
import request from "supertest";
import { Pool } from "pg";
import { createApp } from "../src/app";
import { createPool } from "../src/db";
import { TEST_DATABASE_URL, truncateAll } from "./testDb";

let pool: Pool;
let app: ReturnType<typeof createApp>;

beforeAll(() => {
  pool = createPool(TEST_DATABASE_URL);
  app = createApp(pool);
});
beforeEach(() => truncateAll(pool));
afterAll(() => pool.end());

/** POST /transfers with a fresh idempotency key, like a well-behaved client. */
function postTransfer(key: string = randomUUID()) {
  return request(app).post("/transfers").set("Idempotency-Key", key);
}

async function createAccount(initialBalanceCents: number): Promise<number> {
  const res = await request(app).post("/accounts").send({ name: "test", initialBalanceCents });
  expect(res.status).toBe(201);
  return res.body.id;
}

async function balanceOf(id: number): Promise<number> {
  const res = await request(app).get(`/accounts/${id}`);
  return res.body.balanceCents;
}

async function counts() {
  const { rows } = await pool.query(
    `SELECT (SELECT count(*)::int FROM transfers) AS transfers,
            (SELECT count(*)::int FROM ledger_entries) AS entries`,
  );
  return rows[0] as { transfers: number; entries: number };
}

/** Invariants that must hold after any sequence of transfers. */
async function expectLedgerConsistent(expectedTotalCents: number) {
  const { rows } = await pool.query(`
    SELECT
      (SELECT coalesce(sum(balance_cents), 0)::bigint FROM accounts)           AS total,
      (SELECT count(*)::int FROM accounts WHERE balance_cents < 0)             AS negative,
      (SELECT coalesce(sum(amount_cents), 0)::bigint FROM ledger_entries)      AS entries_sum,
      (SELECT count(*)::int FROM (SELECT transfer_id FROM ledger_entries
                                  GROUP BY transfer_id
                                  HAVING count(*) <> 2 OR sum(amount_cents) <> 0) bad) AS bad_transfers`);
  expect(rows[0]).toEqual({
    total: String(expectedTotalCents),
    negative: 0,
    entries_sum: "0",
    bad_transfers: 0,
  });
}

describe("POST /transfers", () => {
  it("moves money and writes one transfer plus two balancing ledger entries", async () => {
    const alice = await createAccount(10_000);
    const bob = await createAccount(2_500);

    const res = await postTransfer()
      .send({ fromAccountId: alice, toAccountId: bob, amountCents: 1_999 });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: 1,
      fromAccountId: alice,
      toAccountId: bob,
      amountCents: 1_999,
      createdAt: expect.any(String),
    });
    expect(await balanceOf(alice)).toBe(8_001);
    expect(await balanceOf(bob)).toBe(4_499);

    const { rows } = await pool.query(
      "SELECT account_id::int, amount_cents::int FROM ledger_entries WHERE transfer_id = $1 ORDER BY amount_cents",
      [res.body.id],
    );
    expect(rows).toEqual([
      { account_id: alice, amount_cents: -1_999 },
      { account_id: bob, amount_cents: 1_999 },
    ]);
    await expectLedgerConsistent(12_500);
  });

  it("works in both directions (higher id to lower id)", async () => {
    const a = await createAccount(0);
    const b = await createAccount(700);

    const res = await postTransfer().send({ fromAccountId: b, toAccountId: a, amountCents: 700 });

    expect(res.status).toBe(201);
    expect(await balanceOf(a)).toBe(700);
    expect(await balanceOf(b)).toBe(0); // spending the exact balance is allowed
  });

  it("rejects a transfer larger than the balance and changes nothing", async () => {
    const a = await createAccount(100);
    const b = await createAccount(0);

    const res = await postTransfer().send({ fromAccountId: a, toAccountId: b, amountCents: 101 });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("insufficient_funds");
    expect(await balanceOf(a)).toBe(100);
    expect(await balanceOf(b)).toBe(0);
    expect(await counts()).toEqual({ transfers: 0, entries: 0 });
  });

  it.each([
    ["sender", (real: number) => ({ fromAccountId: 999, toAccountId: real })],
    ["receiver", (real: number) => ({ fromAccountId: real, toAccountId: 999 })],
  ])("returns 404 when the %s does not exist and changes nothing", async (_label, body) => {
    const real = await createAccount(500);

    const res = await postTransfer().send({ ...body(real), amountCents: 1 });

    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({ code: "account_not_found", message: "Account 999 does not exist" });
    expect(await balanceOf(real)).toBe(500);
    expect(await counts()).toEqual({ transfers: 0, entries: 0 });
  });

  it("rejects a transfer to the same account", async () => {
    const a = await createAccount(500);
    const res = await postTransfer().send({ fromAccountId: a, toAccountId: a, amountCents: 1 });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("same_account");
    expect(await counts()).toEqual({ transfers: 0, entries: 0 });
  });

  it("refuses to push a balance past the largest exact JSON number", async () => {
    const a = await createAccount(10);
    const b = await createAccount(Number.MAX_SAFE_INTEGER - 5);

    const res = await postTransfer().send({ fromAccountId: a, toAccountId: b, amountCents: 6 });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("balance_limit_exceeded");
    expect(await balanceOf(a)).toBe(10);
  });

  it.each([
    ["zero amount", { fromAccountId: 1, toAccountId: 2, amountCents: 0 }],
    ["negative amount", { fromAccountId: 1, toAccountId: 2, amountCents: -100 }],
    ["fractional amount", { fromAccountId: 1, toAccountId: 2, amountCents: 1.5 }],
    ["amount as a string", { fromAccountId: 1, toAccountId: 2, amountCents: "100" }],
    ["amount beyond safe integer range", { fromAccountId: 1, toAccountId: 2, amountCents: 2 ** 53 }],
    ["missing amount", { fromAccountId: 1, toAccountId: 2 }],
    ["missing sender", { toAccountId: 2, amountCents: 1 }],
    ["account id zero", { fromAccountId: 0, toAccountId: 2, amountCents: 1 }],
    ["account id as a string", { fromAccountId: "1", toAccountId: 2, amountCents: 1 }],
    ["unknown field", { fromAccountId: 1, toAccountId: 2, amountCents: 1, currency: "USD" }],
  ])("rejects %s with 400", async (_label, body) => {
    await createAccount(1_000);
    await createAccount(1_000);

    const res = await postTransfer().send(body);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("validation_error");
    expect(await counts()).toEqual({ transfers: 0, entries: 0 });
  });

  it("rolls back everything if any step fails mid-transaction", async () => {
    const a = await createAccount(1_000);
    const b = await createAccount(0);
    // Make the ledger_entries insert fail. By then the transfer row has
    // already been inserted, so this proves that row is rolled back too.
    await pool.query(`
      CREATE FUNCTION fail_entries() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'simulated failure'; END $$;
      CREATE TRIGGER fail_entries BEFORE INSERT ON ledger_entries
        FOR EACH ROW EXECUTE FUNCTION fail_entries();`);
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      const res = await postTransfer().send({ fromAccountId: a, toAccountId: b, amountCents: 300 });
      expect(res.status).toBe(500);
    } finally {
      consoleError.mockRestore();
      await pool.query("DROP TRIGGER fail_entries ON ledger_entries; DROP FUNCTION fail_entries();");
    }

    expect(await counts()).toEqual({ transfers: 0, entries: 0 });
    expect(await balanceOf(a)).toBe(1_000);
    expect(await balanceOf(b)).toBe(0);

    // And the pool still works afterwards: the failed connection was cleaned up.
    const ok = await postTransfer().send({ fromAccountId: a, toAccountId: b, amountCents: 300 });
    expect(ok.status).toBe(201);
  });
});

// A taste of step 5: small, but enough to fail without the locks.
describe("concurrent transfers", () => {
  it("never overdraws: 10 parallel $1 withdrawals from a $5 account, exactly 5 succeed", async () => {
    const source = await createAccount(500);
    const sink = await createAccount(0);

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        postTransfer().send({ fromAccountId: source, toAccountId: sink, amountCents: 100 }),
      ),
    );

    const statuses = responses.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 201, 201, 201, 201, 422, 422, 422, 422, 422]);
    expect(await balanceOf(source)).toBe(0);
    expect(await balanceOf(sink)).toBe(500);
    await expectLedgerConsistent(500);
  });

  it("does not deadlock when A->B and B->A run at the same time", async () => {
    const a = await createAccount(10_000);
    const b = await createAccount(10_000);

    const responses = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        postTransfer()
          .send(i % 2 === 0 ? { fromAccountId: a, toAccountId: b, amountCents: 7 } : { fromAccountId: b, toAccountId: a, amountCents: 3 }),
      ),
    );

    expect(responses.map((r) => r.status)).toEqual(Array(40).fill(201));
    expect(await balanceOf(a)).toBe(10_000 - 20 * 7 + 20 * 3);
    expect(await balanceOf(b)).toBe(10_000 + 20 * 7 - 20 * 3);
    await expectLedgerConsistent(20_000);
  });
});
