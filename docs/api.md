# REST API

Outcrop serves a read-only JSON API alongside the dashboard. The
[interactive reference](http://127.0.0.1:8333/api/docs) at `/api/docs`
lists the endpoints, parameters, and response schemas. Its viewer loads
from a CDN. Get the self-contained OpenAPI 3.1 document from
`/api/openapi.json` or run `outcrop openapi` offline.

## Query a database

[Start Outcrop](running.md) and list the databases it found.

```sh
curl -fsS http://127.0.0.1:8333/api/dbs
```

Each entry in `dbs` has an `id` of the form `{store}:{path}`. Use that ID
as a single URL segment under `/api/dbs/`. You can keep the colon, but
encode slashes in the path as `%2F`.

| ID from the listing | Overview request |
| --- | --- |
| `default:demo-db-1` | `GET /api/dbs/default:demo-db-1/overview` |
| `default:teams/a/demo` | `GET /api/dbs/default:teams%2Fa%2Fdemo/overview` |
| `default:` (store root) | `GET /api/dbs/default:/overview` |

Try these requests against the first [demo database](demo.md).

```sh
db=http://127.0.0.1:8333/api/dbs/default:demo-db-1
curl -fsS "$db/overview"
curl -fsS "$db/manifests?limit=5"
curl -fsS "$db/lsm/summary"
```

To refresh the listing, request `GET /api/dbs?rescan=1`. Concurrent
requests share one scan. Repeated manual requests reuse the result for
10 seconds.

## Inspect a database

Paths in this section are relative to `/api/dbs/{db}`.

| To inspect | GET path |
| --- | --- |
| Sizes, counts, and warnings | `/overview` |
| Recent changes between manifests | `/activity` |
| Retained manifest versions and timestamps | `/manifests/ids` |
| Manifest summaries, newest first | `/manifests` |
| The full tree | `/manifests/latest` or `/manifests/{id}` |
| Changes between two retained versions | `/manifests/diff?a={older}&b={newer}` |
| Level sizes and key coverage | `/lsm/summary` |
| SSTs in L0 or a sorted run | `/lsm/level` or `/lsm/level?run={id}` |
| One SST's metadata and block index | `/ssts/{ulid}` |
| Checkpoints and clone parents | `/checkpoints` and `/clones` |
| Storage breakdown and observed deletions | `/garbage` and `/garbage/events` |

When drilling into a level, pass the summary's `manifest_id` and, if
present, `segment` to `/lsm/level` to inspect the same tree.

List endpoints cap `limit` because each uncached version can cost an
object-store read. A request returns at most 500 manifest summaries or
200 compaction versions. An unknown database returns HTTP 404 with a
JSON body like `{"error":"no such database: default:missing"}`.

### Search by ID

`GET /search?q=69` matches fragments of at least two characters against
SST, view, and checkpoint IDs in the latest manifest. It returns up to
20 SSTs and 20 checkpoints, ranking SST suffix matches first.

Use `manifest_id` to search an older tree and `segment` to prefer a
segment among equally good matches. A full ULID also looks up the SST
object, recent manifest references, and compaction jobs.

### Inspect compactions

- `GET /compactor/state` returns the current manifest ID and compactor
  snapshot. `GET /compactions` lists retained snapshots, newest first.
- `GET /compactions?progress=true` checks running sorted-run merges in the
  newest snapshot against the live manifest. When available,
  `publication.sst_ulids` lists worker outputs visible in the destination
  run, including partially visible files. Supplying `start` or `end`
  skips this check.
- `GET /compactions/{ulid}?version=N` returns one job as of snapshot `N`.
  Omit `version` for its current state.
- `GET /compactions/{ulid}/input?version=N` estimates input bytes. Use the
  first retained compactions version containing the job. Outcrop checks
  the job's segment in the latest retained manifest at or before
  submission. If the submission time is unavailable, it uses the ULID's
  creation time. It counts each physical file once and returns 404 if it
  can't resolve all sources.

### Read the write-ahead log

`GET /wal` returns files newest ID first. Set `limit` to change the page
size (default 200, maximum 2,000). To continue after a page ending at ID
501, request `/wal?end=500`. The upper bound is inclusive.

- `history=true` adds a time overview when the listing exceeds `limit`.
  It keeps the oldest and newest writes and the largest file per time
  interval as space permits, up to the same limit.
- Replay totals include every file above `replay_after_wal_id`, even
  writes newer than the manifest.
- Write statistics cover the 30, 60, and 180 seconds ending at the
  cached listing's `observed_at`.

Replay totals and write statistics use the full listing in the main
store, regardless of pagination. Outcrop doesn't inspect a separate WAL
store.

## Health and metrics

`GET /api/health` returns service status and fleet counts without starting
a scan. Scrape `GET /metrics` for Prometheus gauges covering sizes, SST
counts, the WAL window, epochs, and manifest freshness.

- `outcrop_scan_up` is 0 if any scan root failed. The listing retains that
  root's last known databases until a successful scan.
- `slatedb_up{db="default:demo-db-1"}` is 0 if Outcrop couldn't read that
  database's latest manifest.

## Updating existing clients

- Replace `/api/dbs/{db}/lsm` with `/api/dbs/{db}/manifests/latest` or
  `/api/dbs/{db}/manifests/{id}` for a full tree. Read the version from
  `id`. The bounded `/lsm/summary` and `/lsm/level` endpoints are unchanged.
- Read the physical file ID from `ulid` in place of `sst_id.ulid` on SST
  views and compaction outputs. Each view still has its own `view_id`.
- Upgrade separate UI and API servers together. Change old dashboard
  bookmarks from `/db/store:path` to `/db/store/path`.
