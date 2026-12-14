//! Discovers databases across configured stores and lazily builds their cached state.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::Utc;

use crate::config::Store;
use crate::discovery::{discover, ScanLimits};
use crate::dto::{DbInfoDto, DbsDto};
use crate::error::ApiError;
use crate::state::AppState;

#[derive(Clone)]
pub struct ScanResult {
    pub listing: Arc<DbsDto>,
    /// False when any root failed and had to reuse its last known DBs.
    pub complete: bool,
    fetched_at: Instant,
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

pub struct Registry {
    stores: Vec<Store>,
    limits: ScanLimits,
    scan_ttl: Duration,
    /// TTL for each DB's mutable-state caches (AppState).
    cache_ttl: Duration,
    /// Mutex held across the scan so concurrent callers share one walk,
    /// mirroring `TtlCache`.
    scan: tokio::sync::Mutex<Option<ScanResult>>,
    /// Every discovered ID has a slot. Its caches are allocated on first use.
    dbs: std::sync::Mutex<HashMap<String, Option<Arc<AppState>>>>,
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
            scan: tokio::sync::Mutex::new(None),
            dbs: std::sync::Mutex::new(HashMap::new()),
        }
    }

    pub fn store_count(&self) -> usize {
        self.stores.len()
    }

    /// Latest scan without triggering one (for /api/health).
    pub fn peek_db_count(&self) -> Option<usize> {
        self.scan
            .try_lock()
            .ok()
            .and_then(|g| g.as_ref().map(|scan| scan.listing.dbs.len()))
    }

    /// Discovers DBs across every store root, cached for `scan_ttl`. A
    /// (store, root) whose walk fails is logged and keeps the previous
    /// scan's DBs, so one bad store can't blank out the whole fleet and a
    /// transient LIST error can't 404 a store's live DBs for a scan_ttl.
    pub async fn scan(&self, force: bool) -> ScanResult {
        let mut guard = self.scan.lock().await;
        if !force {
            if let Some(scan) = guard
                .as_ref()
                .filter(|scan| scan.fetched_at.elapsed() < self.scan_ttl)
            {
                return scan.clone();
            }
        }
        let prev = guard.as_ref().map_or(&[][..], |s| s.listing.dbs.as_slice());
        let mut complete = true;
        let mut found = Vec::new();
        for store in &self.stores {
            for root in &store.roots {
                match discover(store.object_store.as_ref(), root, &self.limits).await {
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
        }
        found.sort_by(|a, b| a.id.cmp(&b.id));
        found.dedup_by(|a, b| a.id == b.id);

        // Carry caches across scans only for DBs that still exist. An old
        // metrics scrape must never recreate a removed DB's cache.
        {
            let mut states = self.dbs.lock().unwrap();
            *states = found
                .iter()
                .map(|db| {
                    let state = states.remove(&db.id).flatten();
                    (db.id.clone(), state)
                })
                .collect();
        }

        let result = ScanResult {
            listing: Arc::new(DbsDto {
                scanned_at: Utc::now(),
                dbs: found,
            }),
            complete,
            fetched_at: Instant::now(),
        };
        *guard = Some(result.clone());
        result
    }

    /// Only ids in the current scan resolve. DB paths may contain slashes.
    pub async fn resolve(&self, id: &str) -> Result<Arc<AppState>, ApiError> {
        self.scan(false).await;
        self.state_for(id)
            .ok_or_else(|| ApiError::NotFound(format!("no such database: {id}")))
    }

    /// Resolve against an existing scan without another store walk.
    pub fn state_for(&self, id: &str) -> Option<Arc<AppState>> {
        let mut states = self.dbs.lock().unwrap();
        let slot = states.get_mut(id)?;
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
    use std::sync::atomic::{AtomicBool, Ordering};

    use futures::stream::BoxStream;
    use slatedb::object_store::memory::InMemory;
    use slatedb::object_store::path::Path;
    use slatedb::object_store::{
        self, CopyOptions, GetOptions, GetResult, ListResult, MultipartUpload, ObjectMeta,
        ObjectStore, ObjectStoreExt, PutMultipartOptions, PutOptions, PutPayload, PutResult,
    };

    /// InMemory wrapper whose delimiter LISTs (what discovery walks) can be
    /// made to fail, simulating a store outage.
    #[derive(Debug, Default)]
    struct FlakyStore {
        inner: InMemory,
        fail_lists: AtomicBool,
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

    fn registry_over(store: Arc<dyn ObjectStore>) -> Registry {
        Registry::new(
            vec![Store {
                name: "mem".into(),
                provider: "memory".into(),
                object_store: store,
                roots: vec![String::new()],
            }],
            ScanLimits::default(),
            Duration::from_secs(60),
            Duration::from_secs(5),
        )
    }

    async fn registry_with_one_db() -> Registry {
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
