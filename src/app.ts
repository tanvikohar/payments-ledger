import express from "express";
import type { Pool } from "pg";
import { errorHandler, notFoundHandler } from "./errors";
import { accountsRouter } from "./routes/accounts";
import { healthRouter } from "./routes/health";
import { homeRouter } from "./routes/home";
import { transfersRouter } from "./routes/transfers";

/**
 * Builds the app without starting a server. Tests pass in their own pool
 * (pointing at the test database) and drive the app with supertest.
 */
export function createApp(pool: Pool): express.Express {
  const app = express();

  app.disable("x-powered-by");
  app.use(express.json({ limit: "10kb" }));

  app.use(homeRouter());
  app.use(healthRouter(pool));
  app.use(accountsRouter(pool));
  app.use(transfersRouter(pool));

  // Order matters: these run only if no route above handled the request.
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
