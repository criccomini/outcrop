use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::Json;
use serde::Deserialize;
use slatedb::manifest::{SortedRun, SsTableView, VersionedManifest};
use ulid::Ulid;

use crate::dto::{
    SearchCheckpointHitDto, SearchCompactionHitDto, SearchDto, SearchManifestHitDto, SearchRole,
    SearchSstHitDto, SearchSstObjectDto,
};
use crate::error::ApiError;
use crate::registry::Registry;
use crate::routes::{
    ssts::{sst_owner, SstOwner},
    DbPathParam, DbState,
};

/// Newest manifests scanned per search; each cold manifest is one GET
/// (warmed via the immutable LRU afterwards).
const MANIFEST_SCAN_LIMIT: usize = 80;
/// Manifest hits returned before truncating.
const MANIFEST_HIT_LIMIT: usize = 20;
/// Recent .compactions versions swept.
const COMPACTIONS_SCAN_LIMIT: u64 = 30;
const FRAGMENT_LIMIT: usize = 20;

#[derive(Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct SearchParams {
    /// A full ULID or UUID, or at least two characters from an ID.
    q: String,
    /// Scope ID fragments to this manifest (default: latest).
    manifest_id: Option<u64>,
    /// Prefer this segment among equally good matches.
    segment: Option<usize>,
}

fn match_rank(id: &str, needle: &str) -> u8 {
    if id.ends_with(needle) {
        0
    } else if id.starts_with(needle) {
        1
    } else if id.contains(needle) {
        2
    } else {
        3
    }
}

/// Search the cached manifest directly, including histogram-only levels. Never
/// list the bucket, read individual SSTs or scan history for each keystroke.
fn fragment_matches(
    m: &VersionedManifest,
    needle: &str,
    preferred: Option<usize>,
) -> Vec<SearchSstHitDto> {
    let root = (None, m.l0(), m.compacted());
    let segments = m
        .segments()
        .iter()
        .enumerate()
        .map(|(i, seg)| (Some(i), seg.l0(), seg.compacted()));
    let mut best = Vec::new();
    let mut buf = [0; 26];
    for (segment, l0, runs) in std::iter::once(root).chain(segments) {
        let sorted = runs
            .iter()
            .flat_map(|r| r.sst_views().iter().map(move |v| (Some(r.id), v)));
        for (run, view) in l0.iter().map(|v| (None, v)).chain(sorted) {
            let id = view.sst.id.value();
            let file_rank = match_rank(id.array_to_str(&mut buf), needle);
            let view_rank = if view.id == id {
                file_rank
            } else {
                match_rank(view.id.array_to_str(&mut buf), needle)
            };
            let rank = file_rank.min(view_rank);
            if rank == 3 {
                continue;
            }
            // Keep only the best location per file, and only a bounded set
            // of candidates even for a prefix shared by the entire database.
            let score = (rank, segment != preferred, view_rank < file_rank);
            let pos = best.partition_point(|(s, _, _)| *s <= score);
            if pos >= FRAGMENT_LIMIT {
                continue;
            }
            if let Some(old) = best.iter().position(|(_, found, _)| *found == id) {
                if old < pos {
                    continue;
                }
                best.remove(old);
            }
            let hit = SearchSstHitDto {
                ulid: id.to_string(),
                view_id: (view_rank < file_rank).then(|| view.id.to_string()),
                level: run.map_or_else(|| "L0".into(), |id| format!("SR {id}")),
                segment,
                prefix: segment.map(|i| crate::convert::key_dto(m.segments()[i].prefix())),
                est_bytes: view.estimate_size(),
            };
            best.insert(pos, (score, id, hit));
            best.truncate(FRAGMENT_LIMIT);
        }
    }
    best.into_iter().map(|(_, _, hit)| hit).collect()
}

