use axum::Json;

use crate::convert;
use crate::dto::{CheckpointStatusDto, ExternalDbDto};
use crate::error::ApiError;
use crate::routes::DbState;

#[utoipa::path(get, path = "/api/dbs/{db}/checkpoints", operation_id = "list_checkpoints", tag = "checkpoints", params(crate::routes::DbPathParam), responses(
    (status = 200, description = "Checkpoints in the latest manifest with target availability", body = Vec<CheckpointStatusDto>),
    (status = 404, description = "Unknown database or missing resource", body = crate::dto::ErrorDto),
))]
pub async fn list(DbState(state): DbState) -> Result<Json<Vec<CheckpointStatusDto>>, ApiError> {
    let m = state.require_manifest(None).await?;
    let entries = state.manifest_entries().await?;
    let out = m
        .checkpoints()
        .iter()
        .map(|c| CheckpointStatusDto {
            checkpoint: convert::checkpoint_dto(c),
            manifest_available: entries
                .binary_search_by_key(&c.manifest_id, |e| e.id)
                .is_ok(),
        })
        .collect();
    Ok(Json(out))
}

#[utoipa::path(get, path = "/api/dbs/{db}/clones", tag = "checkpoints", params(crate::routes::DbPathParam), responses(
    (status = 200, description = "External DBs cloned from this one", body = Vec<ExternalDbDto>),
    (status = 404, description = "Unknown database or missing resource", body = crate::dto::ErrorDto),
))]
pub async fn clones(DbState(state): DbState) -> Result<Json<Vec<ExternalDbDto>>, ApiError> {
    let m = state.require_manifest(None).await?;
    Ok(Json(convert::external_dbs(&m)))
}
