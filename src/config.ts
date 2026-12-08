import { z } from "zod";

/**
 * How the database connection uses TLS:
 *  - disable:     no TLS (local development, docker compose)
 *  - require:     encrypted, but the server's certificate isn't verified.
 *                 Render's internal URL uses self-signed certificates, so
 *                 this is the strongest mode it supports.
 *  - verify-full: encrypted, and the certificate and hostname are checked
 *                 against trusted CAs (plus DATABASE_CA_CERT if set). Use it
 *                 for providers with verifiable certificates.
 */
export const SSL_MODES = ["disable", "require", "verify-full"] as const;
export type SslMode = (typeof SSL_MODES)[number];

export interface DatabaseSsl {
  mode: SslMode;
  /** PEM-encoded CA certificate, for verify-full with a private CA. */
  caCert?: string;
}

export interface Config {
  nodeEnv: string;
  host: string;
  port: number;
  databaseUrl: string;
  databaseSsl: DatabaseSsl;
  databasePoolSize: number;
}

// Env vars are always strings, so numbers are parsed and range-checked here.
const envSchema = z.object({
  NODE_ENV: z.string().default("development"),
  HOST: z.string().min(1).default("0.0.0.0"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z
    .string({ error: "is required" })
    .regex(/^postgres(ql)?:\/\//, "must start with postgres:// or postgresql://"),
  DATABASE_SSL: z.enum(SSL_MODES).optional(),
  DATABASE_CA_CERT: z.string().min(1).optional(),
  DATABASE_POOL_SIZE: z.coerce.number().int().min(1).max(100).default(10),
});

export class ConfigError extends Error {}

/**
 * Reads and validates all settings from the environment, once, at startup.
 * A missing or malformed variable stops the app immediately with a clear
 * message, instead of failing later on the first request.
 *
 * Error messages name the variable but never echo its value:
 * DATABASE_URL contains the database password.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Treat empty strings like unset (a blank field in a hosting dashboard).
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ""));
  const parsed = envSchema.safeParse(cleaned);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new ConfigError(`Invalid configuration:\n${problems}`);
  }
  const e = parsed.data;

  return {
    nodeEnv: e.NODE_ENV,
    host: e.HOST,
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    // Secure by default in production: forgetting DATABASE_SSL must not
    // silently send the password and data unencrypted.
    databaseSsl: {
      mode: e.DATABASE_SSL ?? (e.NODE_ENV === "production" ? "require" : "disable"),
      caCert: e.DATABASE_CA_CERT,
    },
    databasePoolSize: e.DATABASE_POOL_SIZE,
  };
}
