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

Point Outcrop at a local directory, then open
[http://127.0.0.1:8333](http://127.0.0.1:8333). Outcrop discovers SlateDB
databases automatically.

```sh
CLOUD_PROVIDER=local LOCAL_PATH=/path/to/store outcrop
```

**Outcrop has no built-in authentication.** Keep it on localhost or put
it behind a reverse proxy that requires sign-in.

[Cloud storage, `--config`, and discovery](docs/running.md) ·
[All guides](docs/README.md)

## REST API

List discovered databases and their IDs.

```sh
curl -fsS http://127.0.0.1:8333/api/dbs
```

See the [API guide](docs/api.md) for example queries, or open the
[interactive reference](http://127.0.0.1:8333/api/docs). Run
`outcrop openapi` to print the spec offline.

## Demo

Start the demo writer. It updates three local databases until Ctrl-C.

```sh
outcrop traffic
```

In another terminal, start the read-only dashboard from the same directory.

```sh
CLOUD_PROVIDER=local LOCAL_PATH="$PWD/demo-data" outcrop
```

[Watch the demo](http://127.0.0.1:8333) ·
[Tune traffic and explore incremental compaction](docs/demo.md)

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
