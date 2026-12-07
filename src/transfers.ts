import { createHash } from "node:crypto";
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

export interface TransferResult {
  transfer: Transfer;
  /** true if this key was already used and the original transfer is returned. */
  replayed: boolean;
}

/**
 * A fingerprint of the request, used to detect one idempotency key being
 * reused for a different transfer. The object is built field by field so the
 * key order (and therefore the hash) is always the same for the same request.
 */
export function hashTransferRequest(input: TransferInput): string {
  const canonical = JSON.stringify({
    fromAccountId: input.fromAccountId,
    toAccountId: input.toAccountId,
    amountCents: input.amountCents,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Claims the idempotency key, or returns the transfer an earlier request with
 * this key already made.
 *
 * INSERT ... ON CONFLICT DO NOTHING has three outcomes:
 *  - Key is new: the row is inserted (returned), we own the key, carry on.
 *  - Key was committed earlier: nothing is inserted; we look up that request.
 *  - Key is held by a transaction that's still running: Postgres makes this
 *    INSERT wait until that transaction ends. If it commits, we get the second
 *    outcome. If it rolls back, the row disappears and we get the first.
 * That wait is what makes two simultaneous retries safe: only one can run.
 */
async function claimIdempotencyKey(
  client: PoolClient,
  key: string,
  requestHash: string,
): Promise<Transfer | null> {
  const inserted = await client.query(
    `INSERT INTO idempotency_keys (key, request_hash) VALUES ($1, $2)
     ON CONFLICT (key) DO NOTHING
     RETURNING key`,
    [key, requestHash],
  );
  if (inserted.rowCount === 1) return null;

  const { rows } = await client.query<{
    request_hash: string;
    id: string;
    from_account_id: string;
    to_account_id: string;
    amount_cents: string;
    created_at: Date;
  }>(
    `SELECT k.request_hash, t.id, t.from_account_id, t.to_account_id, t.amount_cents, t.created_at
     FROM idempotency_keys k
     JOIN transfers t ON t.id = k.transfer_id
     WHERE k.key = $1`,
    [key],
  );
  const row = rows[0];
  if (row.request_hash !== requestHash) {
    throw new HttpError(409, "idempotency_key_reused", "This idempotency key was already used for a different request");
  }
  return {
    id: toSafeInteger(row.id),
    fromAccountId: toSafeInteger(row.from_account_id),
    toAccountId: toSafeInteger(row.to_account_id),
    amountCents: toSafeInteger(row.amount_cents),
    createdAt: row.created_at.toISOString(),
  };
}

/**
 * Moves money between two accounts, all-or-nothing, at most once per
 * idempotency key.
 *
 * Why the key: a client that times out can't tell whether the transfer
 * happened, so it retries. Without a key, the retry moves the money twice.
 * With one, the retry gets back the original transfer instead.
 *
 * Only successful transfers are remembered. A failed attempt (e.g.
 * insufficient funds) rolls back, key row included, so a later retry with the
 * same key runs again. That's safe because the failed attempt changed nothing.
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
export async function createTransfer(
  pool: Pool,
  input: TransferInput,
  idempotencyKey: string,
): Promise<TransferResult> {
  const { fromAccountId, toAccountId, amountCents } = input;
  if (fromAccountId === toAccountId) {
    throw new HttpError(422, "same_account", "Cannot transfer to the same account");
  }

  return withTransaction(pool, async (client) => {
    // Claim the key before locking any accounts. A request waiting here holds
    // no account locks yet, so it can't be part of a deadlock cycle.
    const requestHash = hashTransferRequest(input);
    const previous = await claimIdempotencyKey(client, idempotencyKey, requestHash);
    if (previous) return { transfer: previous, replayed: true };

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

    // Link the key to the transfer. Commits together with everything above.
    await client.query("UPDATE idempotency_keys SET transfer_id = $2 WHERE key = $1", [idempotencyKey, transferId]);

    return {
      transfer: {
        id: transferId,
        fromAccountId,
        toAccountId,
        amountCents,
        createdAt: rows[0].created_at.toISOString(),
      },
      replayed: false,
    };
  });
}
