use std::sync::Arc;

use axum::extract::Query;
use axum::Json;
use serde::Deserialize;

use crate::convert;
use crate::dto::{LevelSliceDto, LsmSummaryDto};
use crate::error::ApiError;
use crate::routes::DbState;
use crate::summary;

#[derive(Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct LsmSummaryParams {
    /// Summarize as of this manifest instead of the latest.
    manifest_id: Option<u64>,
    /// Segment index to view; omitted = root tree (falling through to
    /// segment 0 when the root is empty in a segmented DB).
    segment: Option<usize>,
}

/// Summary-first LSM view. Cheap for any tree size: full conversion runs
/// at most once per (manifest, segment) thanks to the immutable cache.
#[utoipa::path(get, path = "/api/dbs/{db}/lsm/summary", tag = "lsm", params(crate::routes::DbPathParam, LsmSummaryParams), responses(
    (status = 200, description = "Per-level aggregates plus a key-coverage histogram; bounded payload for any tree size", body = LsmSummaryDto),
    (status = 400, description = "Segment out of range", body = crate::dto::ErrorDto),
    (status = 404, description = "Unknown database or missing resource", body = crate::dto::ErrorDto),
))]
pub async fn lsm_summary(
    DbState(state): DbState,
    Query(params): Query<LsmSummaryParams>,
) -> Result<Json<Arc<LsmSummaryDto>>, ApiError> {
    // Explicit IDs can hit the cache without touching the store.
    if let Some(id) = params.manifest_id {
        if let Some(summary) = state.lsm_summaries.get(&(id, params.segment)) {
            return Ok(Json(summary));
        }
    }
    let m = state.require_manifest(params.manifest_id).await?;
    let key = (m.id(), params.segment);
    if params.manifest_id.is_none() {
        if let Some(summary) = state.lsm_summaries.get(&key) {
            return Ok(Json(summary));
        }
    }
    let dto = convert::manifest_dto(&m);
    let summary = summary::summarize(&dto, params.segment).ok_or_else(|| {
        ApiError::BadRequest(format!(
            "segment {} out of range ({} segments)",
            params.segment.unwrap_or(0),
            dto.segments.len()
        ))
    })?;
    let summary = Arc::new(summary);
    state.lsm_summaries.put(key, summary.clone());
    Ok(Json(summary))
}

#[derive(Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct LevelSliceParams {
    /// Slice as of this manifest instead of the latest.
    manifest_id: Option<u64>,
    /// Segment index; omitted = root tree (no auto-fallback — pass the
    /// effective segment the summary reported).
    segment: Option<usize>,
    /// Sorted-run id; omitted = L0.
    run: Option<u32>,
    /// Hex-encoded inclusive key bounds (as in KeyDto.hex); omitted =
    /// unbounded on that side.
    start: Option<String>,
    end: Option<String>,
    limit: Option<usize>,
}

/// On-demand per-SST drill-down for one level restricted to a key range —
/// how the UI reaches SSTs in levels too large for summary detail. Pure
/// CPU over the cached manifest; no object-store requests.
#[utoipa::path(get, path = "/api/dbs/{db}/lsm/level", tag = "lsm", params(crate::routes::DbPathParam, LevelSliceParams), responses(
    (status = 200, description = "SSTs of one level overlapping a key range", body = LevelSliceDto),
    (status = 400, description = "Segment out of range", body = crate::dto::ErrorDto),
    (status = 404, description = "Unknown database or missing resource", body = crate::dto::ErrorDto),
))]
pub async fn level_slice(
    DbState(state): DbState,
    Query(params): Query<LevelSliceParams>,
) -> Result<Json<LevelSliceDto>, ApiError> {
    let limit = params.limit.unwrap_or(64).clamp(1, 200);
    let m = state.require_manifest(params.manifest_id).await?;
    let tree = match params.segment {
        None => convert::tree_dto(m.l0(), m.compacted()),
        Some(i) => {
            let segment = m.segments().get(i).ok_or_else(|| {
                ApiError::BadRequest(format!(
                    "segment {i} out of range ({} segments)",
                    m.segments().len()
                ))
            })?;
            convert::tree_dto(segment.l0(), segment.compacted())
        }
    };
    // Stored hex is lowercase; accept either case from the client.
    let start = params.start.unwrap_or_default().to_ascii_lowercase();
    let end = params.end.map(|e| e.to_ascii_lowercase());
    let (total, ssts) = summary::slice_level(&tree, params.run, &start, end.as_deref(), limit)
        .ok_or_else(|| {
            ApiError::NotFound(format!(
                "sorted run {} not in this manifest (possibly compacted away)",
                params.run.unwrap_or_default()
            ))
        })?;
    Ok(Json(LevelSliceDto {
        total,
        truncated: total > ssts.len(),
        ssts,
    }))
}
