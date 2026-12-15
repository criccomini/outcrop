use std::collections::{HashSet, VecDeque};
use std::fmt::Display;
use std::str::FromStr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use futures::{stream, StreamExt, TryStreamExt};
use slatedb::admin::{Admin, AdminBuilder};
use slatedb::manifest::VersionedManifest;
use slatedb::object_store::path::Path;
use slatedb::object_store::{ObjectMeta, ObjectStore, ObjectStoreExt};
use slatedb::SstReader;
use ulid::Ulid;

use crate::cache::{LruMap, TtlCache};
use crate::dto::{
    CompactorStateDto, GcEventDto, GcKind, LsmSummaryDto, ManifestSummaryDto, ObjectEntry,
    SstDetailDto, VersionedCompactionsDto,
};
use crate::error::ApiError;

type CompactedEntry = ObjectEntry<Ulid>;

/// Keep the sorted listing itself for the next diff. Readers and the
/// observer share the same entries even for a large compacted directory.
#[derive(Clone, Default)]
struct Snapshot<Id> {
    observed_at: DateTime<Utc>,
    entries: Arc<Vec<ObjectEntry<Id>>>,
}

impl<Id> Snapshot<Id> {
    fn new(entries: Vec<ObjectEntry<Id>>) -> Self {
        Self {
            observed_at: Utc::now(),
            entries: Arc::new(entries),
        }
    }
}

const GC_EVENT_CAP: usize = 500;
pub const MANIFEST_LIST_LIMIT: usize = 500;

/// Most often the full reconciling sweep of `compacted/` may run.
const FULL_SWEEP_FLOOR: Duration = Duration::from_secs(60);
/// A sweep that took T schedules the next no sooner than FACTOR × T, so
/// sweep overhead stays a small fraction of wall time on huge DBs.
const FULL_SWEEP_FACTOR: u32 = 20;
/// SlateDB assigns IDs before upload. Revisit up to one minute of IDs,
/// including ties in the same millisecond. Bound the overlap so a burst
/// followed by an idle period doesn't force repeated large scans.
const COMPACTED_OVERLAP_MS: u64 = 60_000;
const COMPACTED_OVERLAP_KEYS: usize = 1_000;
const MAX_GAP_PROBES: usize = 16;
/// Upper bound on existing snapshot entries a widened incremental LIST may
/// re-scan for a batch of late uploads. Larger ancient gaps kick a background
/// full sweep instead of holding the cache lock across a full directory LIST.
const MAX_WIDENED_LIST_KEYS: usize = 2_000;

/// Incrementally maintained listing of `compacted/` — the one directory
/// that grows with DB size, so full LISTs of it must not happen per poll.
/// Refreshes overlap the previous offset LIST to catch out-of-order uploads.
/// Background full sweeps reconcile deletions on the adaptive schedule
/// above while requests keep serving the current snapshot.
struct CompactedCache {
    ttl: Duration,
    full_floor: Duration,
    full_factor: u32,
    inner: tokio::sync::Mutex<CompactedInner>,
}

#[derive(Default)]
struct CompactedInner {
    snapshot: Snapshot<Ulid>,
    checked_manifest: Option<u64>,
    /// Already checked and absent. A new manifest can still reference
    /// these same files, so don't repeatedly walk back to them.
    unresolved: HashSet<Ulid>,
    fetched_at: Option<Instant>,
    full_at: Option<Instant>,
    full_dur: Duration,
    sweeping: bool,
}

impl CompactedCache {
    fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            full_floor: FULL_SWEEP_FLOOR,
            full_factor: FULL_SWEEP_FACTOR,
            inner: tokio::sync::Mutex::new(CompactedInner::default()),
        }
    }

    #[cfg(test)]
    fn with_schedule(ttl: Duration, full_floor: Duration, full_factor: u32) -> Self {
        Self {
            full_floor,
            full_factor,
            ..Self::new(ttl)
        }
    }
}

/// Sorted set difference in one pass, with no second index of the DB.
fn difference<'a, Id: Ord>(
    left: &'a [ObjectEntry<Id>],
    mut right: &'a [ObjectEntry<Id>],
) -> impl Iterator<Item = &'a ObjectEntry<Id>> {
    left.iter().filter(move |entry| {
        while right.first().is_some_and(|r| r.id < entry.id) {
            right = &right[1..];
        }
        right.first().is_none_or(|r| r.id != entry.id)
    })
}

impl Snapshot<Ulid> {
    fn incremental_start(&self) -> Option<Ulid> {
        let last = self.entries.last()?.id;
        let start = Ulid::from_parts(last.timestamp_ms().saturating_sub(COMPACTED_OVERLAP_MS), 0);
        Some(
            match self.entries.iter().rev().nth(COMPACTED_OVERLAP_KEYS - 1) {
                Some(bound) => start.max(bound.id),
                None => start,
            },
        )
    }

    /// Lowest ULID within `MAX_WIDENED_LIST_KEYS` existing entries before
    /// `start`. Returns `None` when fewer than that many entries precede
    /// `start`, meaning widening back to any older ULID stays bounded.
    fn widen_floor(&self, start: Ulid) -> Option<Ulid> {
        let before = self.entries.partition_point(|e| e.id < start);
        (before > MAX_WIDENED_LIST_KEYS).then(|| self.entries[before - MAX_WIDENED_LIST_KEYS].id)
    }

    fn missing_local(&self, manifest: &VersionedManifest) -> HashSet<Ulid> {
        let mut gaps: HashSet<_> = manifest
            .all_sst_views()
            .map(|view| view.sst.id.value())
            .filter(|id| self.entries.binary_search_by_key(id, |e| e.id).is_err())
            .collect();
        // Clones do not store their inherited SSTs locally.
        for id in manifest.external_dbs().iter().flat_map(|db| &db.sst_ids) {
            gaps.remove(&id.value());
        }
        gaps
    }

    /// Keep only additions. Overlap listings may omit deleted files, but
    /// only a full sweep can establish that a file has disappeared.
    fn add(&mut self, mut new: Vec<CompactedEntry>) {
        new.retain(|entry| {
            self.entries
                .binary_search_by_key(&entry.id, |e| e.id)
                .is_err()
        });
        if let Some(first) = new.first() {
            let entries = Arc::make_mut(&mut self.entries);
            let start = entries.partition_point(|e| e.id < first.id);
            entries.extend(new);
            entries[start..].sort_unstable_by_key(|e| e.id);
        }
    }
}

