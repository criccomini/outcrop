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
    let (m, entries) = state.manifest_snapshot().await?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::routes::overview::overview;
    use crate::state::AppState;
    use slatedb::object_store::memory::InMemory;
    use std::{sync::Arc, time::Duration};

    #[tokio::test]
    async fn checkpoint_availability_matches_the_newer_snapshot_in_either_refresh_order() {
        let store = Arc::new(InMemory::new());
        let db = slatedb::Db::open("db", store.clone()).await.unwrap();
        db.close().await.unwrap();
        let new_state = || {
            Arc::new(AppState::new(
                "db".into(),
                "memory".into(),
                store.clone(),
                Duration::from_secs(60),
            ))
        };
        let old_listing = new_state();
        let old_manifest = new_state();
        let before = old_listing.manifest_entries().await.unwrap();
        old_manifest.require_manifest(None).await.unwrap();
        let cp = old_listing
            .admin
            .create_detached_checkpoint(&Default::default())
            .await
            .unwrap();
        assert!(cp.manifest_id > before.last().unwrap().id);

        for state in [old_listing, old_manifest] {
            let (overview, checkpoints) =
                tokio::join!(overview(DbState(state.clone())), list(DbState(state)));
            let overview = overview.unwrap().0;
            assert_eq!(overview.manifest_id, cp.manifest_id);
            assert!(!overview
                .warnings
                .iter()
                .any(|w| w.code == "checkpoint_manifest_gced"));
            let checkpoints = checkpoints.unwrap().0;
            assert!(checkpoints
                .iter()
                .any(|c| c.checkpoint.manifest_id == cp.manifest_id && c.manifest_available));
        }
    }
}
