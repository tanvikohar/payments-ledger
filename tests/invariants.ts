import type { Pool } from "pg";

/**
 * Rules that must hold after ANY sequence of transfers, however they
 * interleave. If concurrency ever breaks the code, one of these breaks too.
 */
export async function expectLedgerConsistent(pool: Pool, expectedTotalCents: number): Promise<void> {
  const { rows } = await pool.query(`
    SELECT
      -- Money is never created or destroyed by transfers.
      (SELECT coalesce(sum(balance_cents), 0)::bigint FROM accounts) AS total,
      -- No account is overdrawn.
      (SELECT count(*)::int FROM accounts WHERE balance_cents < 0) AS negative,
      -- Double entry: all entries together sum to zero...
      (SELECT coalesce(sum(amount_cents), 0)::bigint FROM ledger_entries) AS entries_sum,
      -- ...and each transfer has exactly 2 entries summing to zero.
      (SELECT count(*)::int FROM (SELECT transfer_id FROM ledger_entries
                                  GROUP BY transfer_id
                                  HAVING count(*) <> 2 OR sum(amount_cents) <> 0) x) AS unbalanced_transfers,
      -- Each transfer's entries are exactly -amount on the sender and
      -- +amount on the receiver (this also catches transfers with no entries).
      (SELECT count(*)::int FROM transfers t
        WHERE NOT EXISTS (SELECT 1 FROM ledger_entries e WHERE e.transfer_id = t.id
                            AND e.account_id = t.from_account_id AND e.amount_cents = -t.amount_cents)
           OR NOT EXISTS (SELECT 1 FROM ledger_entries e WHERE e.transfer_id = t.id
                            AND e.account_id = t.to_account_id AND e.amount_cents = t.amount_cents)) AS mismatched_transfers`);

  expect(rows[0]).toEqual({
    total: String(expectedTotalCents),
    negative: 0,
    entries_sum: "0",
    unbalanced_transfers: 0,
    mismatched_transfers: 0,
  });
}

/**
 * Every account's balance must equal its starting balance plus the sum of its
 * ledger entries. The stored balance and the ledger history must agree.
 * (Starting balances come from initialBalanceCents, which has no ledger entry,
 * so the test has to supply them.)
 */
export async function expectBalancesMatchLedger(pool: Pool, startingBalances: Map<number, number>): Promise<void> {
  const { rows } = await pool.query<{ id: number; balance: string; entries: string }>(`
    SELECT a.id::int AS id,
           a.balance_cents::text AS balance,
           coalesce(sum(e.amount_cents), 0)::text AS entries
    FROM accounts a
    LEFT JOIN ledger_entries e ON e.account_id = a.id
    GROUP BY a.id
    ORDER BY a.id`);

  const mismatches = rows.filter(
    (r) => BigInt(r.balance) !== BigInt(startingBalances.get(r.id) ?? 0) + BigInt(r.entries),
  );
  expect(mismatches).toEqual([]);
}
