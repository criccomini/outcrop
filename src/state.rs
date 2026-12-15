use std::collections::{BTreeMap, HashMap, VecDeque};
use std::fmt::Display;
use std::hash::Hash;
use std::str::FromStr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use futures::TryStreamExt;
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
type Snapshot<Id> = Option<(DateTime<Utc>, HashMap<Id, (u64, DateTime<Utc>)>)>;

const GC_EVENT_CAP: usize = 500;
pub const MANIFEST_LIST_LIMIT: usize = 500;

/// Most often the full reconciling sweep of `compacted/` may run.
const FULL_SWEEP_FLOOR: Duration = Duration::from_secs(60);
/// A sweep that took T schedules the next no sooner than FACTOR × T, so
/// sweep overhead stays a small fraction of wall time on huge DBs.
const FULL_SWEEP_FACTOR: u32 = 20;

/// Incrementally maintained listing of `compacted/` — the one directory
/// that grows with DB size, so full LISTs of it must not happen per poll.
/// Refreshes after the first are a single offset LIST from the last-seen
/// ULID (new SSTs sort after existing ones); deletions are reconciled by
/// background full sweeps on the adaptive schedule above, during which
/// requests keep serving the current snapshot.
struct CompactedCache {
    ttl: Duration,
    full_floor: Duration,
    full_factor: u32,
    inner: tokio::sync::Mutex<CompactedInner>,
}

