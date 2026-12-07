#!/usr/bin/env bash
# End-to-end check against a running API: health, accounts, a transfer, and an
# idempotent retry. Used by CI against the docker compose stack; also works
# against `npm run dev`.
#
# Usage: ./scripts/smoke-test.sh [base-url]     (default http://localhost:3000)
set -euo pipefail

BASE_URL="${1:-http://localhost:3000}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
json_id() { sed -E 's/.*"id":([0-9]+).*/\1/'; }

# POST with JSON body. Writes the body to $TMP/body and headers to
# $TMP/headers, and prints the HTTP status code.
post() {
  local path="$1" body="$2"; shift 2
  curl -sS -o "$TMP/body" -D "$TMP/headers" -w '%{http_code}' \
    -X POST "$BASE_URL$path" -H 'content-type: application/json' "$@" -d "$body"
}

echo "-> GET /health"
curl -fsS "$BASE_URL/health" | grep -q '"status":"ok"' || fail "health check"

echo "-> POST /accounts (x2)"
[ "$(post /accounts '{"name":"Smoke Alice","initialBalanceCents":10000}')" = 201 ] || fail "create Alice: $(cat "$TMP/body")"
ALICE="$(json_id < "$TMP/body")"
[ "$(post /accounts '{"name":"Smoke Bob"}')" = 201 ] || fail "create Bob: $(cat "$TMP/body")"
BOB="$(json_id < "$TMP/body")"

KEY="smoke-$(date +%s)-$$"
TRANSFER="{\"fromAccountId\":$ALICE,\"toAccountId\":$BOB,\"amountCents\":2500}"

echo "-> POST /transfers"
[ "$(post /transfers "$TRANSFER" -H "Idempotency-Key: $KEY")" = 201 ] || fail "transfer: $(cat "$TMP/body")"
FIRST_ID="$(json_id < "$TMP/body")"

echo "-> POST /transfers again with the same key (should replay)"
[ "$(post /transfers "$TRANSFER" -H "Idempotency-Key: $KEY")" = 201 ] || fail "retry: $(cat "$TMP/body")"
grep -qi '^idempotent-replayed: true' "$TMP/headers" || fail "retry was not marked as a replay"
[ "$(json_id < "$TMP/body")" = "$FIRST_ID" ] || fail "retry returned a different transfer"

echo "-> GET /accounts/$ALICE (money moved once)"
curl -fsS "$BASE_URL/accounts/$ALICE" | grep -q '"balanceCents":7500' || fail "Alice's balance should be 7500"

echo "-> POST /transfers with the same key but a different amount (should be 409)"
DIFFERENT="{\"fromAccountId\":$ALICE,\"toAccountId\":$BOB,\"amountCents\":1}"
[ "$(post /transfers "$DIFFERENT" -H "Idempotency-Key: $KEY")" = 409 ] || fail "expected 409: $(cat "$TMP/body")"

echo "Smoke test passed"
