# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A **read-only** web dashboard for inspecting SlateDB databases directly from object storage: a Rust (axum) API server plus a React SPA, shipped as a single binary (`serve` with UI+API/api-only/ui-only modes, plus a `traffic` demo subcommand). DBs are **auto-discovered** by walking the configured store(s) for prefixes with a `manifest/` directory; multiple stores come from a TOML config (`--config`). The dashboard performs zero writes — only manifest reads, SST metadata reads, and object listings. The default `demo` feature enables `traffic` in `src/demo.rs` and `src/demo/bulk.rs`, the only code that writes to databases.

## Workflow

Always commit after making progress (e.g. after each fix or coherent unit of work), using conventional commit syntax (`fix:`, `feat:`, `chore:`, `docs:`, with an optional scope like `fix(web):`).

## Commands

```sh
# Seed demo DBs (demo-db-1..3) if missing, then churn them concurrently
# until Ctrl-C: varying-rate puts/deletes, embedded compactor + GC enabled
cargo run -- traffic                # --dbs N fleet size; --clean wipes ./demo-data first;
                                    # each DB randomly (stably by name) segments or not (--segments overrides)

# Bulk mode: --target-size switches seeding to unthrottled batched writes
# (embedded compactor and explicit GC) until the manifest's live bytes reach
# the target; resumable, since progress is measured from the store. Re-runs
# against an existing DB must repeat the same flags (key space isn't
# persisted). SST count ≈ target-size / sst-bytes.
cargo run -- traffic --target-size 50GiB --seed-only   # defaults: --dbs 1,
                                    # --value-bytes 4KiB..64KiB, --sst-bytes 32MiB;
                                    # --no-wal halves seed bytes written.
# Seeding is chunked: writes pause + GC when non-live bytes exceed
# --max-garbage (default 32GiB). Only bulk seeding shortens the default
# 15-minute compactor checkpoint lifetime to zero. Use a demo DB without
# concurrent readers. Peak disk per DB ≈ target-size + max-garbage +
# in-flight compaction slack. --incremental-compaction enables experimental
# sorted-run commits and 500ms worker heartbeats during bulk seeding.

# Run the server (UI + API on 127.0.0.1:8333; LOCAL_PATH must be absolute).
# DBs are auto-discovered; there is no --path.
CLOUD_PROVIDER=local LOCAL_PATH=$(pwd)/demo-data cargo run
# Also: serve --config stores.toml (multi-store), --root PREFIX (scoped scan),
# serve --api-only (JSON + /metrics, CORS '*' by default), or
# serve --ui-only --api-url http://host:8333 (SPA only, browser calls API)

cargo test                          # backend unit tests
cargo test --no-default-features    # dashboard without the demo writer
cargo test diff::                   # single module (also: convert::, cache::)
./scripts/smoke.sh                  # curl every endpoint against a running server

npm ci --prefix web
npm run generate --prefix web       # regenerate response types after API changes
npm test --prefix web
npm run dev --prefix web            # Vite dev server on :5173, proxies /api to :8333
npm run build --prefix web          # tsc --noEmit && vite build → web/dist
npx tsc --noEmit                    # typecheck only (run inside web/)

# Single-binary release (frontend embedded via rust-embed)
npm run build --prefix web && cargo build --release
```

In **debug** builds rust-embed serves `web/dist` from disk at runtime, so after `npm run build --prefix web` a running debug server picks up frontend changes without a cargo rebuild. Release builds embed the assets at compile time.

