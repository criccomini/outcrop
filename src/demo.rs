//! Local-only traffic generator, the dashboard's sole write path.
//! A small demo compacts between deterministic write phases. With `--target-size`,
//! bulk seeding resumes from the manifest's live bytes. Both can then run live traffic.

mod bulk;

use std::sync::Arc;
use std::time::{Duration, Instant};

use slatedb::admin::{Admin, AdminBuilder};
use slatedb::config::{
    CheckpointOptions, CompactionWorkerOptions, CompactorOptions, FlushOptions, FlushType,
    GarbageCollectorOptions, Settings,
};
use slatedb::object_store::local::LocalFileSystem;
use slatedb::object_store::ObjectStore;
use slatedb::prefix_extractor::{PrefixExtractor, PrefixTarget};
use slatedb::Db;
use tokio_util::sync::CancellationToken;

#[derive(clap::Args, Debug)]
pub struct TrafficArgs {
    /// Directory backing the local object store
    #[arg(long, default_value = "./demo-data")]
    dir: String,

    /// Base DB root path; DBs are named {path}-1..N (just {path} when
    /// --dbs 1)
    #[arg(long, default_value = "demo-db")]
    path: String,

    /// How many DBs to seed and churn concurrently [default: 3, or 1 when
    /// --target-size is set]
    #[arg(long)]
    dbs: Option<usize>,

    /// Delete the entire --dir first, so the demo starts from scratch
    #[arg(long)]
    clean: bool,

    /// Partition keys by prefix ("t{seg}/user:{id}"). Defaults to a stable
    /// mix by DB name. Use 0 to disable. Changes require fresh DBs
    #[arg(long)]
    segments: Option<usize>,

    /// Value size, fixed ("512") or a range ("4KiB..64KiB"). Default:
    /// 64..575 for the demo shape and the traffic phase, 4KiB..64KiB for
    /// bulk seeding
    #[arg(long, value_parser = parse_byte_range)]
    value_bytes: Option<ByteRange>,

    /// Target SST size: the L0 SST size while seeding and the compactor's
    /// max output SST size. target-size / sst-bytes ≈ final SST count.
    /// Default: 2MiB for the demo shape, 32MiB for bulk seeding
    #[arg(long, value_parser = parse_size)]
    sst_bytes: Option<u64>,

    /// Enable experimental incremental commits during sorted-run merges
    #[arg(long)]
    incremental_compaction: bool,

    /// Exit after seeding instead of simulating live traffic
    #[arg(long, help_heading = "Seeding")]
    seed_only: bool,

    /// Seed without a WAL, halving bytes written (seeding only — the
    /// traffic phase keeps its WAL so the dashboard's WAL page has data)
    #[arg(long, help_heading = "Seeding")]
    no_wal: bool,

    /// Seed waves when creating a fresh demo DB; each wave ends with a
    /// flush (≈ one L0 SST)
    #[arg(long, default_value_t = 12, help_heading = "Seeding")]
    waves: usize,

    /// Keys written per seed wave
    #[arg(long, default_value_t = 3000, help_heading = "Seeding")]
    keys_per_wave: usize,

    /// Seconds to run the compactor between the seed write phases (0 to skip)
    #[arg(long, default_value_t = 10, help_heading = "Seeding")]
    compact_secs: u64,

    /// Seed each DB to a live size such as 50GiB (binary units, KB == KiB).
    /// Resumes with the same flags. Use only on demo DBs without concurrent
    /// readers because bulk compactor checkpoints expire immediately
    #[arg(long, value_parser = parse_size, help_heading = "Bulk seeding")]
    target_size: Option<u64>,

    /// Pause bulk writes and collect garbage above this budget. Allow
    /// extra space for in-flight compactions and the WAL
    #[arg(long, value_parser = parse_size, default_value = "32GiB", help_heading = "Bulk seeding")]
    max_garbage: u64,

    /// Average operations per second for the busiest DB; the others run at
    /// a fraction of this, and every rate swings 20–100% on a slow cycle
    #[arg(long, default_value_t = 150, help_heading = "Live traffic")]
    rate: u64,

    /// Seconds between short-lived checkpoints (0 disables)
    #[arg(long, default_value_t = 120, help_heading = "Live traffic")]
    checkpoint_secs: u64,
}

