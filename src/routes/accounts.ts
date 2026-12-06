import { Router } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { toSafeInteger } from "../db";
import { HttpError } from "../errors";

// strictObject rejects unknown keys. A client sending { "balance_cents": 500 }
// (wrong casing) should get a 400, not an account silently opened at 0.
const createAccountBody = z.strictObject({
  name: z.string().trim().min(1).max(200),
  // z.int() accepts only whole numbers within JS's safe integer range,
  // so 10.5, "100", 1e20 and NaN are all rejected.
  initialBalanceCents: z.int().min(0).default(0),
});

const accountIdParam = z
  .string()
  .regex(/^[1-9][0-9]*$/, "must be a positive integer")
  .transform(Number)
  .refine(Number.isSafeInteger, "is too large");

interface AccountRow {
  id: string; // BIGINT columns arrive as strings, see toSafeInteger
  name: string;
  balance_cents: string;
  created_at: Date;
}

function toAccountJson(row: AccountRow) {
  return {
    id: toSafeInteger(row.id),
    name: row.name,
    balanceCents: toSafeInteger(row.balance_cents),
    createdAt: row.created_at.toISOString(),
  };
}

function validationError(error: z.ZodError): HttpError {
  return new HttpError(400, "validation_error", "Request is invalid", z.flattenError(error));
}

export function accountsRouter(pool: Pool): Router {
  const router = Router();

  router.post("/accounts", async (req, res) => {
    const parsed = createAccountBody.safeParse(req.body);
    if (!parsed.success) throw validationError(parsed.error);

    // Parameterised query ($1, $2): values are sent separately from the SQL,
    // so user input can never change the query (no SQL injection).
    const { rows } = await pool.query<AccountRow>(
      `INSERT INTO accounts (name, balance_cents)
       VALUES ($1, $2)
       RETURNING id, name, balance_cents, created_at`,
      [parsed.data.name, parsed.data.initialBalanceCents],
    );

    const account = toAccountJson(rows[0]);
    res.status(201).location(`/accounts/${account.id}`).json(account);
  });

  router.get("/accounts/:id", async (req, res) => {
    const parsed = accountIdParam.safeParse(req.params.id);
    if (!parsed.success) throw validationError(parsed.error);

    const { rows } = await pool.query<AccountRow>(
      `SELECT id, name, balance_cents, created_at FROM accounts WHERE id = $1`,
      [parsed.data],
    );
    if (rows.length === 0) {
      throw new HttpError(404, "account_not_found", `Account ${parsed.data} does not exist`);
    }

    res.json(toAccountJson(rows[0]));
  });

  return router;
}
