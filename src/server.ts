import { createApp } from "./app";
import { ConfigError, loadConfig } from "./config";
import { createPool } from "./db";

function start() {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl, { max: config.databasePoolSize, ssl: config.databaseSsl });

  // HOST defaults to 0.0.0.0 (all network interfaces). Inside a container,
  // "localhost" would only accept connections from the container itself,
  // so the hosting platform's router couldn't reach the app.
  const server = createApp(pool).listen(config.port, config.host, () => {
    console.log(
      `ledger listening on ${config.host}:${config.port} ` +
        `(NODE_ENV=${config.nodeEnv}, database TLS: ${config.databaseSsl.mode})`,
    );
  });

  // On Ctrl+C or a deploy (Render sends SIGTERM, then SIGKILL 30s later):
  // stop accepting connections, let in-flight requests finish, close the pool.
  let shuttingDown = false;
  function shutdown(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received, shutting down`);

    // Exit on our own terms before the platform's SIGKILL, even if a
    // connection refuses to close. unref() so this timer alone doesn't keep
    // the process alive.
    setTimeout(() => {
      console.error("Shutdown took too long, forcing exit");
      process.exit(1);
    }, 25_000).unref();

    server.close(() => {
      pool.end().then(() => process.exit(0));
    });
  }
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

try {
  start();
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : err);
  process.exit(1);
}
