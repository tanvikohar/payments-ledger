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

export function transfersRouter(pool: Pool): Router {
  const router = Router();

  router.post("/transfers", async (req, res) => {
    const parsed = createTransferBody.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "validation_error", "Request is invalid", z.flattenError(parsed.error));
    }

    const transfer = await createTransfer(pool, parsed.data);
    res.status(201).json(transfer);
  });

  return router;
}