/// Size like "1024", "128KiB" or "50gb" in bytes. Units are binary
/// (KB == KiB); the "i" and "B" suffix parts are optional, any case.
fn parse_size(s: &str) -> Result<u64, String> {
    let t = s.trim();
    let digits = t.find(|c: char| !c.is_ascii_digit()).unwrap_or(t.len());
    let (num, unit) = t.split_at(digits);
    let n: u64 = num.parse().map_err(|_| format!("invalid size '{s}'"))?;
    let unit = unit.trim().to_ascii_lowercase();
    let mult: u64 = match unit.trim_end_matches('b').trim_end_matches('i') {
        "" => 1,
        "k" => 1 << 10,
        "m" => 1 << 20,
        "g" => 1 << 30,
        "t" => 1 << 40,
        _ => return Err(format!("invalid unit in size '{s}'")),
    };
    n.checked_mul(mult)
        .ok_or_else(|| format!("size '{s}' overflows u64"))
}

/// Inclusive byte-size range, parsed from "512" or "4KiB..64KiB".
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ByteRange {
    min: u64,
    max: u64,
}

impl ByteRange {
    fn sample(&self, rng: &mut Lcg) -> usize {
        (self.min + rng.next() % (self.max - self.min + 1)) as usize
    }
}

fn parse_byte_range(s: &str) -> Result<ByteRange, String> {
    let (lo, hi) = match s.split_once("..") {
        Some((lo, hi)) => (lo, hi),
        None => (s, s),
    };
    let (min, max) = (parse_size(lo)?, parse_size(hi)?);
    if min == 0 {
        return Err("value size must be at least 1 byte".to_string());
    }
    if max < min {
        return Err(format!("invalid range '{s}': max below min"));
    }
    Ok(ByteRange { min, max })
}

/// The original demo distribution (64 + r % 512).
const DEMO_VALUES: ByteRange = ByteRange { min: 64, max: 575 };
const BULK_VALUES: ByteRange = ByteRange {
    min: 4 << 10,
    max: 64 << 10,
};
const DEMO_SST_BYTES: u64 = 2 << 20;
const BULK_SST_BYTES: u64 = 32 << 20;

/// Per-DB write-shape parameters, derived once from the flags. Every run
/// against the same DB must use the same flags: the key space and widths
/// are not persisted, so changing them mid-DB writes a disjoint key set.
struct Shape {
    segments: usize,
    /// Distinct logical key ids the seeder draws from.
    key_space: u64,
    /// Zero-pad width of the numeric key part; floored at 8 so demo DBs
    /// keep their historical "user:00000042" format.
    key_width: usize,
    /// Power-of-two-minus-one domain for the churn loop's insert
    /// bijection; covers the seeded key space with room above it.
    scatter_mask: u64,
    /// Seed-phase value sizes (the traffic phase resolves its own).
    values: ByteRange,
    sst_bytes: u64,
}

fn shape_for(args: &TrafficArgs, db_path: &str) -> Shape {
    let bulk = args.target_size.is_some();
    let values = args
        .value_bytes
        .unwrap_or(if bulk { BULK_VALUES } else { DEMO_VALUES });
    let sst_bytes = args
        .sst_bytes
        .unwrap_or(if bulk { BULK_SST_BYTES } else { DEMO_SST_BYTES });
    let key_space = match args.target_size {
        // 2× headroom over the keys the target needs, so random draws keep
        // finding fresh keys and live size can actually reach the target.
        Some(target) => {
            let avg = values.min + (values.max - values.min) / 2;
            (target / avg).saturating_mul(2).max(1)
        }
        None => (args.waves.saturating_mul(args.keys_per_wave) as u64).max(1),
    };
    let key_width = (key_space.saturating_sub(1).max(1).ilog10() as usize + 1).max(8);
    let scatter_mask = key_space
        .saturating_mul(2)
        .checked_next_power_of_two()
        .unwrap_or(u64::MAX)
        .max(1 << 26)
        - 1;
    Shape {
        segments: db_segments(args, db_path),
        key_space,
        key_width,
        scatter_mask,
        values,
        sst_bytes,
    }
}

