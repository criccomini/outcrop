use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::Json;
use serde::Deserialize;
use ulid::Ulid;

use crate::convert::key_dto;
use crate::dto::{BlockIndexDto, BlockMetaDto, SstDetailDto, SstInfoDto, SstStatsDto};
use crate::error::ApiError;
use crate::registry::Registry;
use crate::routes::DbState;
use crate::state::AppState;

/// Cap on block-index entries returned; large SSTs can have tens of
/// thousands of blocks.
const MAX_INDEX_BLOCKS: usize = 2000;

#[derive(Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct SstParams {
    /// Number of block-index entries to return (default and maximum 2000).
    block_limit: Option<usize>,
}

pub(super) enum SstOwner {
    Found(Arc<AppState>),
    OutOfScope,
}

/// A shallow clone keeps inherited files in their original DBs. Only
/// follow a manifest's reference to a DB discovered in the same store,
/// so a clone cannot extend the dashboard's configured scope.
pub(super) async fn sst_owner(
    registry: &Registry,
    db: &str,
    state: Arc<AppState>,
    ulid: Ulid,
) -> Result<SstOwner, ApiError> {
    if let Some(manifest) = state.latest_manifest().await? {
        if let Some(parent) = manifest
            .external_dbs()
            .iter()
            .find(|ext| ext.sst_ids.iter().any(|id| id.value() == ulid))
        {
            return Ok(
                match db
                    .split_once(':')
                    .and_then(|(store, _)| registry.state_for(&format!("{store}:{}", parent.path)))
                {
                    Some(owner) => SstOwner::Found(owner),
                    None => SstOwner::OutOfScope,
                },
            );
        }
    }
    Ok(SstOwner::Found(state))
}

#[utoipa::path(get, path = "/api/dbs/{db}/ssts/{ulid}", operation_id = "get_sst", tag = "ssts", params(crate::routes::DbPathParam, ("ulid" = String, Path, description = "Compacted SST ULID"), SstParams), responses(
    (status = 200, description = "SST metadata, stats and block index", body = SstDetailDto),
    (status = 400, description = "Invalid ULID", body = crate::dto::ErrorDto),
    (status = 404, description = "Unknown database or missing resource", body = crate::dto::ErrorDto),
))]
pub async fn get_one(
    DbState(state): DbState,
    State(registry): State<Arc<Registry>>,
    Path((db, ulid_str)): Path<(String, String)>,
    Query(params): Query<SstParams>,
) -> Result<Json<Arc<SstDetailDto>>, ApiError> {
    let limit = params
        .block_limit
        .unwrap_or(MAX_INDEX_BLOCKS)
        .min(MAX_INDEX_BLOCKS);
    let ulid = Ulid::from_string(&ulid_str)
        .map_err(|_| ApiError::BadRequest(format!("invalid SST ULID '{ulid_str}'")))?;
    let state = match sst_owner(&registry, &db, state, ulid).await? {
        SstOwner::Found(owner) => owner,
        SstOwner::OutOfScope => {
            return Err(ApiError::NotFound(format!(
                "SST {ulid} belongs to a parent database outside the configured scan scope"
            )));
        }
    };

    if let Some(detail) = state.sst_details.get(&ulid) {
        return Ok(Json(apply_block_limit(detail, limit)));
    }

    let file = state.sst_reader.open(ulid).await.map_err(|e| {
        // The underlying error embeds object-store details (e.g. local
        // filesystem paths); log it server-side, don't return it.
        tracing::debug!("opening SST {ulid}: {e}");
        ApiError::NotFound(format!("SST {ulid} could not be opened (possibly GC'd)"))
    })?;

    let meta = file.metadata().await.map_err(ApiError::from)?;
    // Stats blocks may be absent in SSTs written by older format versions;
    // tolerate read failures rather than failing the whole drill-down.
    let stats = file.stats().await.ok().flatten();
    let index = file.index().await.map_err(ApiError::from)?;

    let info = file.info();
    let detail = SstDetailDto {
        ulid: ulid.to_string(),
        location: meta.metadata.location.to_string(),
        size_bytes: meta.metadata.size,
        last_modified: meta.metadata.last_modified,
        info: SstInfoDto {
            first_key: info.first_entry.as_deref().map(key_dto),
            last_key: info.last_entry.as_deref().map(key_dto),
            index_offset: info.index_offset,
            index_len: info.index_len,
            filter_offset: info.filter_offset,
            filter_len: info.filter_len,
            stats_offset: info.stats_offset,
            stats_len: info.stats_len,
            compression: info
                .compression_codec
                .as_ref()
                .map(|c| format!("{c:?}").to_lowercase()),
            sst_type: format!("{:?}", info.sst_type).to_lowercase(),
            filter_format: format!("{:?}", info.filter_format).to_lowercase(),
        },
        stats: stats.map(|s| SstStatsDto {
            num_puts: s.num_puts,
            num_deletes: s.num_deletes,
            num_merges: s.num_merges,
            num_rows: s.num_rows(),
            raw_key_bytes: s.raw_key_size,
            raw_val_bytes: s.raw_val_size,
            block_count: s.block_stats.len(),
        }),
        index: BlockIndexDto {
            total_blocks: index.len(),
            truncated: index.len() > MAX_INDEX_BLOCKS,
            blocks: index
                .iter()
                .take(MAX_INDEX_BLOCKS)
                .map(|(offset, first_key)| BlockMetaDto {
                    offset,
                    first_key: key_dto(first_key),
                })
                .collect(),
        },
    };

    let detail = Arc::new(detail);
    state.sst_details.put(ulid, detail.clone());
    Ok(Json(apply_block_limit(detail, limit)))
}

