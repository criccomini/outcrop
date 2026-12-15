//! Discovers databases across configured stores and lazily builds their cached state.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::Utc;
use futures::{stream, StreamExt};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

use crate::config::Store;
use crate::discovery::{discover, ScanLimits};
use crate::dto::{DbInfoDto, DbsDto};
use crate::error::ApiError;
use crate::state::AppState;

const CONCURRENT_ROOTS: usize = 8;
const RESCAN_COOLDOWN: Duration = Duration::from_secs(10);

#[derive(Clone)]
pub struct ScanResult {
    pub listing: Arc<DbsDto>,
    /// False when any root failed and had to reuse its last known DBs.
    pub complete: bool,
    fetched_at: Instant,
    forced: bool,
}

/// Whether DB `path` lies under discovery root `root` (both
/// store-relative, '/'-separated, no trailing slashes).
fn under_root(path: &str, root: &str) -> bool {
    root.is_empty()
        || path == root
        || path
            .strip_prefix(root)
            .is_some_and(|rest| rest.starts_with('/'))
}

#[derive(Default)]
struct Snapshot {
    latest: Option<ScanResult>,
    /// Every discovered ID has a slot. Its caches are allocated on first use.
    dbs: HashMap<String, Option<Arc<AppState>>>,
}

pub struct Registry {
    stores: Vec<Store>,
    limits: ScanLimits,
    scan_ttl: Duration,
    /// TTL for each DB's mutable-state caches (AppState).
    cache_ttl: Duration,
    /// Publish the listing and corresponding cache slots together. Readers
    /// never wait on object storage while holding this lock.
    snapshot: Mutex<Snapshot>,
    /// Only discovery workers and callers needing fresh results take this lock.
    walking: Arc<AsyncMutex<()>>,
}

impl Registry {
    pub fn new(
        stores: Vec<Store>,
        limits: ScanLimits,
        scan_ttl: Duration,
        cache_ttl: Duration,
    ) -> Self {
        Self {
            stores,
            limits,
            scan_ttl,
            cache_ttl,
            snapshot: Mutex::default(),
            walking: Arc::default(),
        }
    }

    pub fn store_count(&self) -> usize {
        self.stores.len()
    }

    /// Latest scan without triggering one (for /api/health).
    pub fn peek_db_count(&self) -> Option<usize> {
        self.latest().map(|scan| scan.listing.dbs.len())
    }

    fn latest(&self) -> Option<ScanResult> {
        self.snapshot.lock().unwrap().latest.clone()
    }

    /// Serve the cached discovery result when available, starting a single
    /// background refresh if its TTL has expired. Blocks only on the initial
    /// walk (no cached result yet) or when `force` is true. Manual rescans
    /// join any walk already in progress and share a cooldown.
    pub async fn scan(self: &Arc<Self>, force: bool) -> ScanResult {
        if !force {
            if let Some(scan) = self.latest() {
                if scan.fetched_at.elapsed() >= self.scan_ttl {
                    self.maybe_refresh_in_background();
                }
                return scan;
            }
        }
        self.await_scan(force).await
    }

    async fn await_scan(self: &Arc<Self>, force: bool) -> ScanResult {
        let requested = Instant::now();
        if !force {
            if let Some(scan) = self
                .latest()
                .filter(|s| s.fetched_at.elapsed() < self.scan_ttl)
            {
                return scan;
            }
        }
        let guard = self.walking.clone().lock_owned().await;
        if let Some(scan) = self.latest() {
            if scan.fetched_at >= requested
                || (!force && scan.fetched_at.elapsed() < self.scan_ttl)
                || (force && scan.forced && scan.fetched_at.elapsed() < RESCAN_COOLDOWN)
            {
                return scan;
            }
        }
        self.start_scan(guard, force)
            .await
            .expect("discovery task failed")
    }

    fn maybe_refresh_in_background(self: &Arc<Self>) {
        if let Ok(guard) = self.walking.clone().try_lock_owned() {
            if self
                .latest()
                .is_some_and(|s| s.fetched_at.elapsed() >= self.scan_ttl)
            {
                self.start_scan(guard, false);
            }
        }
    }

