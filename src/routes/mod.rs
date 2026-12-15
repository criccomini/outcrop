mod activity;
mod checkpoints;
mod compactions;
mod dbs;
mod garbage;
mod lsm;
mod manifests;
mod metrics;
pub mod openapi;
mod overview;
mod search;
mod ssts;
mod wal;

use std::sync::Arc;

use axum::extract::{FromRequestParts, Path};
use axum::http::request::Parts;
use axum::routing::get;
use axum::Router;

use crate::error::ApiError;
use crate::registry::Registry;
use crate::state::AppState;

#[derive(serde::Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Path)]
pub struct DbPathParam {
    /// Database id `{store}:{path}` as a single path segment, e.g.
    /// `default:demo-db-1`. The colon may be sent raw; percent-encode any
    /// slashes in the DB path (`default:teams%2Fa%2Fdb1`) or the route
    /// won't match.
    pub db: String,
}

pub struct DbState(Arc<AppState>);

impl FromRequestParts<Arc<Registry>> for DbState {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        registry: &Arc<Registry>,
    ) -> Result<Self, ApiError> {
        let Path(DbPathParam { db }) = Path::from_request_parts(parts, registry)
            .await
            .map_err(|e| ApiError::BadRequest(e.to_string()))?;
        registry.resolve(&db).await.map(Self)
    }
}

pub fn root_router(registry: Arc<Registry>) -> Router {
    let db = Router::new()
        .route("/overview", get(overview::overview))
        .route("/activity", get(activity::list))
        .route("/lsm/summary", get(lsm::lsm_summary))
        .route("/lsm/level", get(lsm::level_slice))
        .route("/wal", get(wal::wal))
        .route("/manifests", get(manifests::list))
        .route("/manifests/ids", get(manifests::ids))
        .route("/manifests/diff", get(manifests::diff))
        .route("/manifests/{id}", get(manifests::get_one))
        .route("/ssts/{ulid}", get(ssts::get_one))
        .route("/compactor/state", get(compactions::state))
        .route("/compactions", get(compactions::list))
        .route("/compactions/{ulid}", get(compactions::get_one))
        .route("/compactions/{ulid}/input", get(compactions::input))
        .route("/checkpoints", get(checkpoints::list))
        .route("/clones", get(checkpoints::clones))
        .route("/garbage", get(garbage::garbage))
        .route("/garbage/events", get(garbage::gc_events))
        .route("/search", get(search::search));

    Router::new()
        .route("/api/health", get(dbs::health))
        .route("/api/dbs", get(dbs::list))
        .nest("/api/dbs/{db}", db)
        .route("/api/openapi.json", get(openapi::spec))
        .route("/api/docs", get(openapi::docs))
        .route("/metrics", get(metrics::metrics))
        .with_state(registry)
}
