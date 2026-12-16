# Try Outcrop locally

`outcrop traffic` is the only command that writes to databases. It uses
a local directory so you can try Outcrop without cloud credentials.

## Watch live traffic

In one terminal, start the demo writer in a directory where you want to
store the demo data:

```sh
outcrop traffic
```

By default, the writer seeds `demo-db-1`, `demo-db-2`, and `demo-db-3`
under `./demo-data` (skipping seeding for databases that already exist),
then runs inserts, updates, deletes, compaction, GC, and periodic
checkpoints at varied rates until you press Ctrl-C. Each database stably
chooses by name whether to use key segmentation so the fleet shows both
unsegmented and segmented trees.

In a second terminal from the same directory, start the dashboard:

```sh
CLOUD_PROVIDER=local LOCAL_PATH="$PWD/demo-data" outcrop
```

Open `http://127.0.0.1:8333` and select `demo-db-1`. Watch new files
appear on **WAL**, then open **LSM Tree** and step through the manifest
timeline to see flushes and compactions reshape the tree. You can also
[query the demo over HTTP](api.md#query-a-database).

## Customize the demo

| `outcrop traffic` option | Effect |
| --- | --- |
| `--dir PATH` | Store data under `PATH` (default `./demo-data`). Point `LOCAL_PATH` there too. |
| `--path NAME` | Base database name (default `demo-db`; numbered `{path}-1..N` when `--dbs > 1`). |
| `--dbs N` | Number of databases to run (default `3`, or `1` with `--target-size`). `--dbs 1` omits the numeric suffix. |
| `--rate N` | Busiest database's target rate in ops/s (default `150`; swings 20–100% on a 4-minute cycle, other DBs run at lower fractions). |
| `--checkpoint-secs N` | Create a short-lived checkpoint every `N` seconds (default `120`, `0` disables). |
| `--segments N` | Set the segment count, or `0` to disable segmentation. Default is a stable per-name mix (unsegmented or 2–6 segments). |
| `--seed-only` | Exit after seeding so you can run the dashboard in the same terminal. |
| `--no-wal` | Seed without a WAL, halving bytes written (live traffic still enables the WAL). |

Use a fresh directory to change segmentation. **`--clean` deletes the
entire `--dir` directory** before seeding, including any unrelated files
(refuses `/` and `$HOME`). Run `outcrop traffic --help` for all options.

## Explore incremental compaction

Long sorted-run merges can publish output while the worker is still
running. To generate progress history, bulk-seed a larger database with
small SSTs and experimental incremental compaction enabled.

Stop any earlier demo and dashboard first. **Use a dedicated demo
database with no concurrent readers during bulk seeding.** With
`--target-size`, compactor checkpoints expire immediately.

`--target-size` sets the target live SST bytes (bulk defaults: `--dbs 1`,
`--value-bytes 4KiB..64KiB`, `--sst-bytes 32MiB`, `--max-garbage 32GiB`).
When non-live bytes exceed `--max-garbage`, writes pause for garbage
collection; another GC pass runs at shutdown. Allow extra disk space
beyond `target-size + max-garbage` for the WAL and in-flight
compactions.

```sh
outcrop traffic --dir ./demo-data/bulk --dbs 1 --segments 0 --target-size 4GiB \
  --max-garbage 1GiB --sst-bytes 4MiB --incremental-compaction --seed-only
```

To resume an interrupted seed, repeat the command with the exact same
flags (key-space width is derived from the flags). Once it finishes,
start the dashboard:

```sh
CLOUD_PROVIDER=local LOCAL_PATH="$PWD/demo-data/bulk" outcrop
```

Open `http://127.0.0.1:8333`, go to **Compactions**, and select a job.
Move across the chart or use the arrow keys to scrub through each worker
snapshot:

- Each sparkline plots cumulative estimated output bytes scaled to that
  run's largest observed output. In the **Compaction timeline**,
  sparklines follow elapsed time inside each running bar; in the **Jobs**
  table and job drawer, they step by `.compactions` snapshot version.
- Workers can report output files before SlateDB publishes them to the
  manifest. When [publication data](api.md#inspect-compactions) is
  available, teal marks files already referenced by the live manifest.
  Short merges may finish before the first progress update.

To watch live merges, omit `--seed-only` and wait for live traffic to
start before opening the dashboard. Live traffic honors
`--incremental-compaction` and keeps SlateDB's default 15-minute
compactor checkpoint lifetime.

## Run from source

Follow the [development instructions](../README.md#development) to build
the frontend. From the repository root, use `cargo run -- traffic` for
the writer and `CLOUD_PROVIDER=local LOCAL_PATH="$PWD/demo-data" cargo run`
for the dashboard. The default `demo` Cargo feature includes `traffic`;
build with `cargo build --release --no-default-features` to omit it.