Object store configuration comes from ambient environment variables exactly like `slatedb-cli` (`CLOUD_PROVIDER=local|memory|aws|azure|gcp` plus provider-specific vars), or from a `--config` TOML with the same keys lowercased inline per store (`${VAR}` values interpolate from the ambient env; stores are built pre-runtime in `src/config.rs` because slatedb's loaders read the process env).

## Architecture

`routes::root_router` nests per-DB routes under `/api/dbs/{db}`. The `DbState` extractor resolves the encoded `store:path` id through the registry. Discovery serves known DBs during refresh, keeps the previous results for failed roots and drops caches for vanished DBs. The SPA uses `/db/{store}/{path}` and parses the page suffix in `web/src/lib/dbroute.ts`. The `?overview` marker disambiguates root DBs and DB names ending in a page suffix.

- **Caching (`src/state.rs`, `src/cache.rs`)** keeps polling costs bounded across viewers. A `TtlCache` (default 5s, `--cache-ttl-secs`) holds its mutex across a refresh so concurrent callers share a fetch. Live job queries use the same compactor snapshot as the jobs list. Bounded LRUs hold immutable manifests, their summaries, compaction versions and SST details. The summary cache fits a full history page, and SST block limits apply on read. Range queries use retained versions from the listing, while point lookups can read a new version before the listing refreshes.
- **Compacted listing (`CompactedCache` in `src/state.rs`)** grows with DB size. TTL refreshes use an overlapping offset LIST because SlateDB assigns ULIDs before uploads finish. For older uploads referenced by the live manifest, the garbage report probes individual objects, widens a bounded LIST for a recent batch, or schedules a background full sweep for large ancient gaps. Background full sweeps run at `max(60s, 20 × last sweep duration)` and preserve additions seen since the sweep began. Compacted SST deletion events surface on sweep cadence, so the snapshot may briefly list GC'd SSTs. The observer checks deletions against a manifest read after the listing.
- **API types** live in `src/dto.rs`. Document handlers with `#[utoipa::path]` and register them in `src/routes/openapi.rs`. Both `outcrop openapi` and `/api/openapi.json` expose the schema. `npm run generate --prefix web` regenerates `web/src/api/types.ts`. On omitted `Option` fields use `skip_serializing_if` and `#[schema(nullable = false)]`. Keys use `KeyDto { hex, utf8? }` with `utf8` only when printable. SST views have distinct logical `view_id` and physical `ulid` identifiers. Count every view, but count bytes once per physical file.
- **Diff (`src/diff.rs`)**: pure function diffing two manifest DTOs keyed on stable identifiers (L0 view ULIDs, sorted-run ids, checkpoint UUIDs); unit-tested in-file.
- **LSM summary (`src/summary.rs`)**: the LSM page uses `/api/dbs/{db}/lsm/summary` for per-level aggregates plus a 96-bucket max-point-depth coverage histogram, with per-SST detail only for levels ≤64 SSTs, so payloads stay bounded for huge trees. Pure and unit-tested in-file; results cached in an `LruMap` keyed `(manifest_id, segment)`. One segment per response (`?segment=i`; omitted = root, falling to segment 0 when a segmented DB's root is empty). Levels past the detail cap drill down via `/api/dbs/{db}/lsm/level` (`?run=id&start=hex&end=hex`), which slices one level's SSTs by key range from the cached manifest — pure CPU, no store requests.
- **Errors (`src/error.rs`)**: `ApiError` → JSON `{"error": ...}` with proper status. Do not put underlying object-store errors in client-facing messages — they embed server-side paths; log at `debug` and return a generic message (see `routes/ssts.rs`).
- **Static serving (`src/assets.rs`)**: unknown non-API paths fall back to `index.html` for client-side routing; `/api/*` paths must 404 as JSON instead.
- **List endpoints** cap their `limit` (manifests 500, compactions 200, both clamped to ≥1) and must keep it enforced for every parameter combination — each manifest summary or compactions version in a range costs one object-store GET.
- **Frontend**: react-query hooks in `web/src/api/client.ts` (live pages poll at `LIVE_REFETCH_MS`), pages in `web/src/pages/`, shared rendering in `web/src/components/` (`QueryGate` wraps loading/error states, `KeyDisplay`/`keyText` render `KeyDto`s).

## slatedb crate gotcha

The pinned `slatedb` crates.io release does not always match the same-named git tag. When checking what a slatedb API actually does, read the vendored source under `~/.cargo/registry/src/*/slatedb-*/`, not the GitHub repo. To develop against a local checkout, use the commented `[patch.crates-io]` in `Cargo.toml`.
