import { Router } from "express";
import type { Pool } from "pg";

export function healthRouter(pool: Pool): Router {
  const router = Router();

  // Reports healthy only if the database answers: an API that can't reach
  // Postgres can't do anything useful, so a load balancer should stop
  // sending it traffic.
  router.get("/health", async (_req, res) => {
    try {
      await pool.query("SELECT 1");
      res.status(200).json({ status: "ok", database: "ok" });
    } catch {
      res.status(503).json({ status: "unavailable", database: "unreachable" });
    }
  });

  return router;
}
