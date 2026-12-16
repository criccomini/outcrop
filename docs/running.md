# Running Outcrop

`outcrop` and `outcrop serve` both start the dashboard and the
[REST API](api.md) at `http://127.0.0.1:8333`. Use `--listen HOST:PORT`
to change the listen address.

**Outcrop has no built-in authentication.** Although read-only, anyone
who can reach it can see key ranges, checkpoint names, and store paths.
Keep it on localhost or put it behind a reverse proxy that handles
authentication.

## Connect one store

Configure a single store with `CLOUD_PROVIDER` and the same
[provider environment variables](https://docs.rs/slatedb/latest/slatedb/admin/)
as `slatedb-cli` (an optional `.env` file in the working directory is
also read). Supported providers are `aws`, `gcp`, `azure`, `local`, and
`memory`. Outcrop names this store `default`.

By default, discovery starts at the store root. Repeat `--root` to scan
only specific prefixes.

```sh
# Amazon S3 (or S3-compatible store with AWS_ENDPOINT)
CLOUD_PROVIDER=aws AWS_BUCKET=my-bucket AWS_REGION=us-east-1 \
  outcrop serve --root dbs/ --root teams/

# Google Cloud Storage (uses GOOGLE_SERVICE_ACCOUNT or ADC)
CLOUD_PROVIDER=gcp GOOGLE_BUCKET=my-bucket outcrop

# Azure Blob Storage
CLOUD_PROVIDER=azure AZURE_STORAGE_ACCOUNT_NAME=myaccount \
  AZURE_CONTAINER_NAME=my-container outcrop

# Local filesystem (existing database dir or a parent dir of databases)
CLOUD_PROVIDER=local LOCAL_PATH=/data/store outcrop
```

Cloud credentials only need list and read permissions. For `local`,
`LOCAL_PATH` must point to an existing directory (an absolute path
avoids depending on the working directory). The [demo](demo.md) can
create a local store for you.

## Connect multiple stores

Use a TOML file with one `[[stores]]` entry per store. Give each store a
unique `name` using ASCII letters, digits, hyphens, or underscores
(`[A-Za-z0-9_-]+`; `:` separates store and path in DB IDs). Supported
`provider` values are `aws`, `gcp`, `azure`, `local`, and `memory`.

```toml
[[stores]]
name = "prod"
provider = "aws"
aws_bucket = "prod-bucket"
aws_region = "us-east-1"
aws_access_key_id = "${PROD_AWS_KEY_ID}"
aws_secret_access_key = "${PROD_AWS_SECRET}"
roots = ["dbs/"]

[[stores]]
name = "local"
provider = "local"
local_path = "/data/store"
```

Provider settings use the documented env-var names lowercased. Values
may interpolate ambient environment variables with `${VAR}` so multiple
stores of the same provider can use different credentials without
putting secrets in the file; startup fails if a referenced variable is
unset. Omitted keys fall back to the process environment (`--config`
does not load `.env`, keeping stores isolated).

```sh
outcrop serve --config stores.toml
```

With `--config`, configure `roots` per store and omit `--root`. A store
without `roots` scans from its root.

## Discovery and caching

Outcrop discovers a SlateDB database wherever a prefix has a `manifest/`
directory containing numbered `<id>.manifest` objects. Once it detects a
database, it stops descending into that prefix. To discover a database
nested inside another, add its prefix as a separate scan root.

| Flag | Default | What it controls |
| --- | --- | --- |
| `--scan-depth` | `4` | Directory levels below each scan root |
| `--scan-ttl-secs` | `60` | Seconds discovery results are cached before a request triggers a background rescan |
| `--cache-ttl-secs` | `5` | Seconds viewers share cached per-DB reads (latest manifest, listings, compactor state) |

Discovery runs on startup and scans up to 8 roots concurrently, capped
at 2,000 prefixes and 2 minutes per root. If a database is missing from
a large bucket, use a more specific scan root.

Known databases stay available while a rescan runs; requests for an
unknown ID wait for a due scan before returning 404. If a root fails,
Outcrop keeps that root's last known databases and sets
`outcrop_scan_up` to `0` in [Prometheus metrics](api.md#health-and-metrics).

For a shallow clone, include its parent databases in discovery on the
same store so Outcrop can inspect and search inherited SSTs.

## Open a database

When only one database is discovered across all stores, `/` redirects
straight to it. Otherwise, pick one from the fleet page or navigate to
`/db/{store}/{path}`. Store listings at `/db/{store}` always show the
list for that store.

Fleet links append `?overview` when a database sits at the store root or
its path ends in a dashboard route name:

| Dashboard URL | Opens |
| --- | --- |
| `/db/default` | All databases in the `default` store |
| `/db/default?overview` | The database at the store root |
| `/db/default/teams/a/demo` | The database at `teams/a/demo` |
| `/db/default/teams/wal?overview` | The database at `teams/wal` |
| `/db/default/teams/wal` | The WAL page for the database at `teams` |

## Run the UI and API separately

Start an API-only server where object-store credentials live. It serves
`/api/*` and `/metrics` (non-API paths return JSON 404). In `--api-only`
mode, CORS defaults to `*` so a separate UI instance works immediately;
repeat `--cors-allow-origin` to restrict origins (also accepted in
default mode).

```sh
outcrop serve --config stores.toml --api-only \
  --cors-allow-origin https://outcrop.example.com
```

Start a UI-only server wherever you want to host the SPA. It needs no
object-store config or credentials and injects `--api-url` into
`index.html`; the browser calls that API URL directly, so it must be
reachable from the browser.

```sh
outcrop serve --ui-only --listen 127.0.0.1:8334 \
  --api-url https://outcrop-api.example.com
```
