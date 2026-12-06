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

// Every test starts from empty tables, so tests can't affect each other
// and ids always start at 1.
beforeEach(() => truncateAll(pool));

afterAll(() => pool.end());

describe("POST /accounts", () => {
  it("creates an account with a zero balance by default", async () => {
    const res = await request(app).post("/accounts").send({ name: "Alice" });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: 1,
      name: "Alice",
      balanceCents: 0,
      createdAt: expect.any(String),
    });
    expect(res.headers.location).toBe("/accounts/1");
    expect(Number.isNaN(Date.parse(res.body.createdAt))).toBe(false);
  });

  it("creates an account with an initial balance, stored as integer cents", async () => {
    const res = await request(app).post("/accounts").send({ name: "Bob", initialBalanceCents: 12345 });

    expect(res.status).toBe(201);
    expect(res.body.balanceCents).toBe(12345);

    const { rows } = await pool.query("SELECT balance_cents FROM accounts WHERE id = $1", [res.body.id]);
    expect(rows[0].balance_cents).toBe("12345");
  });

  it("trims whitespace around the name", async () => {
    const res = await request(app).post("/accounts").send({ name: "  Carol  " });
    expect(res.status).toBe(201);
    expect(res.body.name).toBe("Carol");
  });

  it("accepts the largest safe integer balance and returns it exactly", async () => {
    const res = await request(app)
      .post("/accounts")
      .send({ name: "Big", initialBalanceCents: Number.MAX_SAFE_INTEGER });
    expect(res.status).toBe(201);
    expect(res.body.balanceCents).toBe(Number.MAX_SAFE_INTEGER);
  });

  it.each([
    ["missing name", {}],
    ["empty name", { name: "" }],
    ["whitespace-only name", { name: "   " }],
    ["name too long", { name: "x".repeat(201) }],
    ["name not a string", { name: 42 }],
    ["fractional cents", { name: "A", initialBalanceCents: 10.5 }],
    ["negative balance", { name: "A", initialBalanceCents: -1 }],
    ["balance as a string", { name: "A", initialBalanceCents: "100" }],
    ["balance beyond safe integer range", { name: "A", initialBalanceCents: 2 ** 53 }],
    ["null balance", { name: "A", initialBalanceCents: null }],
    ["unknown field", { name: "A", balance_cents: 100 }],
  ])("rejects %s with 400 and creates nothing", async (_label, body) => {
    const res = await request(app).post("/accounts").send(body);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("validation_error");

    const { rows } = await pool.query("SELECT count(*)::int AS n FROM accounts");
    expect(rows[0].n).toBe(0);
  });

  it("rejects a body that is a JSON array", async () => {
    const res = await request(app).post("/accounts").send([{ name: "A" }]);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("validation_error");
  });

  it("rejects malformed JSON with 400", async () => {
    const res = await request(app)
      .post("/accounts")
      .set("Content-Type", "application/json")
      .send('{"name": "A",');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("invalid_json");
  });

  it("rejects a request with no JSON body", async () => {
    const res = await request(app).post("/accounts").type("form").send("name=A");
    expect(res.status).toBe(400);
  });

  it("rejects a body over the size limit with 413", async () => {
    const res = await request(app).post("/accounts").send({ name: "x".repeat(20_000) });
    expect(res.status).toBe(413);
  });

  it("treats a name containing SQL as plain data", async () => {
    const name = "Robert'); DROP TABLE accounts;--";
    const res = await request(app).post("/accounts").send({ name });
    expect(res.status).toBe(201);
    expect(res.body.name).toBe(name);

    const { rows } = await pool.query("SELECT count(*)::int AS n FROM accounts");
    expect(rows[0].n).toBe(1);
  });

  it("gives concurrent requests distinct ids", async () => {
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) => request(app).post("/accounts").send({ name: `user${i}` })),
    );
    expect(responses.every((r) => r.status === 201)).toBe(true);
    expect(new Set(responses.map((r) => r.body.id)).size).toBe(20);
  });
});

describe("GET /accounts/:id", () => {
  it("returns an existing account", async () => {
    const created = await request(app).post("/accounts").send({ name: "Dana", initialBalanceCents: 500 });

    const res = await request(app).get(`/accounts/${created.body.id}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(created.body);
  });

  it("returns 404 for an account that does not exist", async () => {
    const res = await request(app).get("/accounts/999");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("account_not_found");
  });

  it.each(["abc", "0", "-1", "1.5", "01", "1e3", "99999999999999999999"])(
    "returns 400 for invalid id %p instead of a database error",
    async (id) => {
      const res = await request(app).get(`/accounts/${encodeURIComponent(id)}`);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("validation_error");
    },
  );
});

describe("unknown routes", () => {
  it("returns a JSON 404", async () => {
    const res = await request(app).get("/nope");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("not_found");
  });
});

describe("database failures", () => {
  it("returns a generic 500 without leaking error details", async () => {
    const deadPool = new Pool({ connectionString: "postgres://localhost:1/nothing", connectionTimeoutMillis: 2000 });
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await request(createApp(deadPool)).get("/accounts/1");
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: { code: "internal_error", message: "Internal server error" } });
      expect(consoleError).toHaveBeenCalled(); // still logged for us
    } finally {
      consoleError.mockRestore();
      await deadPool.end();
    }
  });
});