/// Segment count for one DB: the explicit flag, or a stable pseudo-random
/// per-name choice (~half unsegmented, the rest 2–6 segments). Stability
/// across restarts matters because a DB's extractor is fixed at creation
/// and every reopen must make the same choice.
fn db_segments(args: &TrafficArgs, db_path: &str) -> usize {
    if let Some(n) = args.segments {
        return n;
    }
    let h = db_path.bytes().fold(0xcbf29ce484222325u64, |h, b| {
        (h ^ b as u64).wrapping_mul(0x100000001b3)
    });
    if h % 2 == 0 {
        0
    } else {
        2 + ((h >> 8) % 5) as usize
    }
}

/// Segments keys at the first '/': "t03/user:00000042" → segment "t03/".
/// First-delimiter extraction is extension-safe, so Point and Prefix
/// targets answer identically; keys without a '/' have no segment.
struct FirstSlashExtractor;

impl PrefixExtractor for FirstSlashExtractor {
    fn name(&self) -> &str {
        "first-slash"
    }

    fn prefix_len(&self, target: &PrefixTarget) -> Option<usize> {
        let bytes = match target {
            PrefixTarget::Point(b) | PrefixTarget::Prefix(b) => b,
        };
        bytes.iter().position(|&c| c == b'/').map(|i| i + 1)
    }
}

// Deterministic pseudo-random stream so runs are reproducible.
struct Lcg(u64);

impl Lcg {
    fn next(&mut self) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        self.0 >> 16
    }
}

impl Shape {
    fn key(&self, k: u64) -> String {
        let width = self.key_width;
        if self.segments == 0 {
            format!("user:{k:0width$}")
        } else {
            format!("t{:02}/user:{k:0width$}", k % self.segments as u64)
        }
    }
}

fn repeated_value(tag: &str, len: usize) -> Vec<u8> {
    tag.bytes().cycle().take(len).collect()
}

// Flush all the way to L0. A WAL flush alone won't advance the manifest.
async fn flush_memtable(db: &Db) -> anyhow::Result<()> {
    db.flush_with_options(FlushOptions {
        flush_type: FlushType::MemTable,
    })
    .await?;
    Ok(())
}

struct DemoDb<'a> {
    args: &'a TrafficArgs,
    path: &'a str,
    store: Arc<dyn ObjectStore>,
    admin: Admin,
    shape: Shape,
}

impl<'a> DemoDb<'a> {
    fn new(args: &'a TrafficArgs, path: &'a str, store: Arc<dyn ObjectStore>) -> Self {
        Self {
            args,
            path,
            admin: AdminBuilder::new(path.to_owned(), store.clone()).build(),
            store,
            shape: shape_for(args, path),
        }
    }

    async fn open(&self, settings: Settings) -> anyhow::Result<Db> {
        let mut builder =
            Db::builder(self.path.to_owned(), self.store.clone()).with_settings(settings);
        if self.shape.segments > 0 {
            builder = builder.with_segment_extractor(Arc::new(FirstSlashExtractor));
        }
        Ok(builder.build().await?)
    }

    async fn checkpoint(&self, name: &str, lifetime: Option<Duration>) -> anyhow::Result<()> {
        let result = self
            .admin
            .create_detached_checkpoint(&CheckpointOptions {
                lifetime,
                source: None,
                name: Some(name.to_owned()),
            })
            .await?;
        println!(
            "[{}] created checkpoint '{name}' ({})",
            self.path, result.id
        );
        Ok(())
    }

    fn seed_compactor(&self) -> CompactorOptions {
        let poll_interval = Duration::from_millis(500);
        let mut worker = CompactionWorkerOptions {
            max_sst_size: self.shape.sst_bytes as usize,
            min_filter_keys: 0,
            compactions_poll_interval: poll_interval,
            ..CompactionWorkerOptions::default()
        };
        let mut options = CompactorOptions {
            poll_interval,
            enable_experimental_incremental_compaction: self.args.incremental_compaction,
            ..CompactorOptions::default()
        };
        // Only bulk seeding assumes exclusive access and reclaims replaced files immediately.
        if self.args.target_size.is_some() {
            options.checkpoint_lifetime = Duration::ZERO;
            if self.args.incremental_compaction {
                worker.heartbeat_interval = poll_interval;
            }
        }
        options.worker = Some(worker);
        options
    }

