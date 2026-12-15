use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;

use axum::extract::{Path, Query};
use axum::Json;
use chrono::{DateTime, Utc};
use serde::Deserialize;
use slatedb::manifest::{SortedRun, SsTableView, VersionedManifest};
use ulid::Ulid;

use crate::dto::{
    CompactionDto, CompactionInputDto, CompactorStateDto, ObjectEntry, SourceDto,
    VersionedCompactionsDto,
};
use crate::error::ApiError;
use crate::routes::DbState;

#[utoipa::path(get, path = "/api/dbs/{db}/compactor/state", tag = "compactions", params(crate::routes::DbPathParam), responses(
    (status = 200, description = "Current compactor state: manifest id plus the live compactions file", body = CompactorStateDto),
    (status = 404, description = "Unknown database or missing resource", body = crate::dto::ErrorDto),
))]
pub async fn state(DbState(state): DbState) -> Result<Json<Arc<CompactorStateDto>>, ApiError> {
    Ok(Json(state.compactor_state_dto().await?))
}

#[derive(Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ListParams {
    start: Option<u64>,
    end: Option<u64>,
    limit: Option<u64>,
    /// Check running jobs in the newest version against the live manifest.
    /// Ignored for historical ranges (start or end specified).
    progress: Option<bool>,
}

/// Retained compactions file versions, newest first.
#[utoipa::path(get, path = "/api/dbs/{db}/compactions", operation_id = "list_compactions", tag = "compactions", params(crate::routes::DbPathParam, ListParams), responses(
    (status = 200, description = "History of .compactions file versions, newest first (limit capped at 200)", body = Vec<VersionedCompactionsDto>),
    (status = 404, description = "Unknown database or missing resource", body = crate::dto::ErrorDto),
))]
pub async fn list(
    DbState(state): DbState,
    Query(params): Query<ListParams>,
) -> Result<Json<Vec<Arc<VersionedCompactionsDto>>>, ApiError> {
    let mut versions = state
        .compactions(params.start, params.end, params.limit.unwrap_or(20))
        .await?;
    if params.progress == Some(true) && params.start.is_none() && params.end.is_none() {
        // One shared manifest read, only if a running job has produced output.
        // History and worker progress remain usable if the manifest is unavailable.
        if let Some(latest) = versions.first_mut().filter(|v| {
            v.compactions
                .iter()
                .any(crate::convert::has_incremental_output)
        }) {
            match state.latest_manifest().await {
                Ok(Some(manifest)) => {
                    crate::convert::add_publications(Arc::make_mut(latest), &manifest);
                }
                Ok(None) => {}
                Err(e) => tracing::debug!("couldn't check incremental compaction outputs: {e}"),
            }
        }
    }
    Ok(Json(versions))
}

#[derive(Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct GetParams {
    version: Option<u64>,
}

fn parse_id(id: &str) -> Result<Ulid, ApiError> {
    Ulid::from_string(id)
        .map_err(|_| ApiError::BadRequest(format!("invalid compaction ULID '{id}'")))
}

#[utoipa::path(get, path = "/api/dbs/{db}/compactions/{ulid}", operation_id = "get_compaction", tag = "compactions", params(crate::routes::DbPathParam, ("ulid" = String, Path, description = "Compaction ULID"), GetParams), responses(
    (status = 200, description = "One compaction job", body = CompactionDto),
    (status = 400, description = "Invalid ULID", body = crate::dto::ErrorDto),
    (status = 404, description = "Unknown database or missing resource", body = crate::dto::ErrorDto),
))]
pub async fn get_one(
    DbState(state): DbState,
    Path((_, ulid_str)): Path<(String, String)>,
    Query(params): Query<GetParams>,
) -> Result<Json<CompactionDto>, ApiError> {
    let id = parse_id(&ulid_str)?.to_string();
    let find = |vc: &VersionedCompactionsDto| vc.compactions.iter().find(|c| c.id == id).cloned();
    let compaction = match params.version {
        Some(v) => state
            .compactions_version(v)
            .await?
            .as_deref()
            .and_then(find),
        None => state
            .compactor_state_dto()
            .await?
            .compactions
            .as_ref()
            .and_then(find),
    };
    match compaction {
        Some(c) => Ok(Json(c)),
        None => Err(ApiError::NotFound(format!("compaction {id} not found"))),
    }
}

