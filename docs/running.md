# Running Outcrop

`outcrop` and `outcrop serve` both start the dashboard and the
[REST API](api.md) at [http://127.0.0.1:8333](http://127.0.0.1:8333).
Use `--listen HOST:PORT` to change the address.

**Outcrop has no built-in authentication.** Anyone who can reach it can
see key ranges, checkpoint names, and store paths. Keep it on localhost
or put it behind a reverse proxy that authenticates users.

## Connect one store

Use `CLOUD_PROVIDER` and the same
[provider variables](https://docs.rs/slatedb/0.18.1/slatedb/admin/) as
`slatedb-cli`. Outcrop names this store `default`.

For local data, set `LOCAL_PATH` to the absolute path of an existing
database directory or a parent directory containing several databases.
The [demo](demo.md) can create a local store for you.

```sh
CLOUD_PROVIDER=local LOCAL_PATH=/data/store outcrop
```

For S3, use credentials with list and read access. By default, discovery
starts at the bucket root. Repeat `--root` to scan just the prefixes you
care about.

```sh
CLOUD_PROVIDER=aws AWS_BUCKET=my-bucket AWS_REGION=us-east-1 \
  outcrop serve --root dbs/ --root teams/
```

## Connect multiple stores

Save one `[[stores]]` entry per store in `stores.toml`. Give each a unique
name using ASCII letters, digits, hyphens, or underscores. Supported providers
are `local`, `memory`, `aws`, `azure`, and `gcp`.

```toml
[[stores]]
name = "local"
provider = "local"
local_path = "/data/store"

[[stores]]
name = "prod"
provider = "aws"
aws_bucket = "prod-bucket"
aws_region = "us-east-1"
aws_access_key_id = "${PROD_AWS_KEY_ID}"
aws_secret_access_key = "${PROD_AWS_SECRET}"
roots = ["dbs/"]
```

Use lowercase environment variable names for provider settings. Omitted
settings fall back to the process environment. A `${VAR}` reference lets
each store use different credentials. Set every referenced variable before
starting Outcrop or startup will fail.

```sh
outcrop serve --config stores.toml
```

With `--config`, set `roots` per store and omit `--root`. A store without
`roots` scans from its root.

## Control discovery

Outcrop looks for `manifest/<number>.manifest` under each prefix. Once
it finds a database, it stops descending into that directory. To find a
database nested inside another, add its prefix as a separate scan root.

| Serve option | Default | What it controls |
| --- | --- | --- |
| `--scan-depth` | 4 | Directory levels below each scan root |
| `--scan-ttl-secs` | 60 | Seconds before a request triggers a background rescan |
| `--cache-ttl-secs` | 5 | Seconds viewers share cached reads of the latest manifest, listings, and compactor state |

Outcrop scans up to eight roots at once, with a limit of 2,000 prefixes
and two minutes per root. If a database is missing from a large bucket,
try a more specific root. For a shallow clone, include its parents in
discovery on the same store so Outcrop can inspect and search inherited SSTs.

Known databases stay available during a rescan. If a root fails, Outcrop
keeps its last known databases and reports the failure in
[Prometheus metrics](api.md#health-and-metrics).

## Open a database

The dashboard opens a single database directly. If it finds several,
select one from the fleet or open `/db/{store}/{path}`. Fleet links add
`?overview` when the path is empty or ends in a dashboard route.

| Dashboard URL | Opens |
| --- | --- |
| `/db/default` | All databases in the default store |
| `/db/default?overview` | The database at the store root |
| `/db/default/teams/a/demo` | The database at `teams/a/demo` |
| `/db/default/teams/wal?overview` | The database at `teams/wal` |
| `/db/default/teams/wal` | The WAL page for the database at `teams` |

## Run the UI and API separately

Start the API with access to the store. It also serves `/metrics`.
In `--api-only` mode, CORS allows all origins by default. Repeat
`--cors-allow-origin` to allow specific UI origins.

```sh
CLOUD_PROVIDER=local LOCAL_PATH=/data/store outcrop serve --api-only \
  --cors-allow-origin http://127.0.0.1:8334
```

In another terminal, start the UI on port 8334. It needs no store
credentials. The browser calls `--api-url` directly, so use an address the
browser can reach.

```sh
outcrop serve --ui-only --listen 127.0.0.1:8334 --api-url http://127.0.0.1:8333
```
