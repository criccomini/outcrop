use axum::extract::Query;
use axum::Json;
use serde::Deserialize;

use crate::dto::{WalDto, WalSstDto};
use crate::error::ApiError;
use crate::routes::DbState;

#[derive(Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct WalParams {
    limit: Option<usize>,
}

#[utoipa::path(get, path = "/api/dbs/{db}/wal", tag = "wal", params(crate::routes::DbPathParam, WalParams), responses(
    (status = 200, description = "WAL SST listing and replay window", body = WalDto),
    (status = 404, description = "Unknown database or missing resource", body = crate::dto::ErrorDto),
))]
pub async fn wal(
    DbState(state): DbState,
    Query(params): Query<WalParams>,
) -> Result<Json<WalDto>, ApiError> {
    // The listing is already cached, so the limit only bounds the payload —
    // a GC-less DB can accumulate WAL SSTs without bound.
    let limit = params.limit.unwrap_or(200).clamp(1, 2000);
    let m = state.require_manifest(None).await?;

    let entries = state.wal_entries().await?;
    let total_bytes = entries.iter().map(|e| e.size_bytes).sum();
    Ok(Json(WalDto {
        next_wal_sst_id: m.next_wal_sst_id(),
        replay_after_wal_id: m.replay_after_wal_id(),
        total_bytes,
        total_count: entries.len(),
        wal_object_store_uri: m.wal_object_store_uri().map(|s| s.to_string()),
        entries: entries
            .iter()
            .rev()
            .take(limit)
            .map(WalSstDto::from)
            .collect(),
    }))
}