// Resolve view IDs within the target segment. Several views, even across
// different runs, can refer to one physical file. Never report a partial sum.
fn source_bytes(
    sources: &[SourceDto],
    l0: &VecDeque<SsTableView>,
    runs: &[SortedRun],
) -> Option<u64> {
    let mut views: HashMap<_, _> = l0.iter().map(|v| (v.id, v)).collect();
    let mut sorted: HashMap<_, _> = runs.iter().map(|r| (r.id, r)).collect();
    if sources.is_empty() || views.len() != l0.len() || sorted.len() != runs.len() {
        return None;
    }
    let mut files = HashSet::new();
    let mut bytes = 0;
    let mut add = |view: &SsTableView| {
        if files.insert(view.sst.id) {
            bytes += view.estimate_size();
        }
    };
    for source in sources {
        match source.kind.as_str() {
            "l0" => add(views.remove(&source.id.parse::<Ulid>().ok()?)?),
            "sorted_run" => {
                let run = sorted.remove(&source.id.parse::<u32>().ok()?)?;
                for view in run.sst_views() {
                    add(view);
                }
            }
            _ => return None,
        }
    }
    Some(bytes)
}

/// Cap how many same-timestamp manifests we inspect when an object store
/// reports coarse (e.g. 1-second) `LastModified` timestamps.
const MAX_INPUT_CANDIDATES: usize = 16;

fn candidate_manifests(
    entries: &[ObjectEntry<u64>],
    submitted: Option<DateTime<Utc>>,
    ulid_ms: i64,
) -> Vec<u64> {
    let Some(last_idx) = entries.iter().rposition(|e| match submitted {
        Some(at) => e.last_modified <= at,
        None => e.last_modified.timestamp_millis() <= ulid_ms,
    }) else {
        return Vec::new();
    };
    let t_max = entries[last_idx].last_modified;
    let first_tie = entries[..=last_idx]
        .iter()
        .rposition(|e| e.last_modified != t_max)
        .map_or(0, |i| i + 1);
    let tied = &entries[first_tie..=last_idx];
    // On coarse 1-second stores (or same-tick commits), a manifest sharing the
    // submission timestamp can already be the post-compaction commit. Prefer
    // the immediately preceding manifest when there is a tie or same-tick match.
    let same_tick = match submitted {
        Some(at) => t_max == at,
        None => {
            t_max.timestamp_millis() == ulid_ms
                || (t_max.timestamp_subsec_nanos() == 0
                    && t_max.timestamp() == ulid_ms.div_euclid(1000))
        }
    };
    let mut ids = Vec::with_capacity(tied.len() + 1);
    if (tied.len() > 1 || same_tick) && first_tie > 0 {
        ids.push(entries[first_tie - 1].id);
    }
    ids.extend(tied.iter().map(|e| e.id));
    ids.truncate(MAX_INPUT_CANDIDATES);
    ids
}

fn segment_tree<'a>(
    manifest: &'a VersionedManifest,
    prefix: Option<&[u8]>,
) -> Option<(&'a VecDeque<SsTableView>, &'a [SortedRun])> {
    match prefix {
        Some(prefix) => {
            let segment = manifest
                .segments()
                .iter()
                .find(|s| s.prefix().as_ref() == prefix)?;
            Some((segment.l0(), segment.compacted()))
        }
        None => Some((manifest.l0(), manifest.compacted())),
    }
}