    /// A dropped HTTP request must not cancel the walk and let the next
    /// caller start another one from scratch.
    fn start_scan(
        self: &Arc<Self>,
        guard: OwnedMutexGuard<()>,
        force: bool,
    ) -> tokio::task::JoinHandle<ScanResult> {
        let registry = self.clone();
        tokio::spawn(async move {
            let _guard = guard;
            registry.refresh(force).await
        })
    }

    /// Walk independent roots concurrently with bounded LIST fanout. A
    /// failed root keeps its previous DBs and their caches.
    async fn refresh(&self, force: bool) -> ScanResult {
        let previous = self.latest();
        let prev = previous
            .as_ref()
            .map_or(&[][..], |s| s.listing.dbs.as_slice());
        let mut complete = true;
        let mut found = Vec::new();
        let mut roots = Vec::new();
        for store in &self.stores {
            for root in &store.roots {
                roots.push(async move {
                    let result = discover(store.object_store.as_ref(), root, &self.limits).await;
                    (store, root, result)
                });
            }
        }
        let mut walks = stream::iter(roots).buffer_unordered(CONCURRENT_ROOTS);
        while let Some((store, root, result)) = walks.next().await {
            match result {
                Ok(paths) => found.extend(paths.into_iter().map(|path| DbInfoDto {
                    id: format!("{}:{}", store.name, path),
                    store: store.name.clone(),
                    path,
                })),
                Err(e) => {
                    complete = false;
                    tracing::warn!(
                        store = store.name,
                        root,
                        "discovery failed, keeping previously found DBs: {e}"
                    );
                    let root = root.trim_matches('/');
                    found.extend(
                        prev.iter()
                            .filter(|d| d.store == store.name && under_root(&d.path, root))
                            .cloned(),
                    );
                }
            }
        }
        found.sort_by(|a, b| a.id.cmp(&b.id));
        found.dedup_by(|a, b| a.id == b.id);

        // Carry caches across scans only for DBs that still exist. An old
        // metrics scrape must never recreate a removed DB's cache.
        let mut snapshot = self.snapshot.lock().unwrap();
        snapshot.dbs = found
            .iter()
            .map(|db| {
                let state = snapshot.dbs.remove(&db.id).flatten();
                (db.id.clone(), state)
            })
            .collect();

        let result = ScanResult {
            listing: Arc::new(DbsDto {
                scanned_at: Utc::now(),
                dbs: found,
            }),
            complete,
            fetched_at: Instant::now(),
            forced: force,
        };
        snapshot.latest = Some(result.clone());
        result
    }

    /// Known DBs stay available during discovery, even on the first request
    /// after expiry. For an unknown ID, await a due scan before returning 404.
    pub async fn resolve(self: &Arc<Self>, id: &str) -> Result<Arc<AppState>, ApiError> {
        if let Some(state) = self.state_for(id) {
            self.maybe_refresh_in_background();
            return Ok(state);
        }
        self.await_scan(false).await;
        self.state_for(id)
            .ok_or_else(|| ApiError::NotFound(format!("no such database: {id}")))
    }

