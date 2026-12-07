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

async function createAccount(initialBalanceCents: number): Promise<number> {
  const res = await request(app).post("/accounts").send({ name: "test", initialBalanceCents });
  expect(res.status).toBe(201);
  return res.body.id;
}

async function balanceOf(id: number): Promise<number> {
  return (await request(app).get(`/accounts/${id}`)).body.balanceCents;
}

async function transferCount(): Promise<number> {
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM transfers");
  return rows[0].n;
}

function postTransfer(key: string, body: object) {
  return request(app).post("/transfers").set("Idempotency-Key", key).send(body);
}

describe("Idempotency-Key header", () => {
  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["containing a space", "abc def"],
    ["containing non-ASCII", "clé-1"],
    ["longer than 255 characters", "k".repeat(256)],
  ])("rejects a key that is %s with 400 and moves no money", async (_label, key) => {
    const a = await createAccount(1_000);
    const b = await createAccount(0);

    let req = request(app).post("/transfers");
    if (key !== undefined) req = req.set("Idempotency-Key", key);
    const res = await req.send({ fromAccountId: a, toAccountId: b, amountCents: 100 });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("invalid_idempotency_key");
    expect(await transferCount()).toBe(0);
  });

  it("accepts a 255-character key", async () => {
    const a = await createAccount(1_000);
    const b = await createAccount(0);
    const res = await postTransfer("k".repeat(255), { fromAccountId: a, toAccountId: b, amountCents: 100 });
    expect(res.status).toBe(201);
  });
});

describe("retrying with the same key", () => {
  it("returns the original transfer and moves the money only once", async () => {
    const a = await createAccount(1_000);
    const b = await createAccount(0);
    const key = randomUUID();
    const body = { fromAccountId: a, toAccountId: b, amountCents: 300 };

    const first = await postTransfer(key, body);
    const retry = await postTransfer(key, body);

    expect(first.status).toBe(201);
    expect(first.headers["idempotent-replayed"]).toBeUndefined();
    expect(retry.status).toBe(201);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect(retry.body).toEqual(first.body); // same id, same createdAt

    expect(await transferCount()).toBe(1);
    expect(await balanceOf(a)).toBe(700);
    expect(await balanceOf(b)).toBe(300);
  });

  it("replays even after the balance changed in between", async () => {
    // The retry must not re-check funds: it isn't a new transfer.
    const a = await createAccount(300);
    const b = await createAccount(0);
    const key = randomUUID();
    const body = { fromAccountId: a, toAccountId: b, amountCents: 300 };

    expect((await postTransfer(key, body)).status).toBe(201);
    expect(await balanceOf(a)).toBe(0);

    const retry = await postTransfer(key, body);
    expect(retry.status).toBe(201);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect(await transferCount()).toBe(1);
  });

  it("returns 409 when the key is reused with a different body, and changes nothing", async () => {
    const a = await createAccount(1_000);
    const b = await createAccount(0);
    const key = randomUUID();

    await postTransfer(key, { fromAccountId: a, toAccountId: b, amountCents: 300 });
    const reused = await postTransfer(key, { fromAccountId: a, toAccountId: b, amountCents: 301 });

    expect(reused.status).toBe(409);
    expect(reused.body.error.code).toBe("idempotency_key_reused");
    expect(await transferCount()).toBe(1);
    expect(await balanceOf(a)).toBe(700);
  });

  it("treats the same fields in a different JSON order as the same request", async () => {
    const a = await createAccount(1_000);
    const b = await createAccount(0);
    const key = randomUUID();

    const first = await postTransfer(key, { fromAccountId: a, toAccountId: b, amountCents: 300 });
    const retry = await postTransfer(key, { amountCents: 300, toAccountId: b, fromAccountId: a });

    expect(retry.status).toBe(201);
    expect(retry.body).toEqual(first.body);
  });

  it("treats keys as case-sensitive", async () => {
    const a = await createAccount(1_000);
    const b = await createAccount(0);
    const body = { fromAccountId: a, toAccountId: b, amountCents: 100 };

    await postTransfer("key-ABC", body);
    const other = await postTransfer("key-abc", body);

    expect(other.headers["idempotent-replayed"]).toBeUndefined();
    expect(await transferCount()).toBe(2);
  });

  it("does not remember failed attempts: a retry after a failure runs again", async () => {
    const a = await createAccount(100);
    const b = await createAccount(0);
    const funder = await createAccount(1_000);
    const key = randomUUID();
    const body = { fromAccountId: a, toAccountId: b, amountCents: 500 };

    const failed = await postTransfer(key, body);
    expect(failed.status).toBe(422);

    // Top up the account, then retry with the same key.
    await postTransfer(randomUUID(), { fromAccountId: funder, toAccountId: a, amountCents: 400 });
    const retry = await postTransfer(key, body);

    expect(retry.status).toBe(201);
    expect(retry.headers["idempotent-replayed"]).toBeUndefined();
    expect(await balanceOf(a)).toBe(0);
    expect(await balanceOf(b)).toBe(500);
  });

  it("does not use up the key when the body is invalid", async () => {
    const a = await createAccount(1_000);
    const b = await createAccount(0);
    const key = randomUUID();

    const invalid = await postTransfer(key, { fromAccountId: a, toAccountId: b, amountCents: -5 });
    const valid = await postTransfer(key, { fromAccountId: a, toAccountId: b, amountCents: 5 });

    expect(invalid.status).toBe(400);
    expect(valid.status).toBe(201);
  });
});

