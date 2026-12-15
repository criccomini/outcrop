use std::sync::Arc;

use axum::extract::{Query, State};
use axum::Json;
use serde::Deserialize;

use crate::dto::{DbsDto, HealthDto};
use crate::registry::Registry;

#[utoipa::path(get, path = "/api/health", tag = "fleet", responses(
    (status = 200, description = "Service health and fleet counts", body = HealthDto),
))]
pub async fn health(State(registry): State<Arc<Registry>>) -> Json<HealthDto> {
    Json(HealthDto {
        status: "ok",
        store_count: registry.store_count(),
        db_count: registry.peek_db_count(),
    })
}

#[derive(Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct DbsParams {
    /// Request a fresh scan (any value). Concurrent requests share one walk.
    /// Repeated manual scans reuse the result for 10 seconds.
    rescan: Option<String>,
}

#[utoipa::path(get, path = "/api/dbs", operation_id = "list_dbs", tag = "fleet", params(DbsParams), responses(
    (status = 200, description = "Databases discovered across all configured stores", body = DbsDto),
))]
pub async fn list(
    State(registry): State<Arc<Registry>>,
    Query(params): Query<DbsParams>,
) -> Json<Arc<DbsDto>> {
    Json(registry.scan(params.rescan.is_some()).await.listing)
}
