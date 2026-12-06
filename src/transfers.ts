import type { Pool, PoolClient } from "pg";
import { toSafeInteger, withTransaction } from "./db";
import { HttpError } from "./errors";

export interface TransferInput {
  fromAccountId: number;
  toAccountId: number;
  amountCents: number;
}

export interface Transfer extends TransferInput {
  id: number;
  createdAt: string;
}

/** Locks one account row until the transaction ends, and returns its balance. */
async function lockAccount(client: PoolClient, accountId: number): Promise<bigint> {
  const { rows } = await client.query<{ balance_cents: string }>(
    "SELECT balance_cents FROM accounts WHERE id = $1 FOR UPDATE",
    [accountId],
  );
  if (rows.length === 0) {
    throw new HttpError(404, "account_not_found", `Account ${accountId} does not exist`);
  }
  return BigInt(rows[0].balance_cents);
}

/**
 * Moves money between two accounts, all-or-nothing.
 *
 * Why the locks: without them, two transfers out of an account holding $100
 * could both read "$100", both decide $80 is affordable, and both commit,
 * leaving -$60. SELECT ... FOR UPDATE makes the second transfer wait until the
 * first commits, then it reads the new balance ($20) and is rejected.
 *
 * Why lock in id order: if transfer 1 (A->B) locks A then waits for B, while
 * transfer 2 (B->A) locks B then waits for A, each waits for the other forever
 * (a deadlock). If everyone locks the lower id first, transfer 2 also starts
 * with A, so it simply waits behind transfer 1. A cycle can't form.
 */
export async function createTransfer(pool: Pool, input: TransferInput): Promise<Transfer> {
  const { fromAccountId, toAccountId, amountCents } = input;
  if (fromAccountId === toAccountId) {
    throw new HttpError(422, "same_account", "Cannot transfer to the same account");
  }

  return withTransaction(pool, async (client) => {
    const [firstId, secondId] = fromAccountId < toAccountId ? [fromAccountId, toAccountId] : [toAccountId, fromAccountId];
    const balances = new Map<number, bigint>();
    balances.set(firstId, await lockAccount(client, firstId));
    balances.set(secondId, await lockAccount(client, secondId));

    // BigInt so the arithmetic is exact even near the top of the range.
    const amount = BigInt(amountCents);
    if (balances.get(fromAccountId)! < amount) {
      throw new HttpError(422, "insufficient_funds", `Account ${fromAccountId} has insufficient funds`);
    }
    // Postgres would accept a larger BIGINT, but the API couldn't then
    // return that balance as an exact JSON number. Refuse it up front.
    if (balances.get(toAccountId)! + amount > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new HttpError(422, "balance_limit_exceeded", `Account ${toAccountId} would exceed the maximum balance`);
    }

    const { rows } = await client.query<{ id: string; created_at: Date }>(
      `INSERT INTO transfers (from_account_id, to_account_id, amount_cents)
       VALUES ($1, $2, $3)
       RETURNING id, created_at`,
      [fromAccountId, toAccountId, amountCents],
    );
    const transferId = toSafeInteger(rows[0].id);

    // Double entry: the two rows always sum to zero.
    await client.query(
      `INSERT INTO ledger_entries (transfer_id, account_id, amount_cents)
       VALUES ($1, $2, $3), ($1, $4, $5)`,
      [transferId, fromAccountId, -amountCents, toAccountId, amountCents],
    );

    // Relative updates (balance - $2), computed by Postgres on the locked row.
    await client.query("UPDATE accounts SET balance_cents = balance_cents - $2 WHERE id = $1", [fromAccountId, amountCents]);
    await client.query("UPDATE accounts SET balance_cents = balance_cents + $2 WHERE id = $1", [toAccountId, amountCents]);

    return {
      id: transferId,
      fromAccountId,
      toAccountId,
      amountCents,
      createdAt: rows[0].created_at.toISOString(),
    };
  });
}
