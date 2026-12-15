use std::sync::Arc;

use axum::extract::Query;
use axum::Json;
use serde::Deserialize;

use crate::convert;
use crate::diff::{diff_manifests, summarize_diff};
use crate::dto::{ActivityDto, ManifestDto};
use crate::error::ApiError;
use crate::routes::DbState;

#[derive(Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ListParams {
    limit: Option<usize>,
    /// Include transitions ending at or before this manifest ID.
    end: Option<u64>,
}

/// Recent manifest transitions, newest first: each item diffs a manifest
/// against its predecessor. Transitions are immutable, so each (a, b) pair
/// is computed once and served from the LRU after that — a steady-state
/// poll only pays for pairs that appeared since the last one.
#[utoipa::path(get, path = "/api/dbs/{db}/activity", operation_id = "list_activity", tag = "activity", params(crate::routes::DbPathParam, ListParams), responses(
    (status = 200, description = "Recent manifest transitions, newest first", body = Vec<ActivityDto>),
    (status = 404, description = "Unknown database or missing resource", body = crate::dto::ErrorDto),
))]
pub async fn list(
    DbState(state): DbState,
    Query(params): Query<ListParams>,
) -> Result<Json<Vec<Arc<ActivityDto>>>, ApiError> {
    // The cap must stay below the manifest LRU (256) so a cold fetch still
    // warms instead of thrashing it.
    let limit = params.limit.unwrap_or(20).clamp(1, 200);
    let entries = state.manifest_entries().await?;

    // Keep the same inclusive end as the manifest listing. The extra
    // predecessor supplies the transition at the bottom of the page.
    let end = entries.partition_point(|e| e.id <= params.end.unwrap_or(u64::MAX));
    let tail = &entries[end.saturating_sub(limit + 1)..end];
    let mut out = Vec::new();
    // On a cache miss both manifests convert; the carry reuses pair i's
    // `b` conversion as pair i+1's `a` during cold stretches.
    let mut carry: Option<(u64, ManifestDto)> = None;
    for i in 1..tail.len() {
        let key = (tail[i - 1].id, tail[i].id);
        if let Some(cached) = state.activity_cache.get(&key) {
            out.push(cached);
            carry = None;
            continue;
        }
        // A manifest may have been GC'd between the LIST and this read.
        let a = match carry.take() {
            Some((id, dto)) if id == key.0 => Some(dto),
            _ => state
                .manifest_by_id(key.0)
                .await?
                .map(|m| convert::manifest_dto(&m)),
        };
        let b = state
            .manifest_by_id(key.1)
            .await?
            .map(|m| convert::manifest_dto(&m));
        let (Some(a), Some(b)) = (a, b) else {
            carry = None;
            continue;
        };
        let dto = Arc::new(ActivityDto {
            a: key.0,
            b: key.1,
            at: tail[i].last_modified,
            diff: summarize_diff(&diff_manifests(&a, &b)),
        });
        state.activity_cache.put(key, dto.clone());
        out.push(dto);
        carry = Some((key.1, b));
    }
    out.reverse();
    Ok(Json(out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::AppState;
    use slatedb::object_store::{memory::InMemory, path::Path, ObjectStoreExt};
    use std::time::Duration;

    #[tokio::test]
    async fn pages_share_a_boundary_manifest_across_gaps() {
        let store = Arc::new(InMemory::new());
        let db = slatedb::Db::open("db", store.clone()).await.unwrap();
        db.close().await.unwrap();
        let state = Arc::new(AppState::new(
            "db".into(),
            "memory".into(),
            store.clone(),
            Duration::from_secs(60),
        ));
        let base = state.admin.read_manifest(None).await.unwrap().unwrap().id();
        let path = |id| Path::from(format!("db/manifest/{id:020}.manifest"));
        for id in [10, 20, 40, 50] {
            store.copy(&path(base), &path(base + id)).await.unwrap();
        }
        let page = |end| {
            list(
                DbState(state.clone()),
                Query(ListParams {
                    end,
                    limit: Some(2),
                }),
            )
        };
        let latest = page(None).await.unwrap().0;
        assert_eq!(latest.len(), 2);
        assert_eq!(latest[1].a, base + 20);
        for end in [base + 20, base + 39] {
            let older = page(Some(end)).await.unwrap().0;
            assert_eq!(older.len(), 2);
            assert_eq!(older[0].b, latest[1].a);
            assert_eq!(older[1].a, base);
        }
        assert!(page(Some(0)).await.unwrap().0.is_empty());
    }
}
