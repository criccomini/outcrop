# Outcrop

An outcrop is where rock strata surface: visible, layer by layer, without
digging. **Outcrop** is a **read-only** web dashboard that does the same
for [SlateDB](https://slatedb.io): it inspects databases directly from
object storage, layer by layer.

SlateDB keeps all of its state (manifests, WAL SSTs, L0 SSTs, sorted runs,
checkpoints) in the object store, so the dashboard needs no cooperation from
the running writer. It performs **zero writes**: only manifest reads, SST
metadata reads, and object listings.

Built against SlateDB **0.18.x**; older or newer manifest formats may not
decode.

<p align="center">
  <img src="docs/lsm.png" alt="LSM Tree page: levels by size and key-range coverage for a 75 GiB database" width="780" />
</p>

<details>
<summary><strong>More screenshots</strong></summary>
<p align="center">
  <img src="docs/overview.png" alt="Overview page: sizes, WAL window, epochs, checkpoints, and the storage & garbage breakdown" width="780" />
</p>
</details>

## Features

- **Reads the bucket, not the database**: zero writes, no agent, no writer
  cooperation.
- **Fleet auto-discovery**: point it at stores; every SlateDB in them
  appears.
- **Understands SlateDB**: semantic manifest diffs, a narrated activity
  feed, GC-accurate garbage accounting, health alerts.
- **Visualizes the LSM**: level sizes, key-range coverage (read amp),
  per-SST drill-down, and a timeline of retained manifests by write time.
  Taller ticks group nearby versions. Use the arrows to step through them.
- **Tracks incremental output** in the compaction timeline and Jobs table.
  Open a job and move across the chart or use the arrow keys to inspect
  each worker snapshot and its subcompactions.
- **REST API with OpenAPI**: everything the UI shows is JSON; spec and
  interactive reference at `/api/docs`.
- **Prometheus metrics** at `/metrics`.
- **Cheap to poll**: cached, capped, bounded payloads; open dashboards
  won't run up your S3 bill.
- **One binary**: embedded SPA, `--api-only`/`--ui-only` splits, demo
  data generator included.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/criccomini/outcrop/main/install.sh | sh
```

Downloads the latest release for your platform (Linux x86_64/arm64, macOS
arm64), verifies its checksum, and installs to `~/.local/bin` (override
with `OUTCROP_INSTALL`; pin a version with `OUTCROP_VERSION`). Windows
and Intel-Mac users: grab a binary from the
[releases page](https://github.com/criccomini/outcrop/releases) or build
from source (see Development).

## Running

Everything is one binary, and DBs are **auto-discovered**: the dashboard
walks the configured object store(s) and detects a SlateDB wherever a
prefix has a `manifest/` directory with manifest files in it. The fleet
page lists every discovered DB. Dashboard URLs use `/db/{store}/{path}`,
for example `/db/default/teams/a/demo`. The fleet links add `?overview`
when a DB sits at the store root or its name ends in a dashboard route.
For example, `/db/default` lists the store's DBs, `/db/default?overview`
opens its root DB, and `/db/default/teams/wal?overview` opens the DB
named `teams/wal`.

For a shallow clone, include its parent DBs in discovery on the same
store to inspect and search inherited SSTs. The dashboard only follows
references to discovered parents.

```sh
# Single store from ambient env vars (exactly like slatedb-cli); scans the
# whole store by default, or scoped prefixes via --root (repeatable).
CLOUD_PROVIDER=local LOCAL_PATH=/path/to/store outcrop
CLOUD_PROVIDER=aws AWS_BUCKET=my-bucket ... outcrop serve --root dbs/

# Multiple stores via a self-contained TOML config:
outcrop serve --config stores.toml

# REST API only (no UI). CORS defaults to '*' in this mode so a ui-only
# instance can call it from the browser; restrict with --cors-allow-origin.
outcrop serve --api-only

# UI only: serves just the SPA, with the API base baked into index.html;
# the browser calls that API directly. No object-store config needed here.
outcrop serve --ui-only --api-url http://api-host:8333
```

`stores.toml` carries each store's provider settings inline, keyed by the
[documented env-var names](https://docs.rs/slatedb/latest/slatedb/admin/)
lowercased. Values may reference ambient env vars
with `${VAR}`: that's how multiple stores of the same provider use
different credentials without putting secrets in the file (unset keys also
fall through to the ambient env):

```toml
[[stores]]
name = "local"
provider = "local"            # local | memory | aws | azure | gcp
local_path = "/data/store"
roots = [""]                  # prefixes to scan (default: the store root)

[[stores]]
name = "prod"
provider = "aws"
aws_bucket = "prod-bucket"
aws_region = "us-east-1"
aws_access_key_id = "${PROD_AWS_KEY_ID}"
aws_secret_access_key = "${PROD_AWS_SECRET}"
roots = ["dbs/"]
```

Serve flags:

- `--config FILE`: multi-store TOML, or `--root PREFIX` (repeatable) to
  scope the ambient-env store
- `--listen ADDR` (default `127.0.0.1:8333`)
- `--cache-ttl-secs N` (default 5): object-store reads of mutable state
  are cached and shared across viewers, so polling cost stays bounded
- `--scan-depth N` (default 4), `--scan-ttl-secs N` (default 60) control
  discovery. Known DBs stay available while a scan runs. Up to eight
  roots are scanned concurrently, with a two-minute timeout per root.
- `--api-only`, or `--ui-only --api-url URL`: split deployments
- `--cors-allow-origin ORIGIN` (repeatable)

The dashboard has **no authentication** and, while read-only, exposes DB
metadata (key ranges, checkpoint names, store paths). It binds to
localhost by default; to share it, put it behind a reverse proxy that
handles auth, or at least bind only to a trusted network.

## REST API

Everything the UI shows comes from a JSON API you can use directly:

- `GET /api/dbs` lists discovered databases. Per-DB resources live under
  `/api/dbs/{db}/…` where `{db}` is the id `{store}:{path}` as a single
  path segment (percent-encode any slashes in the path). The root DB
  has an empty path, for example `default:`. Use `GET /api/dbs?rescan=1`
  to request a fresh scan. Concurrent scans share a single walk and
  repeat manual requests reuse the result for 10 seconds.
- `GET /api/dbs/{db}/search?q=69` matches ID fragments of two or more
  characters against SSTs, views and checkpoints in one manifest. It
  returns up to 20 SSTs and 20 checkpoints. SST suffix matches come first.
  Use `manifest_id` for a historical tree and `segment` to prioritize a
  segment. Full IDs also support object, history and compaction lookups.
- `GET /api/dbs/{db}/compactions?progress=true` checks running sorted-run
  merges in the newest snapshot against the live manifest. The optional
  `publication` field lists worker output files visible in the destination
  run, including partially visible files. Historical ranges omit this check.
- `GET /api/dbs/{db}/compactions/{ulid}/input?version=N` estimates the
  on-disk size of a job's input SSTs. Pass the first retained compactions
  version containing the job. Outcrop uses the submission timestamp when
  available and falls back to the job ULID's creation time. It resolves
  sources in the job's segment of the latest retained manifest at or before
  that time, counting each physical file once. Missing sources return 404.
- `GET /api/dbs/{db}/wal` returns up to `limit` files (default 200, maximum
  2,000), newest ID first. Pass `end` to start at or below a WAL ID.
  With `history=true`, a listing larger than the limit also includes a
  time overview bounded by the same limit. It keeps the oldest and
  newest writes plus the largest file per time interval when space permits.
  Replay totals include every listed file above
  `replay_after_wal_id`, including writes newer than the manifest. Write
  rates use retained files in the 30, 60 and 180 seconds ending at the
  cached listing's `observed_at`. Both calculations cover the full main
  store listing. A separate WAL store isn't inspected.
- `GET /api/openapi.json`: OpenAPI 3.1 document covering every endpoint
  and schema. Run `outcrop openapi` to print the same JSON offline.
- `GET /api/docs`: interactive API reference rendering that spec (the
  viewer script loads from a CDN; the spec itself is self-contained).
- `GET /metrics`: Prometheus exposition for every discovered DB (sizes,
  SST counts, WAL window, epochs, manifest freshness), root-level by
  convention. `outcrop_scan_up` is 0 if any root failed discovery. The
  dashboard keeps the last known DBs for that root until a successful scan.

Errors are JSON `{"error": "..."}` with conventional status codes. List
endpoints cap their `limit` parameters server-side because every item can
cost an object-store request.

### Updating existing clients

- For a full tree, replace `/api/dbs/{db}/lsm` with
  `/api/dbs/{db}/manifests/latest` or `/api/dbs/{db}/manifests/{id}`.
  Read the manifest version from `id`. The bounded `/lsm/summary` and
  `/lsm/level` endpoints are unchanged.
- SST views and compaction outputs now expose the file identifier as
  `ulid` in place of `sst_id.ulid`. A view still has its own `view_id`.
- For split deployments, upgrade the UI and API together. Update old
  `/db/store:path` bookmarks to `/db/store/path`.

## Demo

The default `demo` Cargo feature includes the `traffic` command. To build a
dashboard without the demo writer, add `--no-default-features` to the
release build below.

```sh
# Seed three demo DBs into ./demo-data if missing, then simulate live
# traffic against all of them concurrently until Ctrl-C (this is the only
# mode that writes; the dashboard itself never does). Each DB runs at a
# different rate and phase, and randomly (but stably, by name) decides
# whether it's segmented (RFC-0024) so the fleet shows both shapes.
cargo run -- traffic              # --dbs, --rate, --checkpoint-secs, --segments
# add --clean to delete ./demo-data first and start from scratch

# Then watch them (the fleet page lists all three):
CLOUD_PROVIDER=local LOCAL_PATH=$(pwd)/demo-data cargo run
```

Note: `LOCAL_PATH` must be absolute; the object store canonicalizes it.

To explore incremental compaction, seed a fresh local demo store. The
experimental flag also applies to live traffic. Long sorted-run merges
can publish output while the job is running. Short merges may finish
before the first progress update.

On **Compactions**, each sparkline shows cumulative estimated output bytes
scaled to that run's largest observed output. The timeline uses elapsed
time. Table and drawer charts use compactions versions. The worker can
report files before SlateDB publishes them. The drawer highlights files
referenced by the live manifest in teal when that information is available.

```sh
cargo run -- traffic --dir ./demo-data/bulk --dbs 1 --segments 0 --target-size 4GiB \
  --max-garbage 1GiB --sst-bytes 4MiB --incremental-compaction --seed-only
CLOUD_PROVIDER=local LOCAL_PATH=$(pwd)/demo-data/bulk cargo run
```

Use `--target-size` only on a demo DB without concurrent readers. During
bulk seeding, compactor checkpoints expire immediately and the seeder
runs GC when garbage exceeds the budget and again at shutdown. Allow
extra disk space for in-flight compactions and the WAL. Live traffic
keeps SlateDB's default 15-minute compactor checkpoint lifetime.

## Development

Use stable Rust and Node.js 22.13 or newer. The generated TypeScript
response types are checked in so the web build runs independently.
After editing the Rust API schemas, run `npm run generate --prefix web`
and include the updated types. CI checks that they match the API.

```sh
npm ci --prefix web
npm test --prefix web
npm run dev --prefix web    # Vite dev server on :5173, proxies /api to :8333
npx tsc --noEmit            # typecheck the frontend (run inside web/)
cargo test                  # backend unit tests
cargo test --no-default-features  # dashboard without the demo writer
./scripts/smoke.sh          # curl every endpoint against a running server

# Release binary with the frontend embedded (single-file deploy)
npm run build --prefix web && cargo build --release
```

In debug builds the server reads `web/dist` from disk, so after
`npm run build --prefix web` a running debug server picks up frontend
changes without a cargo rebuild; release builds embed the assets.
