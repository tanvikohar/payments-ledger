import request from "supertest";
import { Pool } from "pg";
import { createApp } from "../src/app";
import { createPool } from "../src/db";
import { TEST_DATABASE_URL } from "./testDb";

describe("GET /health", () => {
  it("returns 200 when the database is reachable", async () => {
    const pool = createPool(TEST_DATABASE_URL);
    try {
      const res = await request(createApp(pool)).get("/health");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: "ok", database: "ok" });
    } finally {
      await pool.end();
    }
  });

  it("returns 503 when the database is unreachable", async () => {
    // Port 1 has nothing listening, so the connection is refused immediately.
    const pool = new Pool({ connectionString: "postgres://localhost:1/nothing", connectionTimeoutMillis: 2000 });
    try {
      const res = await request(createApp(pool)).get("/health");
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ status: "unavailable", database: "unreachable" });
    } finally {
      await pool.end();
    }
  });
});