    fn seed_settings(&self) -> Settings {
        // Small demos flush explicitly at wave boundaries and compact between phases.
        // Bulk writes use background compaction and a lower cap for backpressure.
        let bulk = self.args.target_size.is_some();
        let l0_limit = if bulk { 64 } else { 256 };
        Settings {
            l0_sst_size_bytes: self.shape.sst_bytes as usize,
            wal_enabled: !self.args.no_wal,
            flush_interval: bulk.then_some(Duration::from_secs(1)),
            min_filter_keys: 0,
            compactor_options: bulk.then(|| self.seed_compactor()),
            garbage_collector_options: None,
            l0_max_ssts: l0_limit,
            l0_max_ssts_per_key: l0_limit,
            ..Settings::default()
        }
    }

    async fn seed_waves(&self) -> anyhow::Result<()> {
        let args = self.args;
        let path = self.path;
        let shape = &self.shape;
        let mut rng = Lcg(42);
        let (mut written, mut deleted) = (0u64, 0u64);
        let midway = args.waves - args.waves.div_ceil(3);
        println!(
            "[{path}] seeding {} waves x {} keys into {}/{path} ...",
            args.waves, args.keys_per_wave, args.dir
        );

        // Close before compacting to avoid fencing a running writer. Reopen to
        // leave the final waves of fresh L0s on top of the sorted runs.
        for (phase, waves) in [0..midway, midway..args.waves].into_iter().enumerate() {
            let db = self.open(self.seed_settings()).await?;
            for wave in waves {
                for _ in 0..args.keys_per_wave {
                    let k = rng.next() % shape.key_space;
                    let key = shape.key(k);
                    if rng.next().is_multiple_of(10) && written > 0 {
                        db.delete(&key).await?;
                        deleted += 1;
                    } else {
                        let len = shape.values.sample(&mut rng);
                        let value = repeated_value(&format!("v{wave}:{key}:"), len);
                        db.put(&key, &value).await?;
                        written += 1;
                    }
                }
                flush_memtable(&db).await?;
                println!("[{path}] wave {}/{} flushed", wave + 1, args.waves);
            }
            db.close().await?;
            if phase == 0 {
                self.checkpoint("demo-midway", Some(Duration::from_secs(7 * 24 * 3600)))
                    .await?;
                if args.compact_secs > 0 {
                    self.compact().await;
                }
            }
        }
        println!("[{path}] seeded {written} puts, {deleted} deletes");
        self.checkpoint("demo-final", None).await
    }

    async fn compact(&self) {
        let path = self.path;
        let secs = self.args.compact_secs;
        println!("[{path}] running compactor for {secs}s ...");
        let token = CancellationToken::new();
        let (result, ()) = tokio::join!(
            self.admin
                .run_compactor_with_options(token.clone(), self.seed_compactor()),
            async {
                tokio::time::sleep(Duration::from_secs(secs)).await;
                token.cancel();
            }
        );
        match result {
            Ok(()) => println!("[{path}] compactor finished"),
            Err(e) => println!("[{path}] compactor exited with: {e}"),
        }
    }
}

fn traffic_gc_options() -> GarbageCollectorOptions {
    // LocalFileSystem does not support conditional boundary file updates.
    let mut gc = GarbageCollectorOptions {
        boundary_files_enabled: false,
        ..GarbageCollectorOptions::default()
    };
    // Keep the demo moving at one sweep per minute. Retain SlateDB's
    // minimum ages and dry-run policy for WAL fences.
    let interval = Some(Duration::from_secs(60));
    for dir in [
        &mut gc.manifest_options,
        &mut gc.wal_options,
        &mut gc.wal_fence_options,
        &mut gc.compacted_options,
        &mut gc.compactions_options,
    ]
    .into_iter()
    .flatten()
    {
        dir.interval = interval;
    }
    if let Some(detach) = &mut gc.detach_options {
        detach.interval = interval;
    }
    gc
}

