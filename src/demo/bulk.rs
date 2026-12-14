//! Resumable, size-targeted seeding with bounded garbage.

use std::time::{Duration, Instant};

use slatedb::admin::Admin;
use slatedb::config::{GarbageCollectorDirectoryOptions, GarbageCollectorOptions};
use slatedb::WriteBatch;
use tokio_util::sync::CancellationToken;

use super::{flush_memtable, DemoDb, Lcg};

/// Bytes written between live-size re-measurements and progress lines.
const BULK_TRANCHE_BYTES: u64 = 256 << 20;
/// WriteBatch granularity: large enough to amortize the write channel,
/// small enough to stay responsive to Ctrl-C and backpressure.
const BULK_BATCH_BYTES: usize = 4 << 20;
const BULK_BATCH_MAX_ENTRIES: usize = 4096;

/// Ignore garbage and count a physical SST only once across projected views.
async fn live_bytes(admin: &Admin) -> anyhow::Result<u64> {
    let Some(manifest) = admin.read_manifest(None).await? else {
        return Ok(0);
    };
    Ok(crate::convert::manifest_totals(&manifest).est_total_bytes)
}

/// Whether any compaction is currently in flight, per the compactions
/// file. One small GET.
async fn compactor_busy(admin: &Admin) -> bool {
    match admin.read_compactions(None).await {
        Ok(Some(vc)) => vc.recent_compactions().any(|c| c.active()),
        _ => false,
    }
}

fn fmt_bytes(b: u64) -> String {
    for (name, size) in [
        ("TiB", 1u64 << 40),
        ("GiB", 1 << 30),
        ("MiB", 1 << 20),
        ("KiB", 1 << 10),
    ] {
        if b >= size {
            return format!("{:.1}{name}", b as f64 / size as f64);
        }
    }
    format!("{b}B")
}

/// Bulk value: tagged with the key for provenance in the SST drawer, then
/// LCG-filled so sizes stay honest even if compression is ever enabled.
fn bulk_value(rng: &mut Lcg, key: &str, len: usize) -> Vec<u8> {
    let mut v = Vec::with_capacity(len + 8);
    v.extend_from_slice(format!("t:{key}:").as_bytes());
    while v.len() < len {
        v.extend_from_slice(&rng.next().to_le_bytes());
    }
    v.truncate(len);
    v
}