/// Observes object deletions by diffing consecutive listing refreshes.
/// SlateDB's GC leaves no record of what it deletes — objects simply
/// vanish from the store — so disappearance between two listings is the
/// only evidence there is. In-memory and per-process: observation starts
/// at the first listing and sweeps that happen while no dashboard is
/// running are never seen.
pub struct GcObserver {
    started_at: DateTime<Utc>,
    events: VecDeque<GcEventDto>,
}

impl GcObserver {
    fn new() -> Self {
        Self {
            started_at: Utc::now(),
            events: VecDeque::new(),
        }
    }

    fn push(&mut self, event: GcEventDto) {
        self.events.push_front(event);
        self.events.truncate(GC_EVENT_CAP);
    }

    pub fn started_at(&self) -> DateTime<Utc> {
        self.started_at
    }

    pub fn events(&self) -> impl Iterator<Item = &GcEventDto> {
        self.events.iter()
    }
}

/// What the latest manifest keeps alive, for classifying whether a
/// vanished object was still referenced (which would be an anomaly).
struct LatestRefs {
    manifest_id: u64,
    compacted: HashSet<Ulid>,
    replay_after_wal_id: u64,
    checkpoint_manifests: HashSet<u64>,
}

pub struct AppState {
    pub admin: Admin,
    pub sst_reader: SstReader,
    object_store: Arc<dyn ObjectStore>,
    root_path: Path,
    pub db_path: String,
    pub provider: String,
    latest_manifest: TtlCache<Option<Arc<VersionedManifest>>>,
    manifest_listing: TtlCache<Snapshot<u64>>,
    wal_listing: TtlCache<Snapshot<u64>>,
    compactions_listing: TtlCache<Vec<ObjectEntry<u64>>>,
    compactions_by_id: LruMap<u64, VersionedCompactionsDto>,
    compacted: CompactedCache,
    compactor_state: TtlCache<CompactorStateDto>,
    manifest_by_id: LruMap<u64, VersionedManifest>,
    /// A whole page of history fits without retaining hundreds of extra LSM trees.
    pub manifest_summaries: LruMap<u64, ManifestSummaryDto>,
    pub sst_details: LruMap<Ulid, SstDetailDto>,
    /// Summaries are pure functions of an immutable manifest, keyed by
    /// (manifest id, requested segment index; None = root/auto).
    pub lsm_summaries: LruMap<(u64, Option<usize>), LsmSummaryDto>,
    /// Activity transitions, keyed (a, b): a diff of two immutable
    /// manifests never changes, so steady-state polls only compute pairs
    /// they have not seen before.
    pub activity_cache: LruMap<(u64, u64), crate::dto::ActivityDto>,
    pub gc_observer: std::sync::Mutex<GcObserver>,
}

impl AppState {
    pub fn new(
        db_path: String,
        provider: String,
        object_store: Arc<dyn ObjectStore>,
        ttl: Duration,
    ) -> Self {
        // Discovery returns an object_store Path spelling. Re-encoding it
        // with Path::from would change literal percent escapes in DB names.
        let root_path = Path::parse(&db_path).expect("discovery only returns valid object paths");
        let admin = AdminBuilder::new(root_path.clone(), object_store.clone()).build();
        let sst_reader = SstReader::new(root_path.clone(), object_store.clone(), None, None);
        Self {
            admin,
            sst_reader,
            object_store,
            root_path,
            db_path,
            provider,
            latest_manifest: TtlCache::new(ttl),
            manifest_listing: TtlCache::new(ttl),
            wal_listing: TtlCache::new(ttl),
            compactions_listing: TtlCache::new(ttl),
            compactions_by_id: LruMap::new(256),
            compacted: CompactedCache::new(ttl),
            compactor_state: TtlCache::new(ttl),
            manifest_by_id: LruMap::new(256),
            manifest_summaries: LruMap::new(MANIFEST_LIST_LIMIT),
            sst_details: LruMap::new(64),
            lsm_summaries: LruMap::new(128),
            activity_cache: LruMap::new(512),
            gc_observer: std::sync::Mutex::new(GcObserver::new()),
        }
    }

    /// Only a read started after the listing can safely classify a deletion.
    /// On read failure the event is still useful, but its status is unknown.
    async fn fresh_refs(&self, kind: GcKind) -> Option<LatestRefs> {
        let m = self.read_latest_manifest(true).await.ok()??;
        let compacted = if kind == GcKind::Compacted {
            m.all_sst_views().map(|view| view.sst.id.value()).collect()
        } else {
            HashSet::new()
        };
        // Only unexpired checkpoints pin manifests: the GC removes expired
        // ones and then deletes their targets in the same sweep, so counting
        // them here would flag every such deletion as an anomaly.
        let now = Utc::now();
        Some(LatestRefs {
            manifest_id: m.id(),
            compacted,
            replay_after_wal_id: m.replay_after_wal_id(),
            checkpoint_manifests: m
                .checkpoints()
                .iter()
                .filter(|c| !c.expire_time.is_some_and(|t| t <= now))
                .map(|c| c.manifest_id)
                .collect(),
        })
    }

    async fn observe<Id: Copy + Ord + Display>(
        &self,
        kind: GcKind,
        before: &Snapshot<Id>,
        after: &Snapshot<Id>,
        referenced: impl Fn(&LatestRefs, Id) -> bool,
    ) {
        let deleted: Vec<_> = difference(&before.entries, &after.entries)
            .take(GC_EVENT_CAP)
            .collect();
        if deleted.is_empty() {
            return;
        }
        let refs = self.fresh_refs(kind).await;
        let mut obs = self.gc_observer.lock().unwrap();
        for entry in deleted {
            let id = entry.id;
            obs.push(GcEventDto {
                kind,
                id: match kind {
                    GcKind::Compacted => id.to_string(),
                    GcKind::Wal | GcKind::Manifest => format!("#{id}"),
                },
                size_bytes: entry.size_bytes,
                written_at: entry.last_modified,
                // An incremental addition may be newer than the last sweep.
                last_seen_at: before.observed_at.max(entry.last_modified),
                missing_at: after.observed_at,
                referenced: refs.as_ref().map(|r| referenced(r, id)),
            });
        }
    }

    pub async fn latest_manifest(&self) -> Result<Option<Arc<VersionedManifest>>, ApiError> {
        self.read_latest_manifest(false).await
    }

