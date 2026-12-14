#!/usr/bin/env bash
# Smoke-test a running dashboard. Optionally select a DB by its store:path id.
set -euo pipefail

HOST="${1:-127.0.0.1:8333}"
BASE="http://$HOST/api"

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

get() {
  curl -fsS "$BASE$1" || fail "GET $1"
}

echo "smoke-testing $BASE ..."

get /health | jq -e '.status == "ok" and .store_count >= 1' > /dev/null || fail "health status"
DBS=$(get /dbs)
echo "$DBS" | jq -e '(.dbs | length) >= 1 and has("scanned_at")' > /dev/null || fail "dbs listing"
ID=${2:-$(echo "$DBS" | jq -r '.dbs[0].id')}
ENC=$(jq -rn --arg id "$ID" '$id | @uri')
db() {
  get "/dbs/$ENC$1"
}
echo "  using db '$ID'"

LATEST=$(db /overview | jq -e 'select(.manifest_id >= 1 and .sst_count >= 0 and (.warnings | type == "array")) | .manifest_id') || fail "overview"
db "/lsm/summary?manifest_id=$LATEST" | jq -e --argjson id "$LATEST" '.manifest_id == $id and (.levels[0].coverage | length) == .buckets' > /dev/null || fail "lsm summary"
db "/lsm/level?manifest_id=$LATEST&limit=1" | jq -e '(.ssts | length) <= 1' > /dev/null || fail "lsm level"
db /wal | jq -e 'has("next_wal_sst_id") and (.entries | type == "array")' > /dev/null || fail "wal shape"

OLDEST=$(db /manifests/ids | jq -e '.[0].id') || fail "manifest ids"
db "/manifests?limit=10" | jq -e 'length >= 1 and length <= 10' > /dev/null || fail "manifests list"
db /manifests/latest | jq -e ".id >= $LATEST and (.tree | has(\"l0\") and has(\"runs\"))" > /dev/null || fail "manifest latest"
if [ "$OLDEST" != "$LATEST" ]; then
  db "/manifests/diff?a=$OLDEST&b=$LATEST" | jq -e ".a == $OLDEST and .b == $LATEST" > /dev/null || fail "manifest diff"
fi

# Inspect and search for the same SST, including when the root tree is empty.
ULID=$(db "/manifests/$LATEST" | jq -er --argjson id "$LATEST" '
  select(.id == $id) | (first((.tree, .segments[].tree) | (.l0[], .runs[].ssts[])) // null) |
  if . == null then "" else .ulid end
') || fail "manifest by id or SST identifier"
if [ -n "$ULID" ]; then
  db "/ssts/$ULID?block_limit=1" | jq -e '.size_bytes > 0 and (.index | .total_blocks >= 1 and (.blocks | length) == 1 and .truncated == (.total_blocks > 1))' > /dev/null || fail "sst detail"
  db "/search?q=$ULID" | jq -e '.sst_object != null and (.manifests | length) >= 1' > /dev/null || fail "search"
else
  echo "  (no compacted SSTs to drill into)"
fi

db "/activity?limit=5" | jq -e 'type == "array"' > /dev/null || fail "activity"
db /compactor/state | jq -e 'has("manifest_id")' > /dev/null || fail "compactor state"
JOB=$(db /compactions | jq -er 'select(type == "array") | first(.[] | select(.compactions | length > 0) | "\(.compactions[0].id)?version=\(.id)") // ""') || fail "compactions list"
if [ -n "$JOB" ]; then
  db "/compactions/$JOB" | jq -e --arg id "${JOB%%\?*}" '.id == $id' > /dev/null || fail "compaction job"
fi
db /checkpoints | jq -e 'type == "array"' > /dev/null || fail "checkpoints"
db /clones | jq -e 'type == "array"' > /dev/null || fail "clones"
db /garbage | jq -e '.stored_bytes >= 0 and (.compacted.stored_count >= 0) and (.stored_bytes == .live_bytes + .pinned_bytes + .reclaimable_bytes)' > /dev/null || fail "garbage invariants"
db /garbage/events | jq -e '.events | type == "array"' > /dev/null || fail "garbage events"

# Unknown DB ids must 404.
STATUS=$(curl -sS -o /dev/null -w '%{http_code}' "$BASE/dbs/nope%3Amissing/overview")
[ "$STATUS" = "404" ] || fail "unknown db 404 (got $STATUS)"

curl -fsS "http://$HOST/metrics" | grep '^slatedb_up' > /dev/null || fail "metrics"
get /openapi.json | jq -e '.openapi and (.paths | length) >= 20' > /dev/null || fail "openapi.json"
get /docs | grep "api-reference" > /dev/null || fail "docs page"

echo "all endpoints OK"
