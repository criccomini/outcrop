use axum::extract::Query;
use axum::Json;
use chrono::{DateTime, Utc};
use serde::Deserialize;

use crate::dto::{ObjectEntry, WalDto, WalSstDto, WalWriteStatsDto};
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

    let (observed_at, entries) = state.wal_snapshot().await?;
    // A writer can append after the manifest was published. Count actual
    // files above the boundary, even at or beyond next_wal_sst_id.
    let replay = &entries[entries.partition_point(|e| e.id <= m.replay_after_wal_id())..];
    let total_bytes = entries.iter().map(|e| e.size_bytes).sum();
    Ok(Json(WalDto {
        manifest_id: m.id(),
        next_wal_sst_id: m.next_wal_sst_id(),
        replay_after_wal_id: m.replay_after_wal_id(),
        replay_count: replay.len(),
        replay_bytes: replay.iter().map(|e| e.size_bytes).sum(),
        oldest_replay_at: replay.iter().map(|e| e.last_modified).min(),
        observed_at,
        last_write_at: entries.iter().map(|e| e.last_modified).max(),
        write_stats: write_stats(&entries, observed_at),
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

fn write_stats(entries: &[ObjectEntry<u64>], end: DateTime<Utc>) -> Vec<WalWriteStatsDto> {
    // Modification times need not follow file IDs. Use the same (start, end]
    // millisecond window as the chart, including when a listing is cached.
    let end = end.timestamp_millis();
    [30, 60, 180]
        .into_iter()
        .map(|seconds| {
            let start = end - i64::from(seconds) * 1000;
            let mut stats = WalWriteStatsDto {
                seconds,
                count: 0,
                bytes: 0,
            };
            for file in entries {
                let t = file.last_modified.timestamp_millis();
                if t > start && t <= end {
                    stats.count += 1;
                    stats.bytes += file.size_bytes;
                }
            }
            stats
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::AppState;
    use slatedb::object_store::{memory::InMemory, path::Path, ObjectStoreExt};
    use std::{sync::Arc, time::Duration};

    #[tokio::test]
    async fn replay_includes_new_writes_and_is_independent_of_the_page_limit() {
        let store = Arc::new(InMemory::new());
        let db = slatedb::Db::open("db", store.clone()).await.unwrap();
        db.close().await.unwrap();
        let state = Arc::new(AppState::new(
            "db".into(),
            "memory".into(),
            store.clone(),
            Duration::from_secs(60),
        ));
        let m = state.require_manifest(None).await.unwrap();
        let next = m.next_wal_sst_id();
        for id in [next, next + 2] {
            store
                .put(&Path::from(format!("db/wal/{id:020}.sst")), "abc".into())
                .await
                .unwrap();
        }
        let fetch = |limit| wal(DbState(state.clone()), Query(WalParams { limit }));
        let page = fetch(Some(1)).await.unwrap().0;
        let all = fetch(None).await.unwrap().0;
        assert_eq!(page.entries.len(), 1);
        assert_eq!(page.entries[0].id, next + 2);
        let replay: Vec<_> = all
            .entries
            .iter()
            .filter(|e| e.id > m.replay_after_wal_id())
            .collect();
        assert!(replay.len() >= 2);
        assert_eq!(page.replay_count, replay.len());
        assert_eq!(
            page.replay_bytes,
            replay.iter().map(|e| e.size_bytes).sum::<u64>()
        );
        assert_eq!(
            page.oldest_replay_at,
            replay.iter().map(|e| e.last_modified).min()
        );
        assert_eq!(page.observed_at, all.observed_at);
        assert_eq!(page.write_stats[0].count, all.entries.len());
        assert_eq!(page.write_stats[0].bytes, all.total_bytes);
    }

    #[test]
    fn write_windows_exclude_old_files_and_include_the_latest_instant() {
        let end = Utc::now();
        let entries = [0, 180, 30, 60, 1, -1].map(|age| ObjectEntry {
            id: 0,
            last_modified: end - chrono::Duration::seconds(age),
            size_bytes: 10,
        });
        let stats = write_stats(&entries, end);
        assert_eq!(
            stats
                .iter()
                .map(|s| (s.seconds, s.count, s.bytes))
                .collect::<Vec<_>>(),
            [(30, 2, 20), (60, 3, 30), (180, 4, 40)]
        );
    }
}