    /// Resolve against an existing scan without another store walk.
    pub fn state_for(&self, id: &str) -> Option<Arc<AppState>> {
        let mut snapshot = self.snapshot.lock().unwrap();
        let slot = snapshot.dbs.get_mut(id)?;
        let state = slot.get_or_insert_with(|| {
            let (name, path) = id.split_once(':').expect("scan builds store:path ids");
            let store = self
                .stores
                .iter()
                .find(|s| s.name == name)
                .expect("scan only yields configured stores");
            Arc::new(AppState::new(
                path.to_owned(),
                store.provider.clone(),
                store.object_store.clone(),
                self.cache_ttl,
            ))
        });
        Some(state.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    use futures::stream::BoxStream;
    use slatedb::object_store::memory::InMemory;
    use slatedb::object_store::path::Path;
    use slatedb::object_store::{
        self, CopyOptions, GetOptions, GetResult, ListResult, MultipartUpload, ObjectMeta,
        ObjectStore, ObjectStoreExt, PutMultipartOptions, PutOptions, PutPayload, PutResult,
    };
    use tokio::sync::Notify;
    use tokio::time::timeout;

    /// InMemory wrapper whose delimiter LISTs (what discovery walks) can be
    /// made to fail, simulating a store outage.
    #[derive(Debug, Default)]
    struct FlakyStore {
        inner: InMemory,
        fail_lists: AtomicBool,
        walks: AtomicUsize,
        hold: AtomicBool,
        started: Notify,
        resume: Notify,
    }

    impl std::fmt::Display for FlakyStore {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(f, "FlakyStore")
        }
    }

    #[async_trait::async_trait]
    impl ObjectStore for FlakyStore {
        async fn put_opts(
            &self,
            location: &Path,
            payload: PutPayload,
            opts: PutOptions,
        ) -> object_store::Result<PutResult> {
            self.inner.put_opts(location, payload, opts).await
        }
        async fn put_multipart_opts(
            &self,
            location: &Path,
            opts: PutMultipartOptions,
        ) -> object_store::Result<Box<dyn MultipartUpload>> {
            self.inner.put_multipart_opts(location, opts).await
        }
        async fn get_opts(
            &self,
            location: &Path,
            options: GetOptions,
        ) -> object_store::Result<GetResult> {
            self.inner.get_opts(location, options).await
        }
        fn delete_stream(
            &self,
            locations: BoxStream<'static, object_store::Result<Path>>,
        ) -> BoxStream<'static, object_store::Result<Path>> {
            self.inner.delete_stream(locations)
        }
        fn list(
            &self,
            prefix: Option<&Path>,
        ) -> BoxStream<'static, object_store::Result<ObjectMeta>> {
            self.inner.list(prefix)
        }
        async fn list_with_delimiter(
            &self,
            prefix: Option<&Path>,
        ) -> object_store::Result<ListResult> {
            if prefix.is_none() {
                self.walks.fetch_add(1, Ordering::Relaxed);
                if self.hold.load(Ordering::Relaxed) {
                    self.started.notify_one();
                    self.resume.notified().await;
                }
            }
            if self.fail_lists.load(Ordering::Relaxed) {
                return Err(object_store::Error::Generic {
                    store: "flaky",
                    source: "simulated outage".into(),
                });
            }
            self.inner.list_with_delimiter(prefix).await
        }
        async fn copy_opts(
            &self,
            from: &Path,
            to: &Path,
            options: CopyOptions,
        ) -> object_store::Result<()> {
            self.inner.copy_opts(from, to, options).await
        }
    }

    const DEMO_MANIFEST: &str = "demo/manifest/00000000000000000001.manifest";

    fn elapse(registry: &Registry, duration: Duration) {
        let mut snapshot = registry.snapshot.lock().unwrap();
        snapshot.latest.as_mut().unwrap().fetched_at -= duration;
    }

    fn registry_over(store: Arc<dyn ObjectStore>) -> Arc<Registry> {
        Arc::new(Registry::new(
            vec![Store {
                name: "mem".into(),
                provider: "memory".into(),
                object_store: store,
                roots: vec![String::new()],
            }],
            ScanLimits::default(),
            Duration::from_secs(60),
            Duration::from_secs(5),
        ))
    }

    async fn registry_with_one_db() -> Arc<Registry> {
        let store = InMemory::new();
        store
            .put(
                &Path::from(DEMO_MANIFEST),
                slatedb::bytes::Bytes::from_static(b"x").into(),
            )
            .await
            .unwrap();
        registry_over(Arc::new(store))
    }

    #[tokio::test]
    async fn expired_db_resolves_while_one_background_scan_runs() {
        let store = Arc::new(FlakyStore::default());
        store
            .put(&Path::from(DEMO_MANIFEST), "x".into())
            .await
            .unwrap();
        let registry = registry_over(store.clone());
        let cached = registry.resolve("mem:demo").await.unwrap();
        store.hold.store(true, Ordering::Relaxed);
        elapse(&registry, registry.scan_ttl);
        store.delete(&Path::from(DEMO_MANIFEST)).await.unwrap();

        // The first request starts discovery. It, subsequent resolves, and
        // non-forced scans (/api/dbs, /metrics) must all see the previous
        // snapshot immediately while the LIST is blocked.
        for _ in 0..2 {
            let db = timeout(Duration::from_secs(1), registry.resolve("mem:demo"))
                .await
                .unwrap()
                .unwrap();
            assert!(Arc::ptr_eq(&db, &cached));
        }
        let cached_listing = timeout(Duration::from_secs(1), registry.scan(false))
            .await
            .unwrap();
        assert_eq!(cached_listing.listing.dbs.len(), 1);
        timeout(Duration::from_secs(1), store.started.notified())
            .await
            .unwrap();
        assert_eq!(registry.peek_db_count(), Some(1));

        let mut manual = Box::pin(registry.scan(true));
        assert!(futures::poll!(&mut manual).is_pending());
        store.hold.store(false, Ordering::Relaxed);
        store.resume.notify_one();
        assert!(manual.await.listing.dbs.is_empty());
        assert!(registry.state_for("mem:demo").is_none());
        assert_eq!(store.walks.load(Ordering::Relaxed), 2);
    }

    #[tokio::test]
    async fn non_forced_scan_triggers_background_refresh_and_unknown_resolve_awaits_it() {
        let store = Arc::new(FlakyStore::default());
        store
            .put(&Path::from(DEMO_MANIFEST), "x".into())
            .await
            .unwrap();
        let registry = registry_over(store.clone());
        let first = registry.scan(false).await;
        assert_eq!(first.listing.dbs.len(), 1);

        let added = "demo2/manifest/00000000000000000001.manifest";
        store.put(&Path::from(added), "x".into()).await.unwrap();
        store.hold.store(true, Ordering::Relaxed);
        elapse(&registry, registry.scan_ttl);

        // Non-forced scan serves stale-while-revalidate immediately.
        let stale = timeout(Duration::from_secs(1), registry.scan(false))
            .await
            .unwrap();
        assert_eq!(stale.listing.dbs.len(), 1);
        timeout(Duration::from_secs(1), store.started.notified())
            .await
            .unwrap();

        // Resolving an unknown DB waits for the in-flight scan and finds it.
        let mut lookup = Box::pin(registry.resolve("mem:demo2"));
        assert!(futures::poll!(&mut lookup).is_pending());
        store.hold.store(false, Ordering::Relaxed);
        store.resume.notify_one();
        assert!(lookup.await.is_ok());
        assert_eq!(registry.scan(false).await.listing.dbs.len(), 2);
        assert_eq!(store.walks.load(Ordering::Relaxed), 2);
    }

    #[tokio::test]
    async fn manual_scans_survive_disconnects_and_share_a_cooldown() {
        let store = Arc::new(FlakyStore::default());
        let registry = registry_over(store.clone());
        registry.scan(false).await;
        store.hold.store(true, Ordering::Relaxed);
        let mut first = Box::pin(registry.scan(true));
        assert!(futures::poll!(&mut first).is_pending());
        timeout(Duration::from_secs(1), store.started.notified())
            .await
            .unwrap();
        let mut second = Box::pin(registry.scan(true));
        assert!(futures::poll!(&mut second).is_pending());
        drop(first);
        store.hold.store(false, Ordering::Relaxed);
        store.resume.notify_one();
        let joined = second.await;
        let repeated = registry.scan(true).await;
        assert!(Arc::ptr_eq(&joined.listing, &repeated.listing));
        assert_eq!(store.walks.load(Ordering::Relaxed), 2);
        elapse(&registry, RESCAN_COOLDOWN);
        registry.scan(true).await;
        assert_eq!(store.walks.load(Ordering::Relaxed), 3);
    }

    #[tokio::test]
    async fn timed_out_root_keeps_its_dbs_as_other_roots_refresh() {
        let slow = Arc::new(FlakyStore::default());
        slow.put(&Path::from(DEMO_MANIFEST), "x".into())
            .await
            .unwrap();
        let healthy = Arc::new(FlakyStore::default());
        let mut registry = registry_over(slow.clone());
        let config = Arc::get_mut(&mut registry).unwrap();
        config.limits.root_timeout = Duration::from_millis(100);
        config.stores.push(Store {
            name: "other".into(),
            provider: "memory".into(),
            object_store: healthy.clone(),
            roots: vec![String::new()],
        });
        let cached = registry.resolve("mem:demo").await.unwrap();
        healthy
            .put(&Path::from(DEMO_MANIFEST), "x".into())
            .await
            .unwrap();
        slow.hold.store(true, Ordering::Relaxed);
        let scan = timeout(Duration::from_secs(1), registry.scan(true))
            .await
            .unwrap();
        assert!(!scan.complete);
        assert_eq!(scan.listing.dbs.len(), 2);
        assert!(registry.state_for("other:demo").is_some());
        assert!(Arc::ptr_eq(
            &registry.state_for("mem:demo").unwrap(),
            &cached
        ));
    }

    #[tokio::test]
    async fn scan_finds_and_ids_dbs() {
        let registry = registry_with_one_db().await;
        let scan = registry.scan(false).await;
        assert!(scan.complete);
        let dbs = &scan.listing.dbs;
        assert_eq!(dbs.len(), 1);
        assert_eq!(dbs[0].id, "mem:demo");
        assert_eq!(dbs[0].store, "mem");
        assert_eq!(dbs[0].path, "demo");
        assert_eq!(registry.peek_db_count(), Some(1));
    }

    #[tokio::test]
    async fn failed_discovery_keeps_previous_dbs() {
        let store = Arc::new(FlakyStore::default());
        store
            .put(
                &Path::from(DEMO_MANIFEST),
                slatedb::bytes::Bytes::from_static(b"x").into(),
            )
            .await
            .unwrap();
        let registry = registry_over(store.clone());
        let scan = registry.scan(false).await;
        assert!(scan.complete);
        assert_eq!(scan.listing.dbs.len(), 1);
        let previous = registry.resolve("mem:demo").await.unwrap();

        // Outage: a forced scan must not blank out the known DBs, and they
        // must keep resolving.
        store.fail_lists.store(true, Ordering::Relaxed);
        let scan = registry.scan(true).await;
        assert!(!scan.complete);
        assert_eq!(scan.listing.dbs.len(), 1);
        assert_eq!(scan.listing.dbs[0].id, "mem:demo");
        let cached = registry.resolve("mem:demo").await.unwrap();
        assert!(Arc::ptr_eq(&previous, &cached));

        // Recovery: a real deletion is still observed by the next walk.
        store.fail_lists.store(false, Ordering::Relaxed);
        store.delete(&Path::from(DEMO_MANIFEST)).await.unwrap();
        elapse(&registry, RESCAN_COOLDOWN);
        let scan = registry.scan(true).await;
        assert!(scan.complete);
        assert!(scan.listing.dbs.is_empty());
    }

    #[tokio::test]
    async fn recreated_db_gets_a_fresh_state() {
        let store = Arc::new(InMemory::new());
        store
            .put(
                &Path::from(DEMO_MANIFEST),
                slatedb::bytes::Bytes::from_static(b"x").into(),
            )
            .await
            .unwrap();
        let registry = registry_over(store.clone());
        let old = registry.resolve("mem:demo").await.unwrap();

        // DB deleted: the next scan must evict its state.
        store.delete(&Path::from(DEMO_MANIFEST)).await.unwrap();
        registry.scan(true).await;
        assert!(registry.state_for("mem:demo").is_none());
        assert!(registry.resolve("mem:demo").await.is_err());

        // Recreated at the same path: must not see the old AppState (its
        // manifest-id-keyed caches belong to the deleted DB).
        store
            .put(
                &Path::from(DEMO_MANIFEST),
                slatedb::bytes::Bytes::from_static(b"y").into(),
            )
            .await
            .unwrap();
        elapse(&registry, RESCAN_COOLDOWN);
        registry.scan(true).await;
        let new = registry.resolve("mem:demo").await.unwrap();
        assert!(!Arc::ptr_eq(&old, &new));
    }

    #[test]
    fn under_root_matches_whole_segments_only() {
        assert!(under_root("teams/a/db1", ""));
        assert!(under_root("teams/a/db1", "teams"));
        assert!(under_root("teams", "teams"));
        assert!(!under_root("teams2/db", "teams"));
        assert!(!under_root("team", "teams"));
    }

    #[tokio::test]
    async fn resolve_caches_state_and_rejects_unknown_ids() {
        let registry = registry_with_one_db().await;
        let a = registry.resolve("mem:demo").await.unwrap();
        let b = registry.resolve("mem:demo").await.unwrap();
        assert!(Arc::ptr_eq(&a, &b));
        assert!(registry.resolve("mem:nope").await.is_err());
        assert!(registry.resolve("other:demo").await.is_err());
    }
}
