use axum::Json;
use slatedb::seq_tracker::FindOption;

use crate::convert;
use crate::dto::OverviewDto;
use crate::error::ApiError;
use crate::routes::DbState;
use crate::warnings::compute_warnings;

#[utoipa::path(get, path = "/api/dbs/{db}/overview", tag = "overview", params(crate::routes::DbPathParam), responses(
    (status = 200, description = "Headline stats and health warnings", body = OverviewDto),
    (status = 404, description = "Unknown database or missing resource", body = crate::dto::ErrorDto),
))]
pub async fn overview(DbState(state): DbState) -> Result<Json<OverviewDto>, ApiError> {
    let m = state.require_manifest(None).await?;

    let entries = state.manifest_entries().await?;
    // RoundDown: the latest tracked timestamp at or before the last L0 seq.
    // RoundUp would return None at the tail of the tracker.
    let last_l0_approx_time = m
        .sequence_tracker()
        .find_ts(m.last_l0_seq(), FindOption::RoundDown);

    let latest_manifest_written_at = entries.last().map(|e| e.last_modified);
    let warnings = compute_warnings(&m, &entries, chrono::Utc::now());

    Ok(Json(OverviewDto {
        db_path: state.db_path.clone(),
        provider: state.provider.clone(),
        manifest_id: m.id(),
        initialized: m.initialized(),
        writer_epoch: m.writer_epoch(),
        compactor_epoch: m.compactor_epoch(),
        totals: convert::manifest_totals(&m),
        segment_count: m.segments().len(),
        next_wal_sst_id: m.next_wal_sst_id(),
        replay_after_wal_id: m.replay_after_wal_id(),
        last_l0_seq: m.last_l0_seq(),
        last_l0_approx_time,
        recent_snapshot_min_seq: m.recent_snapshot_min_seq(),
        checkpoint_count: m.checkpoints().len(),
        clone_count: m.external_dbs().len(),
        wal_object_store_uri: m.wal_object_store_uri().map(str::to_owned),
        manifest_count: entries.len(),
        oldest_manifest_id: entries.first().map(|e| e.id),
        latest_manifest_written_at,
        warnings,
    }))
}
