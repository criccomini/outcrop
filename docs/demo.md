# Try Outcrop locally

`outcrop traffic` is the only command that writes to databases. It uses
a local directory, so you can try Outcrop without cloud credentials.

## Watch live traffic

In one terminal, start the demo writer in a directory where you want to
keep the data.

```sh
outcrop traffic
```

By default, the writer creates `demo-db-1`, `demo-db-2`, and `demo-db-3`
under `./demo-data`. It skips seeding existing databases, then runs
inserts, updates, and deletes at different rates until you press Ctrl-C.

In a second terminal, start the dashboard from the same directory. Use
an absolute path for `LOCAL_PATH`.

```sh
CLOUD_PROVIDER=local LOCAL_PATH="$PWD/demo-data" outcrop
```

Open [the dashboard](http://127.0.0.1:8333) and select `demo-db-1`.
Watch new files appear on **WAL**, then open **LSM Tree** and step
through the manifest timeline to see how flushes and compactions change
the tree. You can also [query the demo over HTTP](api.md#query-a-database).

## Customize the demo

| `outcrop traffic` option | Effect |
| --- | --- |
| `--dir PATH` | Store data under `PATH` (default `./demo-data`). Point `LOCAL_PATH` there too. |
| `--dbs N` | Run N databases. With `--dbs 1` the name is `demo-db` without a numeric suffix. |
| `--rate N` | Set the busiest database's target operations per second (default 150). |
| `--checkpoint-secs N` | Create a short-lived checkpoint every N seconds (default 120, 0 disables). |
| `--segments N` | Set the segment count, or use 0 to disable segmentation. The default depends on the database name. |
| `--seed-only` | Exit after seeding. You can then run the dashboard in the same terminal. |

Use a fresh directory to change segmentation. **`--clean` deletes the
entire `--dir` directory** before seeding, including any unrelated files.
Run `outcrop traffic --help` for all options.

## Explore incremental compaction

Long sorted-run merges can publish output while the worker is still
running. To see the progress history, seed a larger database with small
SSTs and experimental incremental compaction enabled.

Stop the earlier demo and dashboard first. **Use a dedicated demo
database with no concurrent readers during bulk seeding.**
With `--target-size`, compactor checkpoints expire immediately.

`--target-size` sets the goal for live SST bytes. When other data exceeds
`--max-garbage`, the writer pauses for garbage collection. It collects
again at the end. Allow extra space beyond the sum of these two values
for the WAL and in-flight compactions.

```sh
outcrop traffic --dir ./demo-data/bulk --dbs 1 --segments 0 --target-size 4GiB \
  --max-garbage 1GiB --sst-bytes 4MiB --incremental-compaction --seed-only
```

To resume an interrupted seed, repeat the command with the same flags.
Once it finishes, start the dashboard.

```sh
CLOUD_PROVIDER=local LOCAL_PATH="$PWD/demo-data/bulk" outcrop
```

Open **Compactions** and select a job. Move across the chart or use the
arrow keys to inspect each worker snapshot.

- Each sparkline shows cumulative estimated output bytes, scaled to the
  largest output observed for that run. The timeline uses elapsed time.
  The Jobs table and job drawer use compaction snapshot versions.
- The worker can report files before SlateDB publishes them. When
  [publication data](api.md#inspect-compactions) is available, teal
  marks files the live manifest references. Short merges may finish
  before the first progress update.

To watch live merges, omit `--seed-only` and wait for live traffic to
start before opening the dashboard. Live traffic honors
`--incremental-compaction` and keeps SlateDB's default 15-minute
compactor checkpoint lifetime.

## Run from source

Follow the [development instructions](../README.md#development) to build
the frontend. From the repository root, use `cargo run -- traffic` for
the writer and `CLOUD_PROVIDER=local LOCAL_PATH="$PWD/demo-data" cargo run`
for the dashboard. The default `demo` Cargo feature includes the writer.
To omit it, build with `cargo build --release --no-default-features`.
