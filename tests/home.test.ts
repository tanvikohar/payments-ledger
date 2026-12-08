import request from "supertest";
import { Pool } from "pg";
import { createApp } from "../src/app";

// The landing page never touches the database, so a pool that can't connect
// proves it: if it tried, these requests would fail.
const deadPool = new Pool({ connectionString: "postgres://localhost:1/nothing", connectionTimeoutMillis: 500 });
const app = createApp(deadPool);

afterAll(() => deadPool.end());

describe("GET /", () => {
  it("shows an HTML page to browsers, linking to the source and /health", async () => {
    const res = await request(app).get("/").set("Accept", "text/html,application/xhtml+xml,*/*;q=0.8");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/html/);
    expect(res.text).toContain("payments-ledger API");
    expect(res.text).toContain('href="https://github.com/tanvikohar/payments-ledger"');
    expect(res.text).toContain('href="/health"');
    expect(res.text).toContain("POST /transfers");
  });

  it("forbids the page from loading anything external or running scripts", async () => {
    const res = await request(app).get("/").set("Accept", "text/html");
    expect(res.headers["content-security-policy"]).toBe("default-src 'none'; style-src 'unsafe-inline'");
    expect(res.text).not.toMatch(/<script/i);
  });

  it("returns JSON to API clients", async () => {
    const res = await request(app).get("/").set("Accept", "application/json");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^application\/json/);
    expect(res.body).toMatchObject({
      name: "payments-ledger",
      source: "https://github.com/tanvikohar/payments-ledger",
    });
    expect(res.body.endpoints.map((e: { method: string; path: string }) => `${e.method} ${e.path}`)).toEqual([
      "GET /health",
      "POST /accounts",
      "GET /accounts/:id",
      "POST /transfers",
    ]);
  });

  it.each([
    ["no Accept header", undefined],
    ["Accept: */* (what curl sends)", "*/*"],
    ["an Accept type it can't produce", "image/png"],
  ])("returns JSON for %s", async (_label, accept) => {
    let req = request(app).get("/");
    if (accept) req = req.set("Accept", accept);
    const res = await req;
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^application\/json/);
  });

  it("still returns a JSON 404 for unknown paths", async () => {
    const res = await request(app).get("/nope").set("Accept", "text/html");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("not_found");
  });
});