    async fn read_latest_manifest(
        &self,
        force: bool,
    ) -> Result<Option<Arc<VersionedManifest>>, ApiError> {
        let latest = self
            .latest_manifest
            .get_matching(
                |_| !force,
                |_| async {
                    let manifest = self.admin.read_manifest(None).await?.map(Arc::new);
                    if let Some(m) = &manifest {
                        self.manifest_by_id.put(m.id(), m.clone());
                    }
                    Ok::<_, ApiError>(manifest)
                },
            )
            .await?;
        Ok(latest.as_ref().clone())
    }

    /// Resolve the requested version, or the latest when no ID was supplied.
    pub async fn require_manifest(
        &self,
        id: Option<u64>,
    ) -> Result<Arc<VersionedManifest>, ApiError> {
        match id {
            Some(id) => self.manifest_by_id(id).await?.ok_or_else(|| {
                ApiError::NotFound(format!("manifest {id} not found (possibly GC'd)"))
            }),
            None => self.latest_manifest().await?.ok_or_else(|| {
                ApiError::NotFound(format!("no manifest found at '{}'", self.db_path))
            }),
        }
    }

    /// Point lookup for a specific object, including uploads that finished
    /// after our last listing of this DB.
    pub async fn compacted_metadata(&self, ulid: Ulid) -> Result<Option<ObjectMeta>, ApiError> {
        let path = self
            .root_path
            .clone()
            .join("compacted")
            .join(format!("{ulid}.sst"));
        match self.object_store.head(&path).await {
            Ok(meta) => Ok(Some(meta)),
            Err(slatedb::object_store::Error::NotFound { .. }) => Ok(None),
            Err(e) => {
                tracing::debug!("reading metadata for '{path}': {e}");
                Err(ApiError::Internal("error reading SST metadata".into()))
            }
        }
    }

    /// One raw LIST, ordered by the parsed file ID. Skip unrelated files
    /// such as GC boundaries and incomplete writes.
    async fn list_entries<Id: FromStr + Ord + Copy>(
        &self,
        dir: &str,
        suffix: &str,
        offset: Option<&Path>,
    ) -> Result<Vec<ObjectEntry<Id>>, ApiError> {
        let prefix = self.root_path.clone().join(dir);
        let mut stream = match offset {
            Some(offset) => self.object_store.list_with_offset(Some(&prefix), offset),
            None => self.object_store.list(Some(&prefix)),
        };
        let mut entries = Vec::new();
        while let Some(meta) = stream.try_next().await.map_err(|e| {
            tracing::debug!("listing {dir} at '{}': {e}", self.db_path);
            ApiError::Internal(format!("error listing {dir}"))
        })? {
            let Some(id) = meta
                .location
                .filename()
                .and_then(|name| name.strip_suffix(suffix))
                .and_then(|stem| stem.parse().ok())
            else {
                continue;
            };
            entries.push(ObjectEntry {
                id,
                size_bytes: meta.size,
                last_modified: meta.last_modified,
            });
        }
        entries.sort_unstable_by_key(|e| e.id);
        entries.dedup_by_key(|e| e.id);
        Ok(entries)
    }

    pub async fn manifest_entries(&self) -> Result<Arc<Vec<ObjectEntry<u64>>>, ApiError> {
        self.manifest_entries_matching(|_| true).await
    }

    /// Bypass the manifest listing TTL once when an on-demand lookup may have
    /// missed a freshly written manifest.
    pub async fn refresh_manifest_entries(&self) -> Result<Arc<Vec<ObjectEntry<u64>>>, ApiError> {
        self.manifest_entries_matching(|_| false).await
    }

    /// Checkpoint availability must be evaluated against a listing that
    /// includes the manifest describing the checkpoints. Either cache can
    /// refresh first. If the LIST is ahead, use its newest immutable version;
    /// if that version was already GC'd or the cached manifest predates a
    /// reset, re-read both fresh once.
    pub async fn manifest_snapshot(
        &self,
    ) -> Result<(Arc<VersionedManifest>, Arc<Vec<ObjectEntry<u64>>>), ApiError> {
        let mut m = self.require_manifest(None).await?;
        let mut entries = self
            .manifest_entries_matching(|s| s.entries.last().is_some_and(|e| e.id >= m.id()))
            .await?;
        for attempt in 0..2 {
            match entries.last() {
                Some(last) if last.id == m.id() => return Ok((m, entries)),
                Some(last) if last.id > m.id() => {
                    if let Some(newer) = self.manifest_by_id(last.id).await? {
                        return Ok((newer, entries));
                    }
                    if attempt == 1 {
                        return Err(ApiError::NotFound(format!(
                            "manifest {} not found",
                            last.id
                        )));
                    }
                }
                None => {
                    return Err(ApiError::NotFound(format!(
                        "no manifest found at '{}'",
                        self.db_path
                    )));
                }
                Some(_) if attempt == 1 => {
                    return Err(ApiError::Internal(
                        "manifest listing is behind the latest manifest".into(),
                    ));
                }
                Some(_) => {}
            }
            m = self.read_latest_manifest(true).await?.ok_or_else(|| {
                ApiError::NotFound(format!("no manifest found at '{}'", self.db_path))
            })?;
            entries = self.manifest_entries_matching(|_| false).await?;
        }
        unreachable!("loop returns on attempt == 1")
    }

    async fn manifest_entries_matching(
        &self,
        accepts: impl FnOnce(&Snapshot<u64>) -> bool,
    ) -> Result<Arc<Vec<ObjectEntry<u64>>>, ApiError> {
        let listing = self
            .manifest_listing
            .get_matching(accepts, |prev| async move {
                let next = Snapshot::new(self.list_entries("manifest", ".manifest", None).await?);
                if let Some(prev) = prev {
                    self.observe(GcKind::Manifest, &prev, &next, |r, id| {
                        id == r.manifest_id || r.checkpoint_manifests.contains(&id)
                    })
                    .await;
                }
                Ok::<_, ApiError>(next)
            })
            .await?;
        Ok(listing.entries.clone())
    }

    pub async fn wal_entries(&self) -> Result<Arc<Vec<ObjectEntry<u64>>>, ApiError> {
        Ok(self.wal_snapshot().await?.1)
    }

    /// Use the listing time, including on a cache hit, for WAL write rates.
    pub async fn wal_snapshot(
        &self,
    ) -> Result<(DateTime<Utc>, Arc<Vec<ObjectEntry<u64>>>), ApiError> {
        let listing = self
            .wal_listing
            .get_matching(
                |_| true,
                |prev| async move {
                    let next = Snapshot::new(self.list_entries("wal", ".sst", None).await?);
                    if let Some(prev) = prev {
                        self.observe(GcKind::Wal, &prev, &next, |r, id| {
                            id > r.replay_after_wal_id
                        })
                        .await;
                    }
                    Ok::<_, ApiError>(next)
                },
            )
            .await?;
        Ok((listing.observed_at, listing.entries.clone()))
    }

