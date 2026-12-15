use std::sync::Arc;

use axum::extract::{Path, Query};
use axum::Json;
use serde::Deserialize;
use ulid::Ulid;

use crate::dto::{CompactionDto, CompactorStateDto, VersionedCompactionsDto};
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
    let ulid = Ulid::from_string(&ulid_str)
        .map_err(|_| ApiError::BadRequest(format!("invalid compaction ULID '{ulid_str}'")))?;
    let id = ulid.to_string();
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
        None => Err(ApiError::NotFound(format!("compaction {ulid} not found"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::AppState;
    use slatedb::compactor::{CompactionSpec, SourceId};
    use slatedb::object_store::memory::InMemory;
    use std::time::Duration;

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