fn apply_block_limit(detail: Arc<SstDetailDto>, limit: usize) -> Arc<SstDetailDto> {
    if limit >= detail.index.blocks.len() {
        return detail;
    }
    let mut sliced = (*detail).clone();
    sliced.index.blocks.truncate(limit);
    sliced.index.truncated = sliced.index.total_blocks > sliced.index.blocks.len();
    Arc::new(sliced)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::DateTime;

    fn sample_detail(total_blocks: usize, stored_blocks: usize) -> Arc<SstDetailDto> {
        Arc::new(SstDetailDto {
            ulid: Ulid::nil().to_string(),
            location: "db/compacted/test.sst".into(),
            size_bytes: 1024,
            last_modified: DateTime::UNIX_EPOCH,
            info: SstInfoDto {
                first_key: None,
                last_key: None,
                index_offset: 0,
                index_len: 0,
                filter_offset: 0,
                filter_len: 0,
                stats_offset: 0,
                stats_len: 0,
                compression: None,
                sst_type: "compacted".into(),
                filter_format: "legacy".into(),
            },
            stats: None,
            index: BlockIndexDto {
                total_blocks,
                truncated: total_blocks > stored_blocks,
                blocks: (0..stored_blocks)
                    .map(|i| BlockMetaDto {
                        offset: i as u64,
                        first_key: key_dto(&[i as u8]),
                    })
                    .collect(),
            },
        })
    }

    #[test]
    fn block_limit_reuses_arc_or_truncates_and_updates_flag() {
        let full = sample_detail(5, 5);
        assert!(Arc::ptr_eq(&full, &apply_block_limit(full.clone(), 5)));
        assert!(Arc::ptr_eq(&full, &apply_block_limit(full.clone(), 200)));

        let partial = apply_block_limit(full.clone(), 2);
        assert_eq!(partial.index.blocks.len(), 2);
        assert_eq!(partial.index.total_blocks, 5);
        assert!(partial.index.truncated);

        let empty = apply_block_limit(full, 0);
        assert!(empty.index.blocks.is_empty());
        assert!(empty.index.truncated);

        let capped = sample_detail(5000, MAX_INDEX_BLOCKS);
        let unchanged = apply_block_limit(capped.clone(), MAX_INDEX_BLOCKS);
        assert!(Arc::ptr_eq(&capped, &unchanged));
        assert!(unchanged.index.truncated);

        let sliced = apply_block_limit(capped, 200);
        assert_eq!(sliced.index.blocks.len(), 200);
        assert_eq!(sliced.index.total_blocks, 5000);
        assert!(sliced.index.truncated);
    }
}