    fn replace_compacted(
        inner: &mut CompactedInner,
        snapshot: Snapshot<Ulid>,
        duration: Duration,
        mut unresolved: HashSet<Ulid>,
    ) {
        unresolved.retain(|id| snapshot.entries.binary_search_by_key(id, |e| e.id).is_err());
        inner.snapshot = snapshot;
        inner.checked_manifest = None;
        inner.unresolved = unresolved;
        inner.full_dur = duration;
        inner.full_at = Some(Instant::now());
        inner.fetched_at = inner.full_at;
    }

    /// Probe isolated older files directly so one missing SST can't force
    /// an unbounded scan. For a recent batch of late uploads (within
    /// `widen_floor`), widen a single bounded LIST. Larger ancient gaps
    /// probe a bounded prefix and request a background full sweep instead.
    /// Both parts are sorted and their ranges don't overlap.
    async fn compacted_additions(
        &self,
        mut start: Ulid,
        widen_floor: Option<Ulid>,
        mut missing: Vec<Ulid>,
    ) -> Result<(Vec<CompactedEntry>, bool), ApiError> {
        missing.retain(|id| *id < start);
        missing.sort_unstable();
        let mut probe_ids = Vec::new();
        let mut needs_full_sweep = false;
        if missing.len() <= MAX_GAP_PROBES {
            probe_ids = missing;
        } else {
            let split = widen_floor.map_or(0, |floor| missing.partition_point(|id| *id < floor));
            let (ancient, recent) = missing.split_at(split);
            if recent.len() > MAX_GAP_PROBES {
                start = recent[0];
            } else {
                probe_ids.extend_from_slice(recent);
            }
            if ancient.len() > MAX_GAP_PROBES {
                needs_full_sweep = true;
                probe_ids.extend_from_slice(&ancient[..MAX_GAP_PROBES]);
            } else {
                probe_ids.extend_from_slice(ancient);
            }
            probe_ids.sort_unstable();
        }
        let mut additions = Vec::new();
        let mut probes = stream::iter(probe_ids)
            .map(|id| async move { (id, self.compacted_metadata(id).await) })
            .buffered(4);
        while let Some((id, meta)) = probes.next().await {
            if let Some(meta) = meta? {
                additions.push(CompactedEntry {
                    id,
                    size_bytes: meta.size,
                    last_modified: meta.last_modified,
                });
            }
        }
        // The offset is exclusive. Omit ".sst" to include the lower bound.
        let offset = self
            .root_path
            .clone()
            .join("compacted")
            .join(start.to_string());
        additions.extend(
            self.list_entries("compacted", ".sst", Some(&offset))
                .await?,
        );
        Ok((additions, needs_full_sweep))
    }

    /// Listing of compacted SSTs, ascending by ULID, served from the
    /// incrementally maintained snapshot (see [`CompactedCache`]).
    pub async fn compacted_entries(self: &Arc<Self>) -> Result<Arc<Vec<CompactedEntry>>, ApiError> {
        self.compacted_entries_for(None).await
    }

    /// Check for uploads the live tree references even if another endpoint
    /// just refreshed the listing before the commit.
    pub async fn compacted_entries_for(
        self: &Arc<Self>,
        manifest: Option<&VersionedManifest>,
    ) -> Result<Arc<Vec<CompactedEntry>>, ApiError> {
        let mut inner = self.compacted.inner.lock().await;
        let gaps = manifest
            .filter(|m| {
                inner.fetched_at.is_some() && inner.checked_manifest.is_none_or(|id| m.id() > id)
            })
            .map(|m| inner.snapshot.missing_local(m));
        let missing: Vec<_> = gaps
            .as_ref()
            .into_iter()
            .flat_map(|ids| ids.difference(&inner.unresolved))
            .copied()
            .collect();
        let mut needs_full_sweep = false;
        if !missing.is_empty()
            || inner
                .fetched_at
                .is_none_or(|at| at.elapsed() >= self.compacted.ttl)
        {
            if let Some(start) = inner.snapshot.incremental_start() {
                let widen_floor = inner.snapshot.widen_floor(start);
                let (new, sweep) = self
                    .compacted_additions(start, widen_floor, missing)
                    .await?;
                needs_full_sweep = sweep;
                inner.snapshot.add(new);
                inner.fetched_at = Some(Instant::now());
            } else {
                // Initial fetch or an empty snapshot: no offset, so this is a full sweep.
                let started = Instant::now();
                let entries = self.list_entries("compacted", ".sst", None).await?;
                Self::replace_compacted(
                    &mut inner,
                    Snapshot::new(entries),
                    started.elapsed(),
                    HashSet::new(),
                );
                if let Some(m) = manifest {
                    inner.unresolved = inner.snapshot.missing_local(m);
                }
            }
        }
        if let Some(mut gaps) = gaps {
            gaps.retain(|id| {
                inner
                    .snapshot
                    .entries
                    .binary_search_by_key(id, |e| e.id)
                    .is_err()
            });
            inner.unresolved = gaps;
        }
        if let Some(m) = manifest {
            inner.checked_manifest = inner.checked_manifest.max(Some(m.id()));
        }
        // Kick a background reconciling sweep when one is due; requests
        // keep serving the snapshot while it pages through the store.
        let duty_cooldown = inner.full_dur.saturating_mul(self.compacted.full_factor);
        let interval = self.compacted.full_floor.max(duty_cooldown);
        let sweep_due = inner.full_at.is_some_and(|at| {
            at.elapsed()
                >= if needs_full_sweep {
                    duty_cooldown
                } else {
                    interval
                }
        });
        if !inner.sweeping && sweep_due {
            inner.sweeping = true;
            let state = self.clone();
            let before = inner.snapshot.clone();
            let unresolved = inner.unresolved.clone();
            tokio::spawn(async move { state.full_sweep(before, unresolved).await });
        }
        Ok(inner.snapshot.entries.clone())
    }

