-- 002_idempotency_keys.sql: makes POST /transfers safe to retry.
-- No BEGIN/COMMIT here: src/migrate.ts runs each file in its own transaction,
-- together with the row that records it as applied.

CREATE TABLE idempotency_keys (
    -- The primary key's unique index is what serialises concurrent requests
    -- with the same key: a second INSERT of the same key waits until the
    -- first transaction commits or rolls back.
    key          TEXT        PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 255),
    -- SHA-256 of the request body, to detect a key reused for a different request.
    request_hash TEXT        NOT NULL,
    -- NULL only inside the transaction that claimed the key: it is set before
    -- COMMIT, and a rollback removes the whole row, so committed rows always
    -- point to a transfer.
    transfer_id  BIGINT      UNIQUE REFERENCES transfers (id),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