fn scan_views<'a>(
    label: &str,
    l0: impl Iterator<Item = &'a SsTableView>,
    runs: &[SortedRun],
    ulid: &Ulid,
    places: &mut Vec<String>,
) {
    // Preserve discovery order while collapsing split views of one file.
    let mut record = |place| {
        if !places.contains(&place) {
            places.push(place);
        }
    };
    let sep = if label.is_empty() { "" } else { " " };
    for view in l0 {
        if view.sst.id.value() == *ulid {
            record(format!("SST in{sep}{label} L0"));
        }
        if view.id == *ulid {
            record(format!("view id in{sep}{label} L0"));
        }
    }
    for run in runs {
        for view in run.sst_views() {
            if view.sst.id.value() == *ulid {
                record(format!("SST in{sep}{label} SR {}", run.id));
            }
            if view.id == *ulid {
                record(format!("view id in{sep}{label} SR {}", run.id));
            }
        }
    }
}

fn manifest_places(m: &VersionedManifest, ulid: &Ulid) -> Vec<String> {
    let mut places = Vec::new();
    scan_views("", m.l0().iter(), m.compacted(), ulid, &mut places);
    for seg in m.segments() {
        let label = format!("segment {}", String::from_utf8_lossy(seg.prefix()));
        scan_views(&label, seg.l0().iter(), seg.compacted(), ulid, &mut places);
    }
    places
}