describe("concurrent requests with the same key", () => {
  it("executes exactly once when 10 identical requests arrive at the same time", async () => {
    const a = await createAccount(1_000);
    const b = await createAccount(0);
    const key = randomUUID();
    const body = { fromAccountId: a, toAccountId: b, amountCents: 100 };

    const responses = await Promise.all(Array.from({ length: 10 }, () => postTransfer(key, body)));

    expect(responses.map((r) => r.status)).toEqual(Array(10).fill(201));
    expect(new Set(responses.map((r) => r.body.id)).size).toBe(1);
    expect(responses.filter((r) => r.headers["idempotent-replayed"] === "true")).toHaveLength(9);
    expect(await transferCount()).toBe(1);
    expect(await balanceOf(a)).toBe(900);
    expect(await balanceOf(b)).toBe(100);
  });

  it("lets only one body win when the same key is sent with different bodies at once", async () => {
    const a = await createAccount(1_000);
    const b = await createAccount(0);
    const key = randomUUID();
    const amounts = [100, 200, 100, 200, 100, 200, 100, 200];

    const responses = await Promise.all(
      amounts.map((amountCents) => postTransfer(key, { fromAccountId: a, toAccountId: b, amountCents })),
    );

    expect(await transferCount()).toBe(1);
    const winner = responses.find((r) => r.status === 201 && !r.headers["idempotent-replayed"])!;
    const winningAmount = winner.body.amountCents;
    responses.forEach((res, i) => {
      // Same body as the winner: replayed. Different body: 409.
      expect(res.status).toBe(amounts[i] === winningAmount ? 201 : 409);
    });
    expect(await balanceOf(b)).toBe(winningAmount);
  });

  it("lets a waiting request run if the request holding the key fails", async () => {
    // Request 1 claims the key, then fails (insufficient funds) and rolls back.
    // Requests waiting on the same key must not see a half-finished key row:
    // the rollback removes it, so one of them claims the key and runs.
    // Here every attempt fails on funds, so the point is: no 500s, no leftovers.
    const a = await createAccount(50);
    const b = await createAccount(0);
    const key = randomUUID();

    const responses = await Promise.all(
      Array.from({ length: 5 }, () => postTransfer(key, { fromAccountId: a, toAccountId: b, amountCents: 100 })),
    );

    expect(responses.map((r) => r.status)).toEqual(Array(5).fill(422));
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM idempotency_keys");
    expect(rows[0].n).toBe(0);
  });
});

describe("stored keys", () => {
  it("never leaves a committed key without a transfer", async () => {
    const a = await createAccount(1_000);
    const b = await createAccount(0);
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        postTransfer(`key-${i % 5}`, { fromAccountId: a, toAccountId: b, amountCents: 10 }),
      ),
    );
    const { rows } = await pool.query(
      "SELECT count(*)::int AS total, count(transfer_id)::int AS linked FROM idempotency_keys",
    );
    expect(rows[0]).toEqual({ total: 5, linked: 5 });
    expect(await transferCount()).toBe(5);
  });
});
