use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;

use axum::extract::{Path, Query};
use axum::Json;
use serde::Deserialize;
use slatedb::manifest::{SortedRun, SsTableView};
use ulid::Ulid;

use crate::dto::{
    CompactionDto, CompactionInputDto, CompactorStateDto, SourceDto, VersionedCompactionsDto,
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
    Ok(Json(
        state
            .compactions(params.start, params.end, params.limit.unwrap_or(20))
            .await?,
    ))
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
        .compactions_version(params.version)
        .await?
        .ok_or_else(missing)?;
    let job = snapshot
        .compactions
        .iter()
        .find(|job| job.id == id)
        .ok_or_else(missing)?;

    // A destination can reuse an input run ID. Look up the tree at submission,
    // falling back to the job's creation time if that transition aged out.
    let entries = state.manifest_entries().await?;
    let submitted = snapshot.last_modified.filter(|_| job.status == "submitted");
    let entry = entries
        .iter()
        .rev()
        .find(|e| match submitted {
            Some(at) => e.last_modified <= at,
            None => e.last_modified.timestamp_millis() <= ulid.timestamp_ms() as i64,
        })
        .ok_or_else(missing)?;
    let manifest = state.manifest_by_id(entry.id).await?.ok_or_else(missing)?;
    let (l0, runs) = match &job.segment {
        Some(key) => {
            let prefix = hex::decode(&key.hex).map_err(|_| missing())?;
            let segment = manifest
                .segments()
                .iter()
                .find(|s| s.prefix().as_ref() == prefix.as_slice())
                .ok_or_else(missing)?;
            (segment.l0(), segment.compacted())
        }
        None => (manifest.l0(), manifest.compacted()),
    };
    Ok(Json(CompactionInputDto {
        manifest_id: entry.id,
        est_bytes: source_bytes(&job.sources, l0, runs).ok_or_else(missing)?,
    }))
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
}