    async fn full_sweep(self: Arc<Self>, before: Snapshot<Ulid>, unresolved: HashSet<Ulid>) {
        let started = Instant::now();
        let result = self.list_entries("compacted", ".sst", None).await;
        let dur = started.elapsed();
        match result {
            Ok(swept) => {
                let mut after = Snapshot::new(swept);
                self.observe(GcKind::Compacted, &before, &after, |r, id| {
                    r.compacted.contains(&id)
                })
                .await;

                let mut inner = self.compacted.inner.lock().await;
                // Preserve every upload discovered while the LIST was in flight.
                // Remote LastModified and the dashboard clock need not agree.
                if !Arc::ptr_eq(&inner.snapshot.entries, &before.entries) {
                    after.add(
                        difference(&inner.snapshot.entries, &before.entries)
                            .cloned()
                            .collect(),
                    );
                }
                Self::replace_compacted(&mut inner, after, dur, unresolved);
                inner.sweeping = false;
            }
            Err(e) => {
                tracing::warn!("compacted sweep at '{}' failed: {e}", self.db_path);
                let mut inner = self.compacted.inner.lock().await;
                inner.sweeping = false;
                // Try again after a full interval, not immediately.
                inner.full_at = Some(Instant::now());
            }
        }
    }

    /// One compactions version by id, served from the immutable LRU when possible.
    /// Returns None if the version does not exist (e.g. GC'd). Never caches a miss.
    pub async fn compactions_version(
        &self,
        id: u64,
    ) -> Result<Option<Arc<VersionedCompactionsDto>>, ApiError> {
        self.load_compactions_version(id, None).await
    }

    /// Like [`compactions_version`], but enriches `last_modified` via `HEAD`
    /// when the version was not already populated from a listing.
    pub async fn compactions_version_timed(
        &self,
        id: u64,
    ) -> Result<Option<Arc<VersionedCompactionsDto>>, ApiError> {
        let Some(dto) = self.compactions_version(id).await? else {
            return Ok(None);
        };
        if dto.last_modified.is_some() {
            return Ok(Some(dto));
        }
        let path = self
            .root_path
            .clone()
            .join("compactions")
            .join(format!("{id:020}.compactions"));
        let modified = match self.object_store.head(&path).await {
            Ok(meta) => Some(meta.last_modified),
            Err(slatedb::object_store::Error::NotFound { .. }) => None,
            Err(e) => {
                tracing::debug!("reading metadata for '{path}': {e}");
                return Err(ApiError::Internal(
                    "error reading compactions metadata".into(),
                ));
            }
        };
        match modified {
            Some(at) => self.load_compactions_version(id, Some(at)).await,
            None => Ok(Some(dto)),
        }
    }

    async fn load_compactions_version(
        &self,
        id: u64,
        last_modified: Option<DateTime<Utc>>,
    ) -> Result<Option<Arc<VersionedCompactionsDto>>, ApiError> {
        let mut dto = if let Some(cached) = self.compactions_by_id.get(&id) {
            if last_modified.is_none() || cached.last_modified == last_modified {
                return Ok(Some(cached));
            }
            // A point read or the live snapshot can populate the cache before
            // the listing supplies the timestamp. Enrich it without another GET.
            (*cached).clone()
        } else {
            let Some(version) = self.admin.read_compactions(Some(id)).await? else {
                return Ok(None);
            };
            crate::convert::versioned_compactions_dto(&version)
        };
        dto.last_modified = last_modified;
        let dto = Arc::new(dto);
        self.compactions_by_id.put(id, dto.clone());
        Ok(Some(dto))
    }

    /// Only list retained versions. A cached file that has since been GC'd
    /// must disappear from the history on the next listing refresh.
    pub async fn compactions(
        &self,
        start: Option<u64>,
        end: Option<u64>,
        limit: u64,
    ) -> Result<Vec<Arc<VersionedCompactionsDto>>, ApiError> {
        let width = limit.clamp(1, 200) - 1;
        // Single-version point lookups read directly so a newly written file
        // is never hidden behind a stale listing cache.
        let single_id = match (start, end) {
            (Some(s), Some(e)) if s == e => Some(s),
            (Some(s), None) if width == 0 => Some(s),
            (None, Some(e)) if width == 0 => Some(e),
            _ => None,
        };
        if let Some(id) = single_id {
            return Ok(self.compactions_version(id).await?.into_iter().collect());
        }

        let entries = self
            .compactions_listing
            .get_with(|| self.list_entries("compactions", ".compactions", None))
            .await?;
        let Some(latest) = entries.last() else {
            return Ok(Vec::new());
        };
        // With only start specified, read forwards. Otherwise anchor the
        // window at end (defaulting to the most recent version).
        let end = end.unwrap_or_else(|| start.map_or(latest.id, |s| s.saturating_add(width)));
        let start = start.unwrap_or(0).max(end.saturating_sub(width));
        let upper = entries.partition_point(|e| e.id <= end);
        let lower = entries[..upper].partition_point(|e| e.id < start);
        let mut reads = stream::iter((lower..upper).rev().map(|i| {
            let entry = &entries[i];
            self.load_compactions_version(entry.id, Some(entry.last_modified))
        }))
        .buffered(4);
        let mut out = Vec::new();
        while let Some(version) = reads.try_next().await? {
            // GC may run between LIST and GET. Never cache a miss.
            out.extend(version);
        }
        Ok(out)
    }

    /// Compactor state (latest manifest id + compactions file), TTL-cached
    /// and shared by the compactions and garbage endpoints.
    pub async fn compactor_state_dto(&self) -> Result<Arc<CompactorStateDto>, ApiError> {
        self.compactor_state
            .get_with(|| async {
                let view = self
                    .admin
                    .read_compactor_state_view()
                    .await
                    .map_err(ApiError::from)?;
                let mut compactions = view
                    .compactions()
                    .map(crate::convert::versioned_compactions_dto);
                if let Some(dto) = &mut compactions {
                    if self.compactions_by_id.get(&dto.id).is_none() {
                        self.compactions_by_id.put(dto.id, Arc::new(dto.clone()));
                    }
                    // Manifest references can change without a new compactions
                    // version. Keep them out of the immutable version cache.
                    crate::convert::add_publications(dto, view.manifest());
                }
                Ok::<_, ApiError>(CompactorStateDto {
                    manifest_id: view.manifest().id(),
                    compactions,
                })
            })
            .await
    }

    #[cfg(test)]
    pub(crate) fn cache_compactions_version(&self, dto: VersionedCompactionsDto) {
        self.compactions_by_id.put(dto.id, Arc::new(dto));
    }

