use axum::extract::{Path, Query};
use axum::Json;
use serde::Deserialize;

use crate::convert;
use crate::diff::diff_manifests;
use crate::dto::{ManifestDiffDto, ManifestDto, ManifestIdDto, ManifestSummaryDto};
use crate::error::ApiError;
use crate::routes::DbState;

/// All retained manifest ids with timestamps, ascending. Served straight
/// from the cached listing — zero per-manifest GETs, unlike `list`.
#[utoipa::path(get, path = "/api/dbs/{db}/manifests/ids", tag = "manifests", params(crate::routes::DbPathParam), responses(
    (status = 200, description = "Every manifest version in the store, ascending (no content reads)", body = Vec<ManifestIdDto>),
    (status = 404, description = "Unknown database or missing resource", body = crate::dto::ErrorDto),
))]
pub async fn ids(DbState(state): DbState) -> Result<Json<Vec<ManifestIdDto>>, ApiError> {
    let entries = state.manifest_entries().await?;
    Ok(Json(
        entries
            .iter()
            .map(|e| ManifestIdDto {
                id: e.id,
                last_modified: e.last_modified,
            })
            .collect(),
    ))
}

#[derive(Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ListParams {
    start: Option<u64>,
    end: Option<u64>,
    limit: Option<usize>,
}

/// Manifest summaries, newest first. Each summary costs one manifest GET on
/// a cold cache, so the range is capped.
#[utoipa::path(get, path = "/api/dbs/{db}/manifests", operation_id = "list_manifests", tag = "manifests", params(crate::routes::DbPathParam, ListParams), responses(
    (status = 200, description = "Manifest summaries, newest first (each costs one manifest read; limit capped at 500)", body = Vec<ManifestSummaryDto>),
    (status = 404, description = "Unknown database or missing resource", body = crate::dto::ErrorDto),
))]
pub async fn list(
    DbState(state): DbState,
    Query(params): Query<ListParams>,
) -> Result<Json<Vec<ManifestSummaryDto>>, ApiError> {
    let entries = state.manifest_entries().await?;
    let limit = params.limit.unwrap_or(50).clamp(1, 500);
    let selected = entries
        .iter()
        .rev()
        .filter(|e| params.start.is_none_or(|s| e.id >= s) && params.end.is_none_or(|x| e.id <= x))
        .take(limit);
    let mut out = Vec::new();
    for entry in selected {
        // The manifest may have been GC'd between the LIST and this read.
        let Some(m) = state.manifest_by_id(entry.id).await? else {
            continue;
        };
        let totals = convert::manifest_totals(&m);
        out.push(ManifestSummaryDto {
            id: entry.id,
            last_modified: Some(entry.last_modified),
            writer_epoch: m.writer_epoch(),
            compactor_epoch: m.compactor_epoch(),
            l0_count: totals.l0_count,
            sorted_run_count: totals.sorted_run_count,
            sst_count: totals.sst_count,
            est_total_bytes: totals.est_total_bytes,
            checkpoint_count: m.checkpoints().len(),
        });
    }
    Ok(Json(out))
}

#[utoipa::path(get, path = "/api/dbs/{db}/manifests/{id}", operation_id = "get_manifest", tag = "manifests", params(crate::routes::DbPathParam, ("id" = String, Path, description = "Manifest id or latest")), responses(
    (status = 200, description = "One manifest version in full", body = ManifestDto),
    (status = 404, description = "Unknown database or missing resource", body = crate::dto::ErrorDto),
))]
pub async fn get_one(
    DbState(state): DbState,
    Path((_, id)): Path<(String, String)>,
) -> Result<Json<ManifestDto>, ApiError> {
    let version = if id == "latest" {
        None
    } else {
        Some(
            id.parse()
                .map_err(|_| ApiError::BadRequest(format!("invalid manifest id '{id}'")))?,
        )
    };
    let m = state.require_manifest(version).await?;
    Ok(Json(convert::manifest_dto(&m)))
}

#[derive(Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct DiffParams {
    a: u64,
    b: u64,
}

#[utoipa::path(get, path = "/api/dbs/{db}/manifests/diff", tag = "manifests", params(crate::routes::DbPathParam, DiffParams), responses(
    (status = 200, description = "Structural diff between two manifest versions", body = ManifestDiffDto),
    (status = 404, description = "Unknown database or missing resource", body = crate::dto::ErrorDto),
))]
pub async fn diff(
    DbState(state): DbState,
    Query(params): Query<DiffParams>,
) -> Result<Json<ManifestDiffDto>, ApiError> {
    let ma = state.require_manifest(Some(params.a)).await?;
    let mb = state.require_manifest(Some(params.b)).await?;
    Ok(Json(diff_manifests(
        &convert::manifest_dto(&ma),
        &convert::manifest_dto(&mb),
    )))
}
