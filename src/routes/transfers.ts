import { Router } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { HttpError } from "../errors";
import { createTransfer } from "../transfers";

const createTransferBody = z.strictObject({
  fromAccountId: z.int().min(1),
  toAccountId: z.int().min(1),
  amountCents: z.int().min(1),
});

// Printable ASCII, no spaces, so keys can't hide invisible characters.
// UUIDs, which is what most clients send, fit easily.
const idempotencyKeyHeader = z
  .string({ error: "Idempotency-Key header is required" })
  .regex(/^[\x21-\x7E]{1,255}$/, "Idempotency-Key must be 1-255 printable ASCII characters without spaces");

export function transfersRouter(pool: Pool): Router {
  const router = Router();

  router.post("/transfers", async (req, res) => {
    // Required, not optional: a payment that can't be retried safely is a bug
    // waiting for the first network timeout.
    const key = idempotencyKeyHeader.safeParse(req.get("Idempotency-Key"));
    if (!key.success) {
      throw new HttpError(400, "invalid_idempotency_key", key.error.issues[0].message);
    }

    const parsed = createTransferBody.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "validation_error", "Request is invalid", z.flattenError(parsed.error));
    }

    const { transfer, replayed } = await createTransfer(pool, parsed.data, key.data);
    // A replay returns exactly what the first request got: same status, same
    // body. The header lets a client (or a test) tell the two apart.
    if (replayed) res.set("Idempotent-Replayed", "true");
    res.status(201).json(transfer);
  });

  return router;
}