    /// Manifest by id, served from the immutable LRU when possible.
    /// Returns None if the manifest does not exist (e.g. GC'd).
    pub async fn manifest_by_id(
        &self,
        id: u64,
    ) -> Result<Option<Arc<VersionedManifest>>, ApiError> {
        if let Some(m) = self.manifest_by_id.get(&id) {
            return Ok(Some(m));
        }
        match self.admin.read_manifest(Some(id)).await? {
            Some(m) => {
                let m = Arc::new(m);
                self.manifest_by_id.put(id, m.clone());
                Ok(Some(m))
            }
            None => Ok(None),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use slatedb::object_store::memory::InMemory;
    use slatedb::object_store::ObjectStoreExt;

    fn ulid_at(ms: u64, i: u128) -> Ulid {
        Ulid::from_parts(ms, i)
    }

    async fn put_sst(store: &dyn ObjectStore, ulid: Ulid) {
        store
            .put(
                &Path::from(format!("db/compacted/{ulid}.sst")),
                slatedb::bytes::Bytes::from_static(b"x").into(),
            )
            .await
            .unwrap();
    }

    async fn delete_sst(store: &dyn ObjectStore, ulid: Ulid) {
        store
            .delete(&Path::from(format!("db/compacted/{ulid}.sst")))
            .await
            .unwrap();
    }

    fn state_with(store: Arc<dyn ObjectStore>, cache: CompactedCache) -> Arc<AppState> {
        let mut s = AppState::new(
            "db".to_string(),
            "memory".to_string(),
            store,
            Duration::from_secs(5),
        );
        s.compacted = cache;
        Arc::new(s)
    }

    #[tokio::test]
    async fn compaction_history_reuses_retained_versions_after_refresh() {
        use slatedb::compactor::{CompactionSpec, SourceId};

        let store = Arc::new(InMemory::new());
        let db = slatedb::Db::open("db", store.clone()).await.unwrap();
        db.close().await.unwrap();
        let state = AppState::new("db".into(), "memory".into(), store.clone(), Duration::ZERO);
        let before = state.compactions(None, None, 1).await.unwrap();
        let previous = &before[0];
        let file = Path::from(format!("db/compactions/{:020}.compactions", previous.id));
        let modified = store.head(&file).await.unwrap().last_modified;
        assert_eq!(previous.last_modified, Some(modified));

        state
            .admin
            .submit_compaction(CompactionSpec::new(vec![SourceId::SortedRun(3)], 3))
            .await
            .unwrap();
        // The version can first be read directly, without the listing.
        let next = state
            .compactions_version(previous.id + 1)
            .await
            .unwrap()
            .unwrap();
        assert!(next.last_modified.is_none());
        let after = state.compactions(None, None, 2).await.unwrap();
        assert_eq!(after.len(), 2);
        assert_eq!(after[0].id, previous.id + 1);
        assert!(after[0].last_modified.is_some());
        assert!(Arc::ptr_eq(previous, &after[1]));

        let bounded = state
            .compactions(Some(1), Some(after[0].id), 1)
            .await
            .unwrap();
        assert_eq!(bounded.len(), 1);
        assert!(Arc::ptr_eq(&bounded[0], &after[0]));
        store.delete(&file).await.unwrap();
        let retained = state.compactions(None, None, 2).await.unwrap();
        assert_eq!(retained.len(), 1);
        assert!(Arc::ptr_eq(&retained[0], &after[0]));
    }

    #[tokio::test]
    async fn single_compaction_version_lookup_ignores_stale_listing_cache() {
        use slatedb::compactor::{CompactionSpec, SourceId};

        let store = Arc::new(InMemory::new());
        let db = slatedb::Db::open("db", store.clone()).await.unwrap();
        db.close().await.unwrap();
        // Long TTL so the listing stays stale after a new version lands.
        let state = AppState::new(
            "db".into(),
            "memory".into(),
            store.clone(),
            Duration::from_secs(3600),
        );
        let initial = state.compactions(None, None, 20).await.unwrap();
        let next_id = initial[0].id + 1;

        state
            .admin
            .submit_compaction(CompactionSpec::new(vec![SourceId::SortedRun(3)], 3))
            .await
            .unwrap();

        let single = state.compactions(Some(next_id), None, 1).await.unwrap();
        assert_eq!(single.len(), 1);
        assert_eq!(single[0].id, next_id);

        let cached = state.compactions_version(next_id).await.unwrap().unwrap();
        assert!(Arc::ptr_eq(&single[0], &cached));
    }

    #[tokio::test]
    async fn numeric_listings_filter_files_and_track_deletions_independently() {
        let store = Arc::new(InMemory::new());
        let state = AppState::new("db".into(), "memory".into(), store.clone(), Duration::ZERO);
        for name in [
            "wal/2.sst",
            "wal/10.sst",
            "wal/1.tmp",
            "manifest/2.manifest",
            "manifest/boundary.manifest",
        ] {
            store
                .put(&Path::from(format!("db/{name}")), "abc".into())
                .await
                .unwrap();
        }
        let wal = state.wal_entries().await.unwrap();
        assert_eq!(wal.iter().map(|e| e.id).collect::<Vec<_>>(), [2, 10]);
        assert_eq!(state.manifest_entries().await.unwrap().len(), 1);
        store.delete(&Path::from("db/wal/2.sst")).await.unwrap();
        store
            .delete(&Path::from("db/manifest/2.manifest"))
            .await
            .unwrap();
        state.wal_entries().await.unwrap();
        state.manifest_entries().await.unwrap();
        state.wal_entries().await.unwrap();
        let obs = state.gc_observer.lock().unwrap();
        let events: Vec<_> = obs
            .events()
            .map(|e| (e.kind, e.id.as_str(), e.size_bytes, e.referenced))
            .collect();
        assert_eq!(
            events,
            [
                (GcKind::Manifest, "#2", 3, None),
                (GcKind::Wal, "#2", 3, None)
            ]
        );
    }

    #[tokio::test]
    async fn deletions_use_post_listing_references_even_when_the_old_manifest_is_fresh() {
        for pinned in [false, true] {
            let store = Arc::new(InMemory::new());
            let db = slatedb::Db::open("db", store.clone()).await.unwrap();
            db.close().await.unwrap();
            let mut state = AppState::new(
                "db".into(),
                "memory".into(),
                store.clone(),
                Duration::from_secs(3600),
            );
            state.manifest_listing = TtlCache::new(Duration::ZERO);
            let cp = state
                .admin
                .create_detached_checkpoint(&Default::default())
                .await
                .unwrap();
            let cached = state.require_manifest(None).await.unwrap();
            assert_eq!(cached.id(), cp.manifest_id);
            state.manifest_entries().await.unwrap();

            // Simulate either routine GC after removing the checkpoint, or
            // a genuine deletion of a file still pinned by a newer manifest.
            if pinned {
                state
                    .admin
                    .create_detached_checkpoint(&Default::default())
                    .await
                    .unwrap();
            } else {
                state.admin.delete_checkpoint(cp.id).await.unwrap();
            }
            store
                .delete(&Path::from(format!(
                    "db/manifest/{:020}.manifest",
                    cp.manifest_id
                )))
                .await
                .unwrap();
            state.manifest_entries().await.unwrap();
            let obs = state.gc_observer.lock().unwrap();
            let event = obs.events().next().unwrap();
            assert_eq!(event.id, format!("#{}", cp.manifest_id));
            assert_eq!(event.referenced, Some(pinned));
        }
    }

    #[tokio::test]
    async fn missing_fresh_manifest_leaves_deletion_unclassified() {
        let store = Arc::new(InMemory::new());
        let db = slatedb::Db::open("db", store.clone()).await.unwrap();
        db.close().await.unwrap();
        let mut state = AppState::new(
            "db".into(),
            "memory".into(),
            store.clone(),
            Duration::from_secs(3600),
        );
        state.manifest_listing = TtlCache::new(Duration::ZERO);
        state.require_manifest(None).await.unwrap();
        for entry in state.manifest_entries().await.unwrap().iter() {
            store
                .delete(&Path::from(format!(
                    "db/manifest/{:020}.manifest",
                    entry.id
                )))
                .await
                .unwrap();
        }
        assert!(state.manifest_entries().await.unwrap().is_empty());
        let obs = state.gc_observer.lock().unwrap();
        assert!(obs.events().next().is_some());
        assert!(obs.events().all(|event| event.referenced.is_none()));
    }

    #[tokio::test]
    async fn compacted_refresh_is_incremental_between_sweeps() {
        let store: Arc<dyn ObjectStore> = Arc::new(InMemory::new());
        let (u1, u2, u3) = (ulid_at(1000, 1), ulid_at(2000, 2), ulid_at(3000, 3));
        put_sst(store.as_ref(), u1).await;
        put_sst(store.as_ref(), u2).await;
        // TTL zero so every call refreshes; sweep schedule far away.
        let state = state_with(
            store.clone(),
            CompactedCache::with_schedule(Duration::ZERO, Duration::from_secs(3600), 1000),
        );
        let first = state.compacted_entries().await.unwrap();
        assert_eq!(first.iter().map(|e| e.id).collect::<Vec<_>>(), vec![u1, u2]);

        put_sst(store.as_ref(), u3).await;
        delete_sst(store.as_ref(), u1).await;
        let second = state.compacted_entries().await.unwrap();
        // u3 arrived via the offset list. Even within the overlap, u1's
        // deletion stays invisible until a sweep.
        assert_eq!(
            second.iter().map(|e| e.id).collect::<Vec<_>>(),
            vec![u1, u2, u3]
        );
    }

    #[tokio::test]
    async fn offset_refresh_picks_up_late_and_same_millisecond_uploads_once() {
        let store = Arc::new(InMemory::new());
        let state = state_with(store.clone(), CompactedCache::new(Duration::ZERO));
        let latest = ulid_at(120_000, 10);
        put_sst(store.as_ref(), latest).await;
        state.compacted_entries().await.unwrap();
        let earlier = ulid_at(120_000 - COMPACTED_OVERLAP_MS, 0);
        let tied = ulid_at(120_000, 9);
        put_sst(store.as_ref(), tied).await;
        put_sst(store.as_ref(), earlier).await;
        let second = state.compacted_entries().await.unwrap();
        assert_eq!(
            second.iter().map(|e| e.id).collect::<Vec<_>>(),
            [earlier, tied, latest]
        );
        let third = state.compacted_entries().await.unwrap();
        assert!(Arc::ptr_eq(&second, &third));
    }

    #[test]
    fn overlap_is_bounded_after_a_burst() {
        let burst = Snapshot::new(
            (0..COMPACTED_OVERLAP_KEYS + 10)
                .map(|i| CompactedEntry {
                    id: ulid_at(120_000, i as u128),
                    size_bytes: 1,
                    last_modified: DateTime::UNIX_EPOCH,
                })
                .collect(),
        );
        assert_eq!(burst.incremental_start(), Some(ulid_at(120_000, 10)));
    }

    #[tokio::test]
    async fn isolated_old_gaps_do_not_widen_the_incremental_listing() {
        let store = Arc::new(InMemory::new());
        let state = state_with(store.clone(), CompactedCache::new(Duration::ZERO));
        let missing = ulid_at(1, 0);
        let late = ulid_at(2, 0);
        let unrelated = ulid_at(3, 0);
        let start = ulid_at(120_000, 0);
        for id in [late, unrelated, start] {
            put_sst(store.as_ref(), id).await;
        }
        let (entries, sweep) = state
            .compacted_additions(start, None, vec![late, missing, start])
            .await
            .unwrap();
        assert!(!sweep);
        assert_eq!(
            entries.iter().map(|e| e.id).collect::<Vec<_>>(),
            [late, start]
        );
    }

    #[tokio::test]
    async fn large_ancient_gaps_stay_bounded_and_request_a_background_sweep() {
        let store = Arc::new(InMemory::new());
        let state = state_with(store.clone(), CompactedCache::new(Duration::ZERO));
        let floor = ulid_at(100_000, 0);
        let start = ulid_at(200_000, 0);
        let unrelated_middle = ulid_at(50_000, 0);
        let ancient: Vec<Ulid> = (0..MAX_GAP_PROBES + 4)
            .map(|i| ulid_at(10 + i as u64, 0))
            .collect();
        for &id in [&unrelated_middle, &start].into_iter().chain(&ancient) {
            put_sst(store.as_ref(), id).await;
        }
        let (entries, sweep) = state
            .compacted_additions(start, Some(floor), ancient.clone())
            .await
            .unwrap();
        assert!(sweep);
        let ids: Vec<_> = entries.iter().map(|e| e.id).collect();
        // Must NOT widen the synchronous LIST across unrelated_middle; only the
        // bounded probe prefix plus the normal offset LIST are returned.
        assert!(!ids.contains(&unrelated_middle));
        assert_eq!(&ids[..MAX_GAP_PROBES], &ancient[..MAX_GAP_PROBES]);
        assert_eq!(ids.last(), Some(&start));
    }

    #[tokio::test]
    async fn manifest_snapshot_recovers_when_cached_listing_tail_is_gced_or_db_is_wiped() {
        let store = Arc::new(InMemory::new());
        let db = slatedb::Db::open("db", store.clone()).await.unwrap();
        db.close().await.unwrap();
        let state = AppState::new(
            "db".into(),
            "memory".into(),
            store.clone(),
            Duration::from_secs(3600),
        );
        // Cache an older latest manifest, then create two newer ones and
        // cache the listing after the first.
        let old = state.require_manifest(None).await.unwrap();
        let cp1 = state
            .admin
            .create_detached_checkpoint(&Default::default())
            .await
            .unwrap();
        let listed = state.manifest_entries().await.unwrap();
        assert_eq!(listed.last().unwrap().id, cp1.manifest_id);
        let cp2 = state
            .admin
            .create_detached_checkpoint(&Default::default())
            .await
            .unwrap();
        // Delete the cached listing's newest manifest (cp1) while old is still
        // cached in latest_manifest.
        store
            .delete(&Path::from(format!(
                "db/manifest/{:020}.manifest",
                cp1.manifest_id
            )))
            .await
            .unwrap();
        assert!(cp1.manifest_id > old.id());
        let (manifest, entries) = state.manifest_snapshot().await.unwrap();
        assert_eq!(manifest.id(), cp2.manifest_id);
        assert_eq!(entries.last().unwrap().id, cp2.manifest_id);

        // Now wipe every manifest while latest_manifest is still cached.
        for entry in entries.iter() {
            store
                .delete(&Path::from(format!(
                    "db/manifest/{:020}.manifest",
                    entry.id
                )))
                .await
                .unwrap();
        }
        // Force listing refresh via a newer manifest id mismatch (or expired listing).
        let mut wiped = state;
        wiped.manifest_listing = TtlCache::new(Duration::ZERO);
        assert!(matches!(
            wiped.manifest_snapshot().await,
            Err(ApiError::NotFound(_))
        ));
    }

    #[tokio::test]
    async fn live_manifest_recovers_uploads_older_than_the_overlap_even_with_a_hot_listing() {
        use slatedb::config::{FlushOptions, FlushType};
        let store = Arc::new(InMemory::new());
        let state = state_with(
            store.clone(),
            CompactedCache::new(Duration::from_secs(3600)),
        );
        // A newer upload already advanced the cursor before the live one landed.
        let future = ulid_at(Ulid::new().timestamp_ms() + COMPACTED_OVERLAP_MS * 2, 1);
        put_sst(store.as_ref(), future).await;
        state.compacted_entries().await.unwrap();
        let db = slatedb::Db::open("db", store.clone()).await.unwrap();
        db.put(b"a", b"v").await.unwrap();
        db.flush_with_options(FlushOptions {
            flush_type: FlushType::MemTable,
        })
        .await
        .unwrap();
        db.close().await.unwrap();
        let m = state.require_manifest(None).await.unwrap();
        let live = m.l0()[0].sst.id.value();
        let result = state.compacted_entries_for(Some(&m)).await.unwrap();
        assert_eq!(
            result.iter().map(|e| e.id).collect::<Vec<_>>(),
            [live, future]
        );
    }

    #[tokio::test]
    async fn sweep_preserves_concurrent_additions_regardless_of_store_clock() {
        let store = Arc::new(InMemory::new());
        let state = state_with(
            store.clone(),
            CompactedCache::new(Duration::from_secs(3600)),
        );
        let old = ulid_at(5_000, 1);
        let late = ulid_at(1_000, 2);
        put_sst(store.as_ref(), old).await;
        state.compacted_entries().await.unwrap();
        let before = state.compacted.inner.lock().await.snapshot.clone();
        // The background LIST missed this entry but an incremental LIST
        // saw it between the sweep's start and publication.
        state
            .compacted
            .inner
            .lock()
            .await
            .snapshot
            .add(vec![CompactedEntry {
                id: late,
                size_bytes: 1,
                last_modified: DateTime::UNIX_EPOCH,
            }]);
        delete_sst(store.as_ref(), old).await;
        state.clone().full_sweep(before, HashSet::new()).await;
        let result = state.compacted_entries().await.unwrap();
        assert_eq!(result.iter().map(|e| e.id).collect::<Vec<_>>(), [late]);
        let obs = state.gc_observer.lock().unwrap();
        assert_eq!(
            obs.events().map(|e| &e.id).collect::<Vec<_>>(),
            [&old.to_string()]
        );
    }

    #[tokio::test]
    async fn full_sweep_retains_still_absent_unresolved_ids_and_clears_found_ones() {
        let store = Arc::new(InMemory::new());
        let state = state_with(
            store.clone(),
            CompactedCache::new(Duration::from_secs(3600)),
        );
        let found = ulid_at(1_000, 1);
        let absent = ulid_at(1_000, 2);
        put_sst(store.as_ref(), found).await;
        let before = Snapshot::default();
        let unresolved = HashSet::from([found, absent]);
        state.clone().full_sweep(before, unresolved).await;
        let inner = state.compacted.inner.lock().await;
        assert_eq!(
            inner
                .snapshot
                .entries
                .iter()
                .map(|e| e.id)
                .collect::<Vec<_>>(),
            [found]
        );
        assert_eq!(inner.unresolved, HashSet::from([absent]));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn compacted_sweep_reconciles_deletions_and_records_event() {
        let store: Arc<dyn ObjectStore> = Arc::new(InMemory::new());
        let (u1, u2) = (ulid_at(1000, 1), ulid_at(2000, 2));
        put_sst(store.as_ref(), u1).await;
        put_sst(store.as_ref(), u2).await;
        // Sweeps are due immediately after the seeding call.
        let state = state_with(
            store.clone(),
            CompactedCache::with_schedule(Duration::ZERO, Duration::ZERO, 0),
        );
        state.compacted_entries().await.unwrap();
        delete_sst(store.as_ref(), u1).await;

        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let entries = state.compacted_entries().await.unwrap();
            if entries.len() == 1 {
                assert_eq!(entries[0].id, u2);
                break;
            }
            assert!(
                Instant::now() < deadline,
                "sweep never reconciled the deletion"
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let obs = state.gc_observer.lock().unwrap();
        assert!(obs
            .events()
            .any(|e| e.kind == GcKind::Compacted && e.id == u1.to_string()));
    }
}
