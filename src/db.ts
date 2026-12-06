import { Pool } from "pg";


export function createPool(connectionString: string): Pool {
  const pool = new Pool({ connectionString, max: 10 });

  // An idle client can lose its connection (e.g. Postgres restarts). pg emits
  // 'error' on the pool; with no listener Node treats it as unhandled and the
  // whole process crashes. Log it instead: the pool discards the broken client.
  pool.on("error", (err) => {
    console.error("Unexpected error on idle Postgres client", err);
  });

  return pool;
}

/**
 * Postgres BIGINT can hold values up to 2^63-1, but a JS number is only exact
 * up to 2^53-1. That is why pg returns BIGINT columns as strings. Convert
 * explicitly and fail loudly rather than silently rounding someone's money.
 */
export function toSafeInteger(value: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`BIGINT value ${value} exceeds JavaScript's safe integer range`);
  }
  return n;
}
