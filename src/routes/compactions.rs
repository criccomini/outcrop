use std::sync::Arc;

use axum::extract::{Path, Query};
use axum::Json;
use serde::Deserialize;
use ulid::Ulid;

use crate::convert;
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
    let compaction = match params.version {
        Some(v) => {
            let id = ulid.to_string();
            state
                .compactions_version(v)
                .await?
                .and_then(|vc| vc.compactions.iter().find(|c| c.id == id).cloned())
        }
        None => state
            .admin
            .read_compaction(ulid, None)
            .await?
            .map(|c| convert::compaction_dto(&c)),
    };
    match compaction {
        Some(c) => Ok(Json(c)),
        None => Err(ApiError::NotFound(format!("compaction {ulid} not found"))),
    }
}