impl DemoDb<'_> {
    fn next_batch(&self, rng: &mut Lcg) -> (WriteBatch, u64) {
        let mut batch = WriteBatch::new();
        let mut bytes = 0;
        for _ in 0..BULK_BATCH_MAX_ENTRIES {
            let key = self.shape.key(rng.next() % self.shape.key_space);
            let len = self.shape.values.sample(rng);
            let value = bulk_value(rng, &key, len);
            bytes += key.len() + value.len();
            batch.put(key, value);
            if bytes >= BULK_BATCH_BYTES {
                break;
            }
        }
        (batch, bytes as u64)
    }

    // Everything under the DB prefix beyond live SSTs, including the WAL,
    // counts against the local disk budget.
    async fn usage(&self) -> anyhow::Result<(u64, u64)> {
        use futures::TryStreamExt;
        let live = live_bytes(&self.admin).await?;
        let prefix = slatedb::object_store::path::Path::from(self.path);
        let mut stream = self.store.list(Some(&prefix));
        let mut stored = 0u64;
        while let Some(meta) = stream.try_next().await? {
            stored += meta.size;
        }
        Ok((live, stored.saturating_sub(live)))
    }

    /// Unthrottled batched writes until the manifest's live bytes reach
    /// `target`. The embedded compactor runs throughout, with explicit GC
    /// passes at the garbage budget and after the final flush.
    pub(super) async fn seed_bulk(
        &self,
        target: u64,
        token: &CancellationToken,
    ) -> anyhow::Result<()> {
        let db_path = self.path;
        let shape = &self.shape;
        let args = self.args;
        let admin = &self.admin;
        let mut live = live_bytes(admin).await?;
        if live >= target {
            println!(
                "[{db_path}] bulk target already met ({} live ≥ {})",
                fmt_bytes(live),
                fmt_bytes(target)
            );
            // A resumed seed may still have garbage from an interrupted run.
            println!("[{db_path}] collecting leftover seed garbage (one GC pass) ...");
            self.collect_seed_garbage().await?;
            return Ok(());
        }
        println!(
            "[{db_path}] bulk-seeding to {} (values {}..{}, SSTs ~{}, {} keys, wal {}) — \
             compaction and the WAL need transient extra disk until GC catches up",
            fmt_bytes(target),
            fmt_bytes(shape.values.min),
            fmt_bytes(shape.values.max),
            fmt_bytes(shape.sst_bytes),
            shape.key_space,
            if args.no_wal { "off" } else { "on" },
        );

        let db = self.open(self.seed_settings()).await?;
        let mut rng = Lcg(42);
        let started = Instant::now();
        let mut written = 0u64;
        'seeding: while live < target {
            let tranche_cap = BULK_TRANCHE_BYTES.min(target - live);
            let mut tranche = 0u64;
            while tranche < tranche_cap {
                if token.is_cancelled() {
                    break 'seeding;
                }
                let (batch, bytes) = self.next_batch(&mut rng);
                db.write(batch).await?;
                tranche += bytes;
            }
            written += tranche;
            flush_memtable(&db).await?;
            let mut garbage;
            (live, garbage) = self.usage().await?;
            let mb_s = written as f64 / 1e6 / started.elapsed().as_secs_f64().max(0.001);
            println!(
                "[{db_path}] bulk: {} / {} live · {} written · {} garbage · {mb_s:.0} MB/s",
                fmt_bytes(live),
                fmt_bytes(target),
                fmt_bytes(written),
                fmt_bytes(garbage),
            );

            // Aim for half the budget so small fluctuations don't stall writes.
            if garbage > args.max_garbage {
                let threshold = args.max_garbage / 2;
                println!(
                    "[{db_path}] pausing writes: {} garbage > {} budget — collecting to {}",
                    fmt_bytes(garbage),
                    fmt_bytes(args.max_garbage),
                    fmt_bytes(threshold),
                );
                let mut previous = u64::MAX;
                while garbage > threshold {
                    if token.is_cancelled() {
                        break 'seeding;
                    }
                    self.collect_seed_garbage().await?;
                    (live, garbage) = self.usage().await?;
                    // Only a new compaction can advance an idle GC watermark.
                    // Resume writing and reclaim the tail on the next pass.
                    if garbage <= threshold || (garbage >= previous && !compactor_busy(admin).await)
                    {
                        break;
                    }
                    previous = garbage;
                    println!("[{db_path}] draining: {} garbage", fmt_bytes(garbage));
                    tokio::time::sleep(Duration::from_secs(2)).await;
                }
                println!(
                    "[{db_path}] resuming writes ({} garbage)",
                    fmt_bytes(garbage)
                );
            }
        }
        println!("[{db_path}] closing (final flush, compactor wind-down) ...");
        db.close().await?;
        if token.is_cancelled() {
            println!(
                "[{db_path}] bulk seed interrupted at {} / {} — re-run to resume",
                fmt_bytes(live),
                fmt_bytes(target)
            );
            return Ok(());
        }
        // Collect the last wave of replaced files before pinning the result.
        println!("[{db_path}] collecting seed garbage (one GC pass) ...");
        self.collect_seed_garbage().await?;
        self.checkpoint("bulk-final", Some(Duration::from_secs(24 * 3600)))
            .await?;
        let final_live = live_bytes(admin).await?;
        println!(
            "[{db_path}] bulk seed complete: {} live",
            fmt_bytes(final_live)
        );
        Ok(())
    }

    /// One aggressive GC pass. The compaction watermark and newest-L0
    /// barriers protect in-flight data. Honor existing checkpoints and keep
    /// the default minimum age for manifest and compaction history.
    pub(super) async fn collect_seed_garbage(&self) -> anyhow::Result<()> {
        let dir_opts = |min_age| {
            Some(GarbageCollectorDirectoryOptions {
                interval: None,
                min_age,
                dry_run: false,
            })
        };
        self.admin
            .run_gc_once(GarbageCollectorOptions {
                manifest_options: dir_opts(Duration::from_secs(300)),
                wal_options: dir_opts(Duration::ZERO),
                wal_fence_options: None,
                compacted_options: dir_opts(Duration::ZERO),
                compactions_options: dir_opts(Duration::from_secs(300)),
                detach_options: None,
                metric_level: None,
                boundary_files_enabled: false,
                object_store_max_retries: None,
            })
            .await?;
        Ok(())
    }
}