fn traffic_settings(args: &TrafficArgs) -> Settings {
    Settings {
        // Small L0 SSTs so the tree visibly evolves within seconds, and
        // bloom filters on every SST. Let the embedded compactor and GC
        // run so the dashboard shows their progress.
        garbage_collector_options: Some(traffic_gc_options()),
        l0_sst_size_bytes: 128 * 1024,
        min_filter_keys: 0,
        // One WAL SST per second instead of ten per second; keeps the WAL
        // listing (and the dashboard's WAL page) a few hundred entries at
        // GC steady state.
        flush_interval: Some(Duration::from_secs(1)),
        // Honor --sst-bytes so churn doesn't re-merge a bulk-seeded DB's
        // many SSTs into default-sized (256MiB) ones.
        compactor_options: Some(CompactorOptions {
            enable_experimental_incremental_compaction: args.incremental_compaction,
            worker: Some(CompactionWorkerOptions {
                max_sst_size: args
                    .sst_bytes
                    .map(|b| b as usize)
                    .unwrap_or_else(|| CompactionWorkerOptions::default().max_sst_size),
                min_filter_keys: 0,
                ..CompactionWorkerOptions::default()
            }),
            ..CompactorOptions::default()
        }),
        ..Settings::default()
    }
}

/// Per-DB rate factors so the fleet looks heterogeneous in the dashboard.
const RATE_FACTORS: [f64; 3] = [1.0, 0.45, 0.2];

/// Traffic inserts scatter across the shape's power-of-two key domain via
/// a multiplicative bijection (odd constant, power-of-two modulus) instead
/// of appending ever-increasing ids — otherwise newer SSTs always cover
/// higher key ranges and the dashboard's key-range view degenerates into a
/// recency staircase. The bijection keeps inserts collision-free while
/// letting updates re-derive any existing key from its insertion index.
fn scatter(i: u64, mask: u64) -> u64 {
    i.wrapping_mul(0x9E37_79B1) & mask
}

/// Seed one DB when missing (or below its bulk target), then write
/// puts/deletes until cancelled.
async fn run_one(
    args: Arc<TrafficArgs>,
    db_path: String,
    idx: usize,
    store: Arc<dyn ObjectStore>,
    token: CancellationToken,
) -> anyhow::Result<()> {
    let demo = DemoDb::new(&args, &db_path, store);
    let shape = &demo.shape;
    let segments = shape.segments;
    println!(
        "[{db_path}] {}",
        if segments == 0 {
            "unsegmented".to_string()
        } else {
            format!("segmented into {segments} (t00/..t{:02}/)", segments - 1)
        }
    );

    match args.target_size {
        Some(target) => demo.seed_bulk(target, &token).await?,
        None if std::path::Path::new(&args.dir).join(&db_path).exists() => {
            println!("[{db_path}] found existing demo DB — skipping seed");
        }
        None => demo.seed_waves().await?,
    }
    if args.seed_only || token.is_cancelled() {
        return Ok(());
    }

    let rate = (args.rate as f64) * RATE_FACTORS[idx % RATE_FACTORS.len()];
    // Stagger the sine phase per DB so the fleet doesn't move in lockstep.
    let phase_offset = (idx as f64) * 60.0;

    let db = demo.open(traffic_settings(&args)).await?;
    // The seed drew from dense ids [0, seeded); traffic inserts scatter
    // from index `seeded` upward so they rarely collide with it.
    let seeded = shape.key_space;
    let churn_values = args.value_bytes.unwrap_or(DEMO_VALUES);
    let mut inserted: u64 = 0;
    let mut rng = Lcg(0xC0FFEE + idx as u64);

    println!("[{db_path}] simulating ~{rate:.0} ops/s (swings 20–100% on a 4m cycle)");

    let started = Instant::now();
    let mut tick = tokio::time::interval(Duration::from_millis(100));
    let mut puts = 0u64;
    let mut deletes = 0u64;
    let mut ops_since_report = 0u64;
    let mut last_report = Instant::now();
    let mut last_checkpoint = Instant::now();
    let mut checkpoint_n = 0u64;

    loop {
        tokio::select! {
            _ = token.cancelled() => break,
            _ = tick.tick() => {}
        }

        // Sine-modulated rate, full cycle every 4 minutes, floor at 20%.
        let phase =
            (started.elapsed().as_secs_f64() + phase_offset) / 240.0 * std::f64::consts::TAU;
        let mult = 0.2 + 0.8 * (0.5 * (1.0 + phase.sin()));
        let ops = (rate * mult / 10.0).round() as u64;

        // Any existing key, by index: dense seeded lows, scattered inserts
        // above.
        let existing = |r: u64, inserted: u64| {
            let j = r % (seeded + inserted);
            if j < seeded {
                j
            } else {
                scatter(j, shape.scatter_mask)
            }
        };
        for _ in 0..ops {
            let roll = rng.next() % 10;
            if roll == 0 && puts > 0 {
                // 10% deletes of a random existing key.
                let k = existing(rng.next(), inserted);
                db.delete(shape.key(k)).await?;
                deletes += 1;
            } else {
                // 20% inserts of fresh keys, 70% updates of existing ones.
                let k = if roll <= 2 {
                    inserted += 1;
                    scatter(seeded + inserted - 1, shape.scatter_mask)
                } else {
                    existing(rng.next(), inserted)
                };
                let key = shape.key(k);
                let len = churn_values.sample(&mut rng);
                let value = repeated_value(&format!("t:{key}:"), len);
                db.put(&key, &value).await?;
                puts += 1;
            }
        }
        ops_since_report += ops;

        if args.checkpoint_secs > 0
            && last_checkpoint.elapsed() >= Duration::from_secs(args.checkpoint_secs)
        {
            last_checkpoint = Instant::now();
            checkpoint_n += 1;
            let name = format!("traffic-{checkpoint_n}");
            // Best-effort: a manifest CAS race with the writer or compactor
            // shouldn't kill the simulation.
            if let Err(e) = demo.checkpoint(&name, Some(Duration::from_secs(300))).await {
                println!("[{db_path}] checkpoint '{name}' failed (continuing): {e}");
            }
        }

        if last_report.elapsed() >= Duration::from_secs(10) {
            let actual = ops_since_report as f64 / last_report.elapsed().as_secs_f64();
            println!(
                "[{db_path}] [t+{:>4}s] {actual:.0} ops/s (target {:.0}) · {puts} puts · {deletes} deletes · {} keys",
                started.elapsed().as_secs(),
                rate * mult,
                seeded + inserted,
            );
            last_report = Instant::now();
            ops_since_report = 0;
        }
    }

    println!("[{db_path}] shutting down (flushing) ...");
    db.close().await?;
    println!("[{db_path}] wrote {puts} puts, {deletes} deletes");
    Ok(())
}

