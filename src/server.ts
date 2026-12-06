import { createApp } from "./app";
import { createPool } from "./db";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}

const port = Number(process.env.PORT ?? 3000);
const pool = createPool(databaseUrl);
const server = createApp(pool).listen(port, () => {
  console.log(`ledger listening on http://localhost:${port}`);
});

// On Ctrl+C or a container stop: stop accepting new connections, let
// in-flight requests finish, then close the database pool.
function shutdown(signal: string) {
  console.log(`${signal} received, shutting down`);
  server.close(() => {
    pool.end().then(() => process.exit(0));
  });
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
