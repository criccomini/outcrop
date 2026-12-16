# REST API

Outcrop serves a read-only JSON API alongside the dashboard. Open
`/api/docs` on a running server for an interactive reference (its viewer
script loads from a CDN), fetch the self-contained OpenAPI 3.1 document
at `/api/openapi.json`, or print it offline with `outcrop openapi`.

## Query a database

[Start Outcrop](running.md) and list discovered databases:

```sh
curl -fsS http://127.0.0.1:8333/api/dbs
```

Each entry in `dbs` has an `id` of the form `{store}:{path}`. Pass it as
a single path segment under `/api/dbs/`: you can keep the colon raw, but
percent-encode any `/` in the path as `%2F`.

| ID from `/api/dbs` | Overview request |
| --- | --- |
| `default:demo-db-1` | `GET /api/dbs/default:demo-db-1/overview` |
| `default:teams/a/demo` | `GET /api/dbs/default:teams%2Fa%2Fdemo/overview` |
| `default:` (store root) | `GET /api/dbs/default:/overview` |

Example queries against the first [demo database](demo.md):

```sh
db=http://127.0.0.1:8333/api/dbs/default:demo-db-1
curl -fsS "$db/overview"
curl -fsS "$db/manifests?limit=5"
curl -fsS "$db/lsm/summary"
```

Request `GET /api/dbs?rescan=1` to force a discovery walk. Concurrent
requests share one scan, and repeated manual rescans reuse the result
for 10 seconds.

## Inspect a database

Paths below are relative to `/api/dbs/{db}`. Errors are JSON
`{"error": "..."}` with conventional status codes (for example, an
unknown database returns HTTP 404 with
`{"error":"no such database: default:missing"}`).

| To inspect | GET path |
| --- | --- |
| Headline stats, counts, and warnings | `/overview` |
| Recent manifest transitions | `/activity` |
| Retained manifest versions and timestamps | `/manifests/ids` |
| Manifest summaries, newest first | `/manifests` |
| Full manifest tree | `/manifests/latest` or `/manifests/{id}` |
| Structural diff between two retained versions | `/manifests/diff?a={older}&b={newer}` |
| Per-level aggregates and key-coverage histogram | `/lsm/summary` |
| SSTs in L0 or a sorted run | `/lsm/level` or `/lsm/level?run={id}` |
| One SST's metadata, stats, and block index | `/ssts/{ulid}` |
| Write-ahead log listing and write stats | `/wal` ([details](#read-the-write-ahead-log)) |
| Compactor state, history, jobs, and input size | `/compactor/state`, `/compactions`, `/compactions/{ulid}`, `/compactions/{ulid}/input` ([details](#inspect-compactions)) |
| Checkpoints and clone parents (`external_dbs`) | `/checkpoints` and `/clones` |
| Space-amplification report and observed deletions | `/garbage` and `/garbage/events` |
| Cross-resource ID lookup | `/search` ([details](#search-by-id)) |

When drilling into a level from `/lsm/summary`, pass that response's
`manifest_id` and (if present) `segment` to `/lsm/level` so both inspect
the same tree.

List and detail endpoints cap their size server-side because uncached
versions cost object-store reads and large trees/SSTs can be huge:

- `/manifests`: default `limit=50`, max `500`
- `/activity`: default `limit=20`, max `200`
- `/compactions`: default `limit=20`, max `200`
- `/lsm/level`: default `limit=64`, max `200`
- `/wal`: default `limit=200`, max `2000`
- `/ssts/{ulid}`: `block_limit` default and max `2000`

### Search by ID

`GET /search?q=...` behaves differently depending on the query format:

- **ID fragment** (2–35 alphanumeric/hyphen characters, not a full ULID
  or UUID): searches a single manifest (`manifest_id`, default latest)
  and returns up to 20 `sst_matches` (when `< 26` characters with no
  `-`, matching SST and view IDs with suffix matches ranked first and
  `segment` breaking ties) and up to 20 `checkpoints`.
- **Full ULID** (26 characters): looks up the SST object (`sst_object`),
  up to 20 referencing manifests within the newest 80 (`manifests`), and
  matching compaction jobs or outputs within the newest 30 `.compactions`
  versions (`compactions`). It does not run fragment matching and
  ignores `manifest_id` and `segment`.
- **Full UUID**: matches checkpoints in the latest manifest (ignores
  `manifest_id`).

### Inspect compactions

- `GET /compactor/state` returns the current manifest ID and live
  `.compactions` snapshot. `GET /compactions` lists retained snapshots,
  newest first.
- `GET /compactions?progress=true` checks running sorted-run merges in
  the newest snapshot against the live manifest. When available,
  `publication.sst_ulids` lists worker outputs visible in the
  destination run, including partially visible files. Passing `start` or
  `end` skips this check.
- `GET /compactions/{ulid}?version=N` returns one job as of snapshot
  `N`. Omit `version` for its current state.
- `GET /compactions/{ulid}/input?version=N` (`version` required)
  estimates the original input SST bytes. Pass the first retained
  `.compactions` version containing the job. Outcrop checks the job's
  segment in the retained manifest at or before submission (falling back
  to the job ULID's timestamp if submission time is unavailable), counts
  each physical file once, and returns 404 if it cannot resolve all
  sources.

### Read the write-ahead log

`GET /wal` returns files newest ID first (`limit` default 200, max
2,000). To page older than a slice ending at ID 501, request
`/wal?end=500` (`end` is inclusive).

- `history=true` adds a time overview when the retained listing exceeds
  `limit`, keeping the oldest and newest writes plus the largest file
  per time interval up to the same limit.
- Replay totals include every listed file above `replay_after_wal_id`,
  including writes newer than the manifest.
- Write statistics cover the 30, 60, and 180 seconds ending at the
  cached listing's `observed_at`.

Replay totals and write statistics cover the full main-store WAL
listing regardless of pagination. Outcrop does not inspect a separate
WAL object store.

## Health and metrics

- `GET /api/health` returns service status and cached fleet counts
  without triggering a discovery walk.
- `GET /metrics` (root-level) exposes Prometheus gauges for every
  discovered database (sizes, SST counts, WAL window, epochs,
  checkpoints, clones, and manifest freshness).
  - `outcrop_scan_up` is `0` if any scan root failed (that root retains
    its last known databases until a scan succeeds).
  - `slatedb_up{db="default:demo-db-1"}` is `0` if Outcrop could not
    read that database's latest manifest.

## Updating existing clients

- Replace `/api/dbs/{db}/lsm` with `/api/dbs/{db}/manifests/latest` or
  `/api/dbs/{db}/manifests/{id}` for a full tree. Read the version from
  `id`. The bounded `/lsm/summary` and `/lsm/level` endpoints are
  unchanged.
- Read the physical file ID from `ulid` instead of `sst_id.ulid` on SST
  views and compaction outputs. Each view still has its own `view_id`.
- Upgrade separate UI and API servers together. Update old dashboard
  bookmarks from `/db/store:path` to `/db/store/path`.