fn contains_outputs(job: &CompactionDto, runs: &[SortedRun]) -> bool {
    let outputs: HashSet<Ulid> = job
        .output_ssts
        .iter()
        .chain(job.subcompactions.iter().flat_map(|s| &s.output_ssts))
        .filter_map(|o| o.ulid.parse().ok())
        .collect();
    if outputs.is_empty() {
        return false;
    }
    runs.iter()
        .flat_map(SortedRun::sst_views)
        .any(|v| outputs.contains(&v.sst.id.value()))
}

#[derive(Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct InputParams {
    /// A .compactions version containing the job, preferably its submission.
    version: u64,
}

/// Estimate one job on demand, so polling history never reads a manifest per job.
#[utoipa::path(get, path = "/api/dbs/{db}/compactions/{ulid}/input", operation_id = "compaction_input", tag = "compactions", params(crate::routes::DbPathParam, ("ulid" = String, Path, description = "Compaction ULID"), InputParams), responses(
    (status = 200, description = "Estimated size of the original input SST files", body = CompactionInputDto),
    (status = 400, description = "Invalid ULID", body = crate::dto::ErrorDto),
    (status = 404, description = "Job, historical manifest or input sources unavailable", body = crate::dto::ErrorDto),
))]
pub async fn input(
    DbState(state): DbState,
    Path((_, ulid_str)): Path<(String, String)>,
    Query(params): Query<InputParams>,
) -> Result<Json<CompactionInputDto>, ApiError> {
    let ulid = parse_id(&ulid_str)?;
    let id = ulid.to_string();
    let missing = || ApiError::NotFound(format!("input estimate unavailable for compaction {id}"));
    let snapshot = state
        .compactions_version_timed(params.version)
        .await?
        .ok_or_else(missing)?;
    let job = snapshot
        .compactions
        .iter()
        .find(|job| job.id == id)
        .ok_or_else(missing)?;
    let prefix = job
        .segment
        .as_ref()
        .map(|key| hex::decode(&key.hex).map_err(|_| missing()))
        .transpose()?;

    // A destination can reuse an input run ID. Look up the tree at submission,
    // falling back to the job's creation time if that transition aged out.
    let submitted = snapshot.last_modified.filter(|_| job.status == "submitted");
    let ulid_ms = ulid.timestamp_ms() as i64;
    let mut entries = state.manifest_entries().await?;
    for attempt in 0..2 {
        for manifest_id in candidate_manifests(&entries, submitted, ulid_ms) {
            let Some(manifest) = state.manifest_by_id(manifest_id).await? else {
                continue;
            };
            let Some((l0, runs)) = segment_tree(&manifest, prefix.as_deref()) else {
                continue;
            };
            if contains_outputs(job, runs) {
                continue;
            }
            if let Some(est_bytes) = source_bytes(&job.sources, l0, runs) {
                return Ok(Json(CompactionInputDto {
                    manifest_id,
                    est_bytes,
                }));
            }
        }
        // If the cached listing hasn't seen past the job's submission time yet,
        // refresh once so a newly flushed manifest isn't hidden behind the TTL.
        let listing_could_be_stale = entries.last().is_none_or(|e| match submitted {
            Some(at) => e.last_modified <= at,
            None => e.last_modified.timestamp_millis() <= ulid_ms,
        });
        if attempt == 0 && listing_could_be_stale {
            entries = state.refresh_manifest_entries().await?;
        } else {
            break;
        }
    }
    Err(missing())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::AppState;
    use slatedb::compactor::{CompactionSpec, SourceId};
    use slatedb::config::{FlushOptions, FlushType};
    use slatedb::object_store::memory::InMemory;
    use std::time::Duration;

    #[tokio::test]
    async fn input_uses_the_submission_tree_and_counts_physical_files_once() {
        let store = Arc::new(InMemory::new());
        let db = slatedb::Db::open("db", store.clone()).await.unwrap();
        db.put(b"key", b"value").await.unwrap();
        db.flush_with_options(FlushOptions {
            flush_type: FlushType::MemTable,
        })
        .await
        .unwrap();
        db.close().await.unwrap();
        let state = Arc::new(AppState::new(
            "db".into(),
            "memory".into(),
            store,
            Duration::from_secs(60),
        ));
        let m = state.admin.read_manifest(None).await.unwrap().unwrap();
        let view = &m.l0()[0];
        let job = state
            .admin
            .submit_compaction(CompactionSpec::new(vec![SourceId::SstView(view.id)], 1))
            .await
            .unwrap();
        let version = state.compactions(None, None, 1).await.unwrap()[0].id;
        let estimate = input(
            DbState(state),
            Path(("default:db".into(), job.id().to_string())),
            Query(InputParams { version }),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(estimate.manifest_id, m.id());
        assert_eq!(estimate.est_bytes, view.estimate_size());

        let mut other = view.clone();
        other.id = Ulid::new();
        let l0 = VecDeque::from([other.clone()]);
        let runs = [SortedRun::new(7, [view.clone()])];
        let sources = [
            SourceDto {
                kind: "l0".into(),
                id: other.id.to_string(),
            },
            SourceDto {
                kind: "sorted_run".into(),
                id: "7".into(),
            },
        ];
        assert_eq!(
            source_bytes(&sources, &l0, &runs),
            Some(view.estimate_size())
        );
        assert_eq!(source_bytes(&sources, &l0, &[]), None);
        assert_eq!(source_bytes(&sources, m.l0(), &runs), None);
    }

    #[tokio::test]
    async fn input_refreshes_stale_manifest_listing_and_enriches_uncached_version() {
        let store = Arc::new(InMemory::new());
        let db = slatedb::Db::open("db", store.clone()).await.unwrap();
        let state = Arc::new(AppState::new(
            "db".into(),
            "memory".into(),
            store,
            Duration::from_secs(3600),
        ));
        // Warm the manifest listing cache BEFORE the L0 flush lands.
        let before = state.manifest_entries().await.unwrap();
        let before_id = before.last().unwrap().id;

        db.put(b"k", b"v").await.unwrap();
        db.flush_with_options(FlushOptions {
            flush_type: FlushType::MemTable,
        })
        .await
        .unwrap();
        db.close().await.unwrap();

        let m = state.admin.read_manifest(None).await.unwrap().unwrap();
        assert!(m.id() > before_id);
        let view = &m.l0()[0];
        let job = state
            .admin
            .submit_compaction(CompactionSpec::new(vec![SourceId::SstView(view.id)], 1))
            .await
            .unwrap();
        let version = state
            .admin
            .read_compactor_state_view()
            .await
            .unwrap()
            .compactions()
            .unwrap()
            .id();
        // Do NOT call state.compactions() first: the new version is uncached (no last_modified yet).
        let estimate = input(
            DbState(state.clone()),
            Path(("default:db".into(), job.id().to_string())),
            Query(InputParams { version }),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(estimate.manifest_id, m.id());
        assert_eq!(estimate.est_bytes, view.estimate_size());
        // HEAD enriched the cached compactions version with its write time.
        assert!(state
            .compactions_version(version)
            .await
            .unwrap()
            .unwrap()
            .last_modified
            .is_some());

        // A manifest containing any of the job's output SSTs must be rejected as post-compaction.
        let mut dto = crate::convert::compaction_dto(&job);
        dto.output_ssts.push(crate::dto::OutputSstDto {
            ulid: view.sst.id.value().to_string(),
            est_bytes: view.estimate_size(),
        });
        assert!(contains_outputs(&dto, &[SortedRun::new(1, [view.clone()])]));
    }

    #[test]
    fn candidate_manifests_prefer_pre_compaction_entries_on_coarse_timestamps() {
        let ts = |secs: i64, ms: u32| DateTime::from_timestamp(secs, ms * 1_000_000).unwrap();
        let entry = |id: u64, at: DateTime<Utc>| ObjectEntry {
            id,
            size_bytes: 1,
            last_modified: at,
        };
        // Normal millisecond store: unique manifest strictly before submission.
        let ms_entries = [
            entry(1, ts(100, 100)),
            entry(2, ts(100, 200)),
            entry(3, ts(100, 400)),
        ];
        assert_eq!(
            candidate_manifests(&ms_entries, Some(ts(100, 300)), 100_300),
            vec![2]
        );

        // Coarse 1-second store (e.g. S3): pre-compaction flush (id 2), submission,
        // and post-compaction commit (id 3) all share 101.000Z.
        let s3_entries = [
            entry(1, ts(100, 0)),
            entry(2, ts(101, 0)),
            entry(3, ts(101, 0)),
        ];
        assert_eq!(
            candidate_manifests(&s3_entries, Some(ts(101, 0)), 101_200),
            vec![1, 2, 3]
        );
        // Same-second fallback via ULID timestamp (e.g. submitted version aged out).
        assert_eq!(
            candidate_manifests(&s3_entries, None, 101_200),
            vec![1, 2, 3]
        );
        // Single entry in the same whole second as submission/ULID: try preceding first.
        let single_same_sec = [entry(1, ts(100, 0)), entry(2, ts(101, 0))];
        assert_eq!(
            candidate_manifests(&single_same_sec, Some(ts(101, 0)), 101_200),
            vec![1, 2]
        );
        assert_eq!(
            candidate_manifests(&single_same_sec, None, 101_200),
            vec![1, 2]
        );
    }

    #[tokio::test]
    async fn live_job_uses_the_shared_snapshot_and_pinned_jobs_use_their_version() {
        let store = Arc::new(InMemory::new());
        let db = slatedb::Db::open("db", store.clone()).await.unwrap();
        db.close().await.unwrap();
        let state = Arc::new(AppState::new(
            "db".into(),
            "memory".into(),
            store,
            Duration::from_secs(60),
        ));
        let live = state.compactor_state_dto().await.unwrap();
        let version = live.compactions.as_ref().unwrap().id;
        let job = state
            .admin
            .submit_compaction(CompactionSpec::new(vec![SourceId::SortedRun(3)], 3))
            .await
            .unwrap();
        let id = job.id().to_string();
        let get = |version| {
            get_one(
                DbState(state.clone()),
                Path(("default:db".into(), id.to_lowercase())),
                Query(GetParams { version }),
            )
        };
        // The new job is visible by version, but live reads share the still-valid
        // snapshot taken by /compactor/state.
        assert!(matches!(get(None).await, Err(ApiError::NotFound(_))));
        assert_eq!(get(Some(version + 1)).await.unwrap().0.id, id);
    }

    #[tokio::test]
    async fn list_progress_checks_only_newest_unranged_version_without_mutating_cache() {
        use slatedb::config::{CompactionWorkerOptions, CompactorOptions, Settings};
        use slatedb::object_store::path::Path as ObjPath;
        use slatedb::object_store::ObjectStoreExt;

        let store = Arc::new(InMemory::new());
        let db = slatedb::Db::builder("db", store.clone())
            .with_settings(Settings {
                manifest_poll_interval: Duration::from_millis(10),
                compactor_options: Some(CompactorOptions {
                    poll_interval: Duration::from_millis(10),
                    commit_compacted_interval: Duration::from_millis(10),
                    worker: Some(CompactionWorkerOptions {
                        compactions_poll_interval: Duration::from_millis(10),
                        ..CompactionWorkerOptions::default()
                    }),
                    ..CompactorOptions::default()
                }),
                ..Settings::default()
            })
            .build()
            .await
            .unwrap();
        for i in 0..4u8 {
            db.put([i], b"1").await.unwrap();
            db.flush_with_options(FlushOptions {
                flush_type: FlushType::MemTable,
            })
            .await
            .unwrap();
        }
        let state = Arc::new(AppState::new(
            "db".into(),
            "memory".into(),
            store.clone(),
            Duration::from_secs(60),
        ));
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let m = state.admin.read_manifest(None).await.unwrap().unwrap();
            if !m.compacted().is_empty() {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "compaction timed out"
            );
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        db.close().await.unwrap();
        let manifest = state.admin.read_manifest(None).await.unwrap().unwrap();
        let run = &manifest.compacted()[0];
        let dest = run.id;
        let published_ulid = run.sst_views()[0].sst.id.value().to_string();
        let unpublished_ulid = Ulid::new().to_string();

        let make_job = |dest: u32, segment: Option<crate::dto::KeyDto>| CompactionDto {
            id: Ulid::new().to_string(),
            status: "running".into(),
            active: true,
            is_drain: false,
            segment,
            sources: vec![SourceDto {
                kind: "sorted_run".into(),
                id: dest.to_string(),
            }],
            destination: Some(dest),
            bytes_processed: 0,
            output_ssts: vec![],
            worker: None,
            subcompactions: vec![crate::dto::SubcompactionDto {
                index: 0,
                output_ssts: vec![
                    crate::dto::OutputSstDto {
                        ulid: published_ulid.clone(),
                        est_bytes: 100,
                    },
                    crate::dto::OutputSstDto {
                        ulid: unpublished_ulid.clone(),
                        est_bytes: 100,
                    },
                ],
            }],
            publication: None,
        };

        // Seed two synthetic versions above the real ones so the listing
        // resolves them from the immutable cache without decoding flatbuffers.
        let base_id = state.compactions(None, None, 1).await.unwrap()[0].id + 10;
        let state = Arc::new(AppState::new(
            "db".into(),
            "memory".into(),
            store.clone(),
            Duration::from_secs(60),
        ));
        for id in [base_id, base_id + 1] {
            store
                .put(
                    &ObjPath::from(format!("db/compactions/{id:020}.compactions")),
                    slatedb::bytes::Bytes::from_static(b"x").into(),
                )
                .await
                .unwrap();
            state.cache_compactions_version(VersionedCompactionsDto {
                id,
                last_modified: None,
                compactor_epoch: 1,
                compactions: vec![
                    make_job(dest, None),
                    make_job(dest + 99, None),
                    make_job(dest, Some(crate::convert::key_dto(b"missing/"))),
                ],
            });
        }

        let plain = list(
            DbState(state.clone()),
            Query(ListParams {
                start: None,
                end: None,
                limit: Some(2),
                progress: None,
            }),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(plain.len(), 2);
        assert!(plain[0].compactions.iter().all(|j| j.publication.is_none()));

        let with_progress = list(
            DbState(state.clone()),
            Query(ListParams {
                start: None,
                end: None,
                limit: Some(2),
                progress: Some(true),
            }),
        )
        .await
        .unwrap()
        .0;
        let pub_info = with_progress[0].compactions[0]
            .publication
            .as_ref()
            .expect("newest running job targeting the live run should have publication");
        assert_eq!(pub_info.manifest_id, manifest.id());
        assert_eq!(pub_info.sst_ulids, vec![published_ulid]);
        // Missing destination run and missing segment omit publication cleanly.
        assert!(with_progress[0].compactions[1].publication.is_none());
        assert!(with_progress[0].compactions[2].publication.is_none());
        // Older snapshot is never checked against the live manifest.
        assert!(with_progress[1]
            .compactions
            .iter()
            .all(|j| j.publication.is_none()));

        // Historical ranges ignore progress=true.
        let ranged = list(
            DbState(state.clone()),
            Query(ListParams {
                start: Some(base_id),
                end: Some(base_id + 1),
                limit: Some(2),
                progress: Some(true),
            }),
        )
        .await
        .unwrap()
        .0;
        assert!(ranged[0]
            .compactions
            .iter()
            .all(|j| j.publication.is_none()));

        // Immutable cache entry must stay free of live publication annotations.
        let plain_again = list(
            DbState(state),
            Query(ListParams {
                start: None,
                end: None,
                limit: Some(2),
                progress: None,
            }),
        )
        .await
        .unwrap()
        .0;
        assert!(plain_again[0]
            .compactions
            .iter()
            .all(|j| j.publication.is_none()));
    }
}