/// Seed missing demo DBs, then churn all of them concurrently at varied
/// rates and phases. Returns once every DB has flushed after Ctrl-C (or,
/// with --seed-only, once seeding finishes).
pub async fn run_traffic(args: TrafficArgs) -> anyhow::Result<()> {
    let dbs = args
        .dbs
        .unwrap_or(if args.target_size.is_some() { 1 } else { 3 });
    anyhow::ensure!(dbs >= 1, "--dbs must be at least 1");
    if args.clean {
        let dir = std::path::Path::new(&args.dir);
        if dir.exists() {
            // Small sanity net for a destructive flag: never wipe / or $HOME.
            let canon = dir.canonicalize()?;
            anyhow::ensure!(
                canon != std::path::Path::new("/"),
                "--clean refuses to delete /"
            );
            if let Ok(home) = std::env::var("HOME") {
                anyhow::ensure!(
                    canon != std::path::Path::new(&home),
                    "--clean refuses to delete your home directory"
                );
            }
            std::fs::remove_dir_all(&canon)?;
            println!("removed {} (--clean)", args.dir);
        }
    }
    std::fs::create_dir_all(&args.dir)?;
    let store: Arc<dyn ObjectStore> = Arc::new(LocalFileSystem::new_with_prefix(&args.dir)?);

    let args = Arc::new(args);
    let token = CancellationToken::new();
    // Ctrl-C cancels the token; tasks also end on their own with
    // --seed-only, so join the tasks rather than blocking on the signal.
    let sigint = tokio::spawn({
        let token = token.clone();
        async move {
            if tokio::signal::ctrl_c().await.is_ok() {
                token.cancel();
            }
        }
    });
    let mut handles = Vec::new();
    for i in 0..dbs {
        let db_path = if dbs == 1 {
            args.path.clone()
        } else {
            format!("{}-{}", args.path, i + 1)
        };
        handles.push(tokio::spawn(run_one(
            args.clone(),
            db_path,
            i,
            store.clone(),
            token.clone(),
        )));
    }

    for handle in handles {
        if let Err(e) = handle.await? {
            println!("traffic task failed: {e}");
        }
    }
    sigint.abort();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_traffic_gc_sweeps_every_minute_without_boundary_files() {
        let gc = traffic_gc_options();
        assert!(!gc.boundary_files_enabled);
        for dir in [
            gc.manifest_options,
            gc.wal_options,
            gc.compacted_options,
            gc.compactions_options,
        ] {
            let dir = dir.unwrap();
            assert_eq!(dir.interval, Some(Duration::from_secs(60)));
            assert_eq!(dir.min_age, Duration::from_secs(300));
        }
        assert!(gc.wal_fence_options.unwrap().dry_run);
    }

    #[test]
    fn parse_size_accepts_binary_units_any_case() {
        assert_eq!(parse_size("1024"), Ok(1024));
        assert_eq!(parse_size("7B"), Ok(7));
        assert_eq!(parse_size("128KiB"), Ok(128 * 1024));
        assert_eq!(parse_size("128kb"), Ok(128 * 1024));
        assert_eq!(parse_size("4m"), Ok(4 << 20));
        assert_eq!(parse_size("50GiB"), Ok(50 << 30));
        assert_eq!(parse_size("1TiB"), Ok(1 << 40));
        assert!(parse_size("").is_err());
        assert!(parse_size("GiB").is_err());
        assert!(parse_size("12XB").is_err());
        assert!(parse_size("99999999999TiB").is_err()); // overflow
    }

    #[test]
    fn parse_byte_range_forms() {
        assert_eq!(
            parse_byte_range("512"),
            Ok(ByteRange { min: 512, max: 512 })
        );
        assert_eq!(
            parse_byte_range("4KiB..64KiB"),
            Ok(ByteRange {
                min: 4 << 10,
                max: 64 << 10
            })
        );
        assert!(parse_byte_range("8..4").is_err());
        assert!(parse_byte_range("0").is_err());
    }

    fn args_with(target_size: Option<u64>) -> TrafficArgs {
        use clap::{Args, FromArgMatches};
        let matches = TrafficArgs::augment_args(clap::Command::new("traffic")).get_matches_from([
            "traffic",
            "--segments",
            "0",
        ]);
        TrafficArgs {
            target_size,
            ..TrafficArgs::from_arg_matches(&matches).unwrap()
        }
    }

    fn test_db(args: &TrafficArgs) -> DemoDb<'_> {
        DemoDb::new(
            args,
            "demo-db",
            Arc::new(slatedb::object_store::memory::InMemory::new()),
        )
    }

    #[tokio::test]
    async fn waves_pin_midway_and_final_manifests() -> anyhow::Result<()> {
        let args = TrafficArgs {
            waves: 3,
            keys_per_wave: 5,
            compact_secs: 0,
            segments: Some(2),
            no_wal: true,
            ..args_with(None)
        };
        let demo = test_db(&args);
        let settings = demo.seed_settings();
        assert!(!settings.wal_enabled);
        assert!(settings.flush_interval.is_none());
        assert!(settings.compactor_options.is_none());
        assert_eq!(
            demo.seed_compactor().checkpoint_lifetime,
            CompactorOptions::default().checkpoint_lifetime
        );
        demo.seed_waves().await?;
        let manifest = demo.admin.read_manifest(None).await?.unwrap();
        let checkpoints = manifest.checkpoints();
        assert_eq!(checkpoints.len(), 2);
        let midway = checkpoints
            .iter()
            .find(|c| c.name.as_deref() == Some("demo-midway"))
            .unwrap();
        let last = checkpoints
            .iter()
            .find(|c| c.name.as_deref() == Some("demo-final"))
            .unwrap();
        assert!(midway.manifest_id < last.manifest_id);
        assert!(midway.expire_time.is_some());
        assert!(last.expire_time.is_none());
        assert!(!manifest.segments().is_empty());
        let totals = crate::convert::manifest_totals(&manifest);
        assert_eq!(totals.sst_count, manifest.all_sst_views().count());
        assert_eq!(totals.l0_count, totals.sst_count);
        assert_eq!(totals.l0_bytes, totals.est_total_bytes);
        assert!(totals.l0_bytes > 0);
        Ok(())
    }

    #[test]
    fn incremental_compaction_is_opt_in_and_fast_gc_is_bulk_only() {
        let defaults = CompactorOptions::default();
        for incremental in [false, true] {
            let mut args = args_with(Some(1 << 30));
            args.incremental_compaction = incremental;
            let bulk = test_db(&args).seed_settings();
            assert!(bulk.garbage_collector_options.is_none());
            let compactor = bulk.compactor_options.unwrap();
            assert_eq!(
                compactor.enable_experimental_incremental_compaction,
                incremental
            );
            assert_eq!(compactor.checkpoint_lifetime, Duration::ZERO);
            let expected = if incremental {
                Duration::from_millis(500)
            } else {
                CompactionWorkerOptions::default().heartbeat_interval
            };
            assert_eq!(compactor.worker.unwrap().heartbeat_interval, expected);

            let traffic = traffic_settings(&args);
            assert!(traffic.garbage_collector_options.is_some());
            let compactor = traffic.compactor_options.unwrap();
            assert_eq!(
                compactor.enable_experimental_incremental_compaction,
                incremental
            );
            assert_eq!(compactor.checkpoint_lifetime, defaults.checkpoint_lifetime);
        }
    }

    #[tokio::test]
    async fn bulk_gc_expires_short_pins_and_preserves_named_checkpoints() -> anyhow::Result<()> {
        let args = args_with(Some(1 << 30));
        let demo = test_db(&args);
        let db = demo.open(demo.seed_settings()).await?;
        db.close().await?;
        demo.checkpoint("keep", Some(Duration::from_secs(60)))
            .await?;
        let lifetime = demo.seed_compactor().checkpoint_lifetime;
        demo.admin
            .create_detached_checkpoint(&CheckpointOptions {
                lifetime: Some(lifetime),
                source: None,
                name: None,
            })
            .await?;
        demo.collect_seed_garbage().await?;
        let manifest = demo.admin.read_manifest(None).await?.unwrap();
        assert_eq!(manifest.checkpoints().len(), 1);
        assert_eq!(manifest.checkpoints()[0].name.as_deref(), Some("keep"));
        Ok(())
    }

    #[test]
    fn demo_shape_matches_historical_format() {
        let mut shape = shape_for(&args_with(None), "demo-db");
        assert_eq!(shape.key_space, 36_000);
        assert_eq!(shape.key_width, 8);
        assert_eq!(shape.scatter_mask, (1 << 26) - 1);
        assert_eq!(shape.values, DEMO_VALUES);
        assert_eq!(shape.sst_bytes, DEMO_SST_BYTES);
        assert_eq!(shape.key(42), "user:00000042");
        shape.segments = 4;
        assert_eq!(shape.key(42), "t02/user:00000042");
    }

    #[test]
    fn bulk_shape_scales_key_space_and_width() {
        // 100GiB of ~34KiB values needs ~3.2M keys: ×2 headroom, width 8.
        let shape = shape_for(&args_with(Some(100 << 30)), "demo-db");
        let avg = (BULK_VALUES.min + BULK_VALUES.max) / 2;
        assert_eq!(shape.key_space, (100u64 << 30) / avg * 2);
        assert_eq!(shape.key_width, 8);
        assert!(shape.scatter_mask + 1 >= shape.key_space * 2);
        assert_eq!(shape.sst_bytes, BULK_SST_BYTES);

        // Small values push past 10^8 keys and the key format widens.
        let mut args = args_with(Some(100 << 30));
        args.value_bytes = Some(ByteRange { min: 512, max: 512 });
        let shape = shape_for(&args, "demo-db");
        assert_eq!(shape.key_space, (100u64 << 30) / 512 * 2);
        assert_eq!(shape.key_width, 9);
        assert_eq!(shape.key(42), "user:000000042");
    }

    #[test]
    fn scatter_is_a_bijection_on_the_mask_domain() {
        let mask = (1u64 << 16) - 1;
        let mut seen = std::collections::HashSet::new();
        for i in 0..=mask {
            assert!(seen.insert(scatter(i, mask)));
        }
    }

    #[test]
    fn byte_range_sampling_stays_inclusive() {
        let mut rng = Lcg(7);
        let r = ByteRange { min: 64, max: 575 };
        for _ in 0..10_000 {
            let len = r.sample(&mut rng);
            assert!((64..=575).contains(&len));
        }
    }
}