/// ID fragments match SSTs, views and checkpoints in one manifest.
/// A full ID searches across the DB: the SST object itself, manifests whose trees
/// reference it (as an SST id or an L0 view id), compactor jobs (by job id
/// or output SST), and — when the query parses as a UUID — checkpoints.
#[utoipa::path(get, path = "/api/dbs/{db}/search", tag = "search", params(crate::routes::DbPathParam, SearchParams), responses(
    (status = 200, description = "Matches across manifests, checkpoints, SSTs and compactions", body = SearchDto),
    (status = 400, description = "Invalid ID or fragment", body = crate::dto::ErrorDto),
    (status = 404, description = "Unknown database or missing resource", body = crate::dto::ErrorDto),
))]
pub async fn search(
    DbState(state): DbState,
    State(registry): State<Arc<Registry>>,
    Path(DbPathParam { db }): Path<DbPathParam>,
    Query(params): Query<SearchParams>,
) -> Result<Json<SearchDto>, ApiError> {
    let query = params.q.trim().to_string();
    let ulid = Ulid::from_string(&query).ok();
    let uuid = uuid::Uuid::parse_str(&query).ok();
    let mut out = SearchDto {
        query: query.clone(),
        manifest_id: None,
        sst_matches: Vec::new(),
        sst_object: None,
        manifests: Vec::new(),
        manifests_scanned: 0,
        manifests_total: 0,
        compactions: Vec::new(),
        checkpoints: Vec::new(),
    };

    if ulid.is_none() && uuid.is_none() {
        if !(2..36).contains(&query.len())
            || !query
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Err(ApiError::BadRequest(
                "Expected a ULID, UUID or ID fragment of at least two characters".into(),
            ));
        }
        let m = state.require_manifest(params.manifest_id).await?;
        out.manifest_id = Some(m.id());
        if query.len() < 26 && !query.contains('-') {
            out.sst_matches = fragment_matches(&m, &query.to_ascii_uppercase(), params.segment);
        }
        let needle = query.to_ascii_lowercase();
        out.checkpoints = m
            .checkpoints()
            .iter()
            .filter(|c| c.id.to_string().contains(&needle))
            .take(FRAGMENT_LIMIT)
            .map(|c| SearchCheckpointHitDto {
                id: c.id.to_string(),
                name: c.name.clone(),
                manifest_id: c.manifest_id,
            })
            .collect();
        return Ok(Json(out));
    }

    if let Some(ulid) = ulid {
        // One HEAD on the physical owner avoids listing its whole compacted/
        // directory and sees late uploads even before the next sweep.
        if let SstOwner::Found(owner) = sst_owner(&registry, &db, state.clone(), ulid).await? {
            out.sst_object = owner
                .compacted_metadata(ulid)
                .await?
                .map(|meta| SearchSstObjectDto {
                    location: meta.location.to_string(),
                    size_bytes: meta.size,
                    last_modified: meta.last_modified,
                });
        }

        // Manifests referencing it, newest first.
        let entries = state.manifest_entries().await?;
        out.manifests_total = entries.len();
        for entry in entries.iter().rev().take(MANIFEST_SCAN_LIMIT) {
            out.manifests_scanned += 1;
            let Some(m) = state.manifest_by_id(entry.id).await? else {
                continue;
            };
            let places = manifest_places(&m, &ulid);
            if !places.is_empty() {
                out.manifests.push(SearchManifestHitDto {
                    id: entry.id,
                    places,
                });
                if out.manifests.len() >= MANIFEST_HIT_LIMIT {
                    break;
                }
            }
        }

        // Compactor jobs, newest version first; one hit per (job, role).
        let ulid = ulid.to_string();
        for vc in state
            .compactions(None, None, COMPACTIONS_SCAN_LIMIT)
            .await?
        {
            for c in &vc.compactions {
                let mut push = |role| {
                    if !out
                        .compactions
                        .iter()
                        .any(|h| h.job_id == c.id && h.role == role)
                    {
                        out.compactions.push(SearchCompactionHitDto {
                            version: vc.id,
                            job_id: c.id.clone(),
                            role,
                        });
                    }
                };
                if c.id == ulid {
                    push(SearchRole::Job);
                }
                if c.output_ssts
                    .iter()
                    .chain(c.subcompactions.iter().flat_map(|s| &s.output_ssts))
                    .any(|h| h.ulid == ulid)
                {
                    push(SearchRole::Output);
                }
            }
        }
    }

    if let Some(uuid) = uuid {
        if let Some(m) = state.latest_manifest().await? {
            for c in m.checkpoints() {
                if c.id == uuid {
                    out.checkpoints.push(SearchCheckpointHitDto {
                        id: c.id.to_string(),
                        name: c.name.clone(),
                        manifest_id: c.manifest_id,
                    });
                }
            }
        }
    }

    Ok(Json(out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Store;
    use crate::discovery::ScanLimits;
    use crate::routes::ssts;
    use slatedb::admin::{AdminBuilder, CloneSourceSpec};
    use slatedb::config::{FlushOptions, FlushType};
    use slatedb::object_store::memory::InMemory;
    use slatedb::object_store::{path::Path as ObjectPath, ObjectStoreExt};
    use std::time::Duration;

    async fn seed_sst(store: Arc<InMemory>, path: &str) -> SsTableView {
        let db = slatedb::Db::open(path, store.clone()).await.unwrap();
        db.put(b"a", b"1").await.unwrap();
        db.flush_with_options(FlushOptions {
            flush_type: FlushType::MemTable,
        })
        .await
        .unwrap();
        db.close().await.unwrap();
        let admin = AdminBuilder::new(path, store).build();
        let manifest = admin.read_manifest(None).await.unwrap().unwrap();
        manifest.l0()[0].clone()
    }

    fn registry(store: Arc<InMemory>, root: &str) -> Arc<Registry> {
        Arc::new(Registry::new(
            vec![Store {
                name: "mem".into(),
                provider: "memory".into(),
                object_store: store,
                roots: vec![root.into()],
            }],
            ScanLimits::default(),
            Duration::from_secs(60),
            Duration::from_secs(5),
        ))
    }

    async fn lookup(registry: &Arc<Registry>, db: &str, ulid: Ulid) -> SearchDto {
        search(
            DbState(registry.resolve(db).await.unwrap()),
            State(registry.clone()),
            Path(DbPathParam { db: db.into() }),
            Query(SearchParams {
                q: ulid.to_string(),
                ..Default::default()
            }),
        )
        .await
        .unwrap()
        .0
    }

    #[tokio::test]
    async fn partial_id_matches_the_sst_in_a_single_manifest() {
        let store = Arc::new(InMemory::new());
        let view = seed_sst(store.clone(), "demo").await;
        let registry = registry(store, "");
        let state = registry.resolve("mem:demo").await.unwrap();
        let manifest = state.require_manifest(None).await.unwrap();
        let id = view.sst.id.value().to_string();
        for fragment in [&id[24..], &id[8..14], &id[..5]] {
            let result = search(
                DbState(state.clone()),
                State(registry.clone()),
                Path(DbPathParam {
                    db: "mem:demo".into(),
                }),
                Query(SearchParams {
                    q: fragment.to_ascii_lowercase(),
                    manifest_id: Some(manifest.id()),
                    segment: None,
                }),
            )
            .await
            .unwrap()
            .0;
            assert_eq!(result.manifest_id, Some(manifest.id()));
            assert_eq!(result.manifests_scanned, 0);
            assert_eq!(result.sst_matches.len(), 1);
            assert_eq!(result.sst_matches[0].ulid, id);
            assert_eq!(result.sst_matches[0].level, "L0");
        }
        assert!(match_rank("A69", "69") < match_rank("69A", "69"));
        assert!(match_rank("A69", "69") < match_rank("A69B", "69"));
    }

    #[tokio::test]
    async fn discovery_preserves_literal_percent_escapes_when_opening_a_database() {
        let store = Arc::new(InMemory::new());
        let path = ObjectPath::parse("team/a%2Fwal").unwrap();
        let db = slatedb::Db::open(path, store.clone()).await.unwrap();
        db.close().await.unwrap();
        let registry = registry(store, "");
        let state = registry.resolve("mem:team/a%2Fwal").await.unwrap();
        let (manifest, entries) = state.manifest_snapshot().await.unwrap();
        assert_eq!(manifest.id(), entries.last().unwrap().id);
    }

    #[tokio::test]
    async fn root_sst_search_reflects_object_changes_between_listings() {
        let store = Arc::new(InMemory::new());
        let ulid = seed_sst(store.clone(), "").await.sst.id.value();
        let registry = registry(store.clone(), "");
        let state = registry.resolve("mem:").await.unwrap();
        state.compacted_entries().await.unwrap();

        let original = ObjectPath::from(format!("compacted/{ulid}.sst"));
        let late = Ulid::nil();
        let path = format!("compacted/{late}.sst");
        store
            .copy(&original, &ObjectPath::from(path.as_str()))
            .await
            .unwrap();
        store.delete(&original).await.unwrap();
        let result = lookup(&registry, "mem:", late).await;
        assert_eq!(result.sst_object.unwrap().location, path);
        let deleted = lookup(&registry, "mem:", ulid).await;
        assert!(deleted.sst_object.is_none());
        assert!(!deleted.manifests.is_empty());
    }

    #[tokio::test]
    async fn inherited_ssts_resolve_only_to_discovered_parents() {
        let store = Arc::new(InMemory::new());
        let ulid = seed_sst(store.clone(), "parent").await.sst.id.value();
        AdminBuilder::new("clone", store.clone())
            .build()
            .create_clone_builder_from_source(CloneSourceSpec::new("parent"))
            .build()
            .await
            .unwrap();

        for root in ["", "clone"] {
            let registry = registry(store.clone(), root);
            let result = lookup(&registry, "mem:clone", ulid).await;
            assert!(!result.manifests.is_empty());
            let detail = ssts::get_one(
                DbState(registry.resolve("mem:clone").await.unwrap()),
                State(registry),
                Path(("mem:clone".to_owned(), ulid.to_string())),
                Query(Default::default()),
            )
            .await;
            if root.is_empty() {
                let detail = detail.unwrap().0;
                let object = result.sst_object.unwrap();
                assert_eq!(detail.location, format!("parent/compacted/{ulid}.sst"));
                assert_eq!(detail.location, object.location);
                assert_eq!(detail.size_bytes, object.size_bytes);
                assert!(!detail.index.blocks.is_empty());
            } else {
                assert!(result.sst_object.is_none());
                match detail {
                    Err(ApiError::NotFound(msg)) => {
                        assert!(msg.contains("outside the configured scan scope"), "{msg}");
                    }
                    other => panic!("expected out-of-scope 404, got {other:?}"),
                }
            }
        }
    }

    #[tokio::test]
    async fn repeated_physical_sst_has_one_hit_per_location() {
        let mut first = seed_sst(Arc::new(InMemory::new()), "search").await;
        let physical = first.sst.id.value();
        first.id = Ulid::new();
        let mut second = first.clone();
        second.id = Ulid::new();
        let runs = [SortedRun::new(3, [first.clone(), second.clone()])];
        let mut places = vec![];
        scan_views(
            "",
            [&first, &second].into_iter(),
            &runs,
            &physical,
            &mut places,
        );
        assert_eq!(places, ["SST in L0", "SST in SR 3"]);
        places.clear();
        scan_views(
            "segment x",
            std::iter::empty(),
            &runs,
            &second.id,
            &mut places,
        );
        assert_eq!(places, ["view id in segment x SR 3"]);
    }
}