#[derive(Default)]
struct CompactedInner {
    entries: Arc<Vec<CompactedEntry>>,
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

/// Union of a sweep's results with snapshot entries written at/after `t0`:
/// a sweep that raced new writes must not make them vanish from the
/// snapshot (and then read as deletions) just because its LIST pages
/// predate them.
fn graft_recent(
    swept: Vec<CompactedEntry>,
    snapshot: &[CompactedEntry],
    t0: DateTime<Utc>,
) -> Vec<CompactedEntry> {
    let mut merged: BTreeMap<Ulid, CompactedEntry> = swept.into_iter().map(|e| (e.id, e)).collect();
    for e in snapshot {
        if e.last_modified >= t0 {
            merged.entry(e.id).or_insert_with(|| e.clone());
        }
    }
    merged.into_values().collect()
}

/// Observes object deletions by diffing consecutive listing refreshes.
/// SlateDB's GC leaves no record of what it deletes — objects simply
/// vanish from the store — so disappearance between two listings is the
/// only evidence there is. In-memory and per-process: observation starts
/// at the first listing and sweeps that happen while no dashboard is
/// running are never seen.
pub struct GcObserver {
    started_at: DateTime<Utc>,
    prev_compacted: Snapshot<Ulid>,
    prev_wal: Snapshot<u64>,
    prev_manifests: Snapshot<u64>,
    events: VecDeque<GcEventDto>,
}

impl GcObserver {
    fn new() -> Self {
        Self {
            started_at: Utc::now(),
            prev_compacted: None,
            prev_wal: None,
            prev_manifests: None,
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

/// What the latest cached manifest keeps alive, for classifying whether a
/// vanished object was still referenced (which would be an anomaly).
struct LatestRefs {
    manifest_id: u64,
    compacted: std::collections::HashSet<Ulid>,
    replay_after_wal_id: u64,
    checkpoint_manifests: std::collections::HashSet<u64>,
}

pub struct AppState {
    pub admin: Admin,
    pub sst_reader: SstReader,
    object_store: Arc<dyn ObjectStore>,
    root_path: Path,
    pub db_path: String,
    pub provider: String,
    latest_manifest: TtlCache<Option<Arc<VersionedManifest>>>,
    manifest_listing: TtlCache<Vec<ObjectEntry<u64>>>,
    wal_listing: TtlCache<Vec<ObjectEntry<u64>>>,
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

    /// Reference set from the latest *cached* manifest (no fetch); None
    /// when nothing is cached or a refresh holds the lock.
    fn peek_latest_refs(&self) -> Option<LatestRefs> {
        let cached = self.latest_manifest.peek()?;
        let m = cached.as_ref().as_ref()?;
        let compacted = m.all_sst_views().map(|view| view.sst.id.value()).collect();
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

    fn observe<Id: Copy + Eq + Hash + Display>(
        &self,
        kind: GcKind,
        entries: &[ObjectEntry<Id>],
        snapshot: fn(&mut GcObserver) -> &mut Snapshot<Id>,
        referenced: impl Fn(&LatestRefs, Id) -> bool,
    ) {
        let now = Utc::now();
        let current: HashMap<_, _> = entries
            .iter()
            .map(|e| (e.id, (e.size_bytes, e.last_modified)))
            .collect();
        let mut obs = self.gc_observer.lock().unwrap();
        if let Some((prev_at, prev)) = snapshot(&mut obs).take() {
            // Building the reference set walks the entire tree. Only pay
            // that cost when an object has actually disappeared.
            let mut refs = None;
            for (id, (size_bytes, written_at)) in prev {
                if current.contains_key(&id) {
                    continue;
                }
                let latest = refs.get_or_insert_with(|| self.peek_latest_refs());
                obs.push(GcEventDto {
                    kind,
                    id: match kind {
                        GcKind::Compacted => id.to_string(),
                        GcKind::Wal | GcKind::Manifest => format!("#{id}"),
                    },
                    size_bytes,
                    written_at,
                    // An incremental addition may be newer than the last sweep.
                    last_seen_at: prev_at.max(written_at),
                    missing_at: now,
                    referenced: latest.as_ref().map(|r| referenced(r, id)),
                });
            }
        }
        *snapshot(&mut obs) = Some((now, current));
    }

    /// Fold incrementally discovered SSTs into the observer's snapshot
    /// without diffing, so ones deleted again before the next reconciling
    /// sweep still surface as deletion events there.
    fn note_compacted_additions(&self, new: &[CompactedEntry]) {
        let mut obs = self.gc_observer.lock().unwrap();
        if let Some((_, prev)) = obs.prev_compacted.as_mut() {
            for e in new {
                prev.insert(e.id, (e.size_bytes, e.last_modified));
            }
        }
    }

    pub async fn latest_manifest(&self) -> Result<Option<Arc<VersionedManifest>>, ApiError> {
        let latest = self
            .latest_manifest
            .get_with(|| async {
                let manifest = self.admin.read_manifest(None).await?.map(Arc::new);
                if let Some(m) = &manifest {
                    self.manifest_by_id.put(m.id(), m.clone());
                }
                Ok::<_, ApiError>(manifest)
            })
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
        self.manifest_entries_since(None).await
    }

    /// Checkpoint availability must be evaluated against a listing that
    /// includes the manifest describing the checkpoints. Either cache can
    /// refresh first. If the LIST is ahead, use its newest immutable version.
    pub async fn manifest_snapshot(
        &self,
    ) -> Result<(Arc<VersionedManifest>, Arc<Vec<ObjectEntry<u64>>>), ApiError> {
        let m = self.require_manifest(None).await?;
        let entries = self.manifest_entries_since(Some(m.id())).await?;
        let manifest = match entries.last() {
            Some(last) if last.id == m.id() => m,
            Some(last) if last.id > m.id() => self.require_manifest(Some(last.id)).await?,
            _ => {
                return Err(ApiError::Internal(
                    "manifest listing is behind the latest manifest".into(),
                ))
            }
        };
        Ok((manifest, entries))
    }

    async fn manifest_entries_since(
        &self,
        min_id: Option<u64>,
    ) -> Result<Arc<Vec<ObjectEntry<u64>>>, ApiError> {
        self.manifest_listing
            .get_matching(
                |entries| min_id.is_none_or(|id| entries.last().is_some_and(|e| e.id >= id)),
                |_| async {
                    let entries = self.list_entries("manifest", ".manifest", None).await?;
                    self.observe(
                        GcKind::Manifest,
                        &entries,
                        |obs| &mut obs.prev_manifests,
                        |r, id| id == r.manifest_id || r.checkpoint_manifests.contains(&id),
                    );
                    Ok(entries)
                },
            )
            .await
    }

    pub async fn wal_entries(&self) -> Result<Arc<Vec<ObjectEntry<u64>>>, ApiError> {
        self.wal_listing
            .get_with(|| async {
                let entries = self.list_entries("wal", ".sst", None).await?;
                self.observe(
                    GcKind::Wal,
                    &entries,
                    |obs| &mut obs.prev_wal,
                    |r, id| id > r.replay_after_wal_id,
                );
                Ok(entries)
            })
            .await
    }

    fn replace_compacted(
        &self,
        inner: &mut CompactedInner,
        entries: Vec<CompactedEntry>,
        duration: Duration,
    ) {
        self.observe(
            GcKind::Compacted,
            &entries,
            |obs| &mut obs.prev_compacted,
            |r, id| r.compacted.contains(&id),
        );
        inner.entries = Arc::new(entries);
        inner.full_dur = duration;
        inner.full_at = Some(Instant::now());
        inner.fetched_at = inner.full_at;
    }

    /// Listing of compacted SSTs, ascending by ULID, served from the
    /// incrementally maintained snapshot (see [`CompactedCache`]). Note the
    /// staleness contract: additions appear within one TTL, deletions only
    /// at the next reconciling sweep.
    pub async fn compacted_entries(self: &Arc<Self>) -> Result<Arc<Vec<CompactedEntry>>, ApiError> {
        let mut inner = self.compacted.inner.lock().await;
        if inner
            .fetched_at
            .is_none_or(|at| at.elapsed() >= self.compacted.ttl)
        {
            if let Some(last) = inner.entries.last() {
                let offset = self
                    .root_path
                    .clone()
                    .join("compacted")
                    .join(format!("{}.sst", last.id));
                let new = self
                    .list_entries("compacted", ".sst", Some(&offset))
                    .await?;
                if !new.is_empty() {
                    self.note_compacted_additions(&new);
                    let merged = Arc::make_mut(&mut inner.entries);
                    merged.extend(new);
                    merged.sort_unstable_by_key(|e| e.id);
                    merged.dedup_by_key(|e| e.id);
                }
                inner.fetched_at = Some(Instant::now());
            } else {
                // Initial fetch or an empty snapshot: no offset, so this is a full sweep.
                let started = Instant::now();
                let entries = self.list_entries("compacted", ".sst", None).await?;
                self.replace_compacted(&mut inner, entries, started.elapsed());
            }
        }
        // Kick a background reconciling sweep when one is due; requests
        // keep serving the snapshot while it pages through the store.
        let interval = self
            .compacted
            .full_floor
            .max(inner.full_dur * self.compacted.full_factor);
        if !inner.sweeping && inner.full_at.is_some_and(|at| at.elapsed() >= interval) {
            inner.sweeping = true;
            let state = self.clone();
            tokio::spawn(async move { state.full_sweep().await });
        }
        Ok(inner.entries.clone())
    }

    async fn full_sweep(self: Arc<Self>) {
        // Entries created while the sweep's LIST pages stream in may be
        // missing from its result; the margin below is grafted back from
        // the snapshot so they cannot read as deletions.
        let t0 = Utc::now() - chrono::Duration::seconds(1);
        let started = Instant::now();
        let result = self.list_entries("compacted", ".sst", None).await;
        let dur = started.elapsed();
        let mut inner = self.compacted.inner.lock().await;
        inner.sweeping = false;
        match result {
            Ok(swept) => {
                let merged = graft_recent(swept, &inner.entries, t0);
                self.replace_compacted(&mut inner, merged, dur);
            }
            Err(e) => {
                tracing::warn!("compacted sweep at '{}' failed: {e}", self.db_path);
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
        if let Some(cached) = self.compactions_by_id.get(&id) {
            return Ok(Some(cached));
        }
        match self.admin.read_compactions(Some(id)).await? {
            Some(version) => {
                let dto = Arc::new(crate::convert::versioned_compactions_dto(&version));
                self.compactions_by_id.put(id, dto.clone());
                Ok(Some(dto))
            }
            None => Ok(None),
        }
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
        let mut out = Vec::new();
        for entry in entries[..upper].iter().rev().take_while(|e| e.id >= start) {
            // GC may run between LIST and GET. Never cache a miss.
            if let Some(dto) = self.compactions_version(entry.id).await? {
                out.push(dto);
            }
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
                let compactions = view
                    .compactions()
                    .map(crate::convert::versioned_compactions_dto);
                if let Some(dto) = &compactions {
                    self.compactions_by_id.put(dto.id, Arc::new(dto.clone()));
                }
                Ok::<_, ApiError>(CompactorStateDto {
                    manifest_id: view.manifest().id(),
                    compactions,
                })
            })
            .await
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

        state
            .admin
            .submit_compaction(CompactionSpec::new(vec![SourceId::SortedRun(3)], 3))
            .await
            .unwrap();
        let after = state.compactions(None, None, 2).await.unwrap();
        assert_eq!(after.len(), 2);
        assert_eq!(after[0].id, previous.id + 1);
        assert!(Arc::ptr_eq(previous, &after[1]));

        let bounded = state
            .compactions(Some(1), Some(after[0].id), 1)
            .await
            .unwrap();
        assert_eq!(bounded.len(), 1);
        assert!(Arc::ptr_eq(&bounded[0], &after[0]));
        store
            .delete(&Path::from(format!(
                "db/compactions/{:020}.compactions",
                previous.id
            )))
            .await
            .unwrap();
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
        // u3 arrived via the offset list; u1's deletion stays invisible
        // until a sweep — proof the refresh did not re-list the directory.
        assert_eq!(
            second.iter().map(|e| e.id).collect::<Vec<_>>(),
            vec![u1, u2, u3]
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn compacted_sweep_reconciles_deletions_and_records_event() {
        let store: Arc<dyn ObjectStore> = Arc::new(InMemory::new());
        let (u1, u2) = (ulid_at(1000, 1), ulid_at(2000, 2));
        put_sst(store.as_ref(), u1).await;
        put_sst(store.as_ref(), u2).await;
        // Sweeps due immediately after the seeding call. The deletion still
        // takes ~1s to surface: the sweep's recent-write graft keeps the
        // just-written u1 until it ages past the race margin.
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

    #[test]
    fn graft_recent_keeps_only_young_missing_entries() {
        let t0 = Utc::now();
        let entry = |ulid: Ulid, at: DateTime<Utc>| CompactedEntry {
            id: ulid,
            size_bytes: 1,
            last_modified: at,
        };
        let (u1, u2, u3) = (ulid_at(1, 1), ulid_at(2, 2), ulid_at(3, 3));
        let snapshot = vec![
            entry(u1, t0 - chrono::Duration::seconds(30)), // old, deleted
            entry(u2, t0 - chrono::Duration::seconds(20)), // still listed
            entry(u3, t0 + chrono::Duration::seconds(1)),  // young, raced
        ];
        let swept = vec![entry(u2, t0 - chrono::Duration::seconds(20))];
        let merged = graft_recent(swept, &snapshot, t0);
        assert_eq!(
            merged.iter().map(|e| e.id).collect::<Vec<_>>(),
            vec![u2, u3]
        );
    }
}
