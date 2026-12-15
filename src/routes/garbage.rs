use std::collections::{BTreeSet, HashSet};

use axum::Json;
use chrono::{DateTime, Utc};
use slatedb::manifest::VersionedManifest;
use ulid::Ulid;

use crate::dto::{GarbageDto, GcEventsDto};
use crate::error::ApiError;
use crate::garbage::{compute_garbage, CheckpointPin, GarbageInputs, ManifestRefs};
use crate::routes::DbState;
use crate::state::AppState;

/// Compacted-SST ULIDs referenced by a manifest's root tree and segments,
/// plus the WAL window it needs for replay.
fn manifest_refs(m: &VersionedManifest) -> ManifestRefs {
    let compacted = m.all_sst_views().map(|view| view.sst.id.value()).collect();
    ManifestRefs {
        id: m.id(),
        compacted,
        replay_after_wal_id: m.replay_after_wal_id(),
        next_wal_sst_id: m.next_wal_sst_id(),
    }
}

/// Newest L0 timestamp across the manifest's trees (root + segments),
/// falling back to the last-compacted L0 view id when a tree's L0 is
/// empty. Mirrors the GC's `newest_l0_dt`: SSTs newer than this may be L0
/// flushes the manifest hasn't caught up with, so the GC won't touch them.
fn newest_l0_dt(m: &VersionedManifest) -> DateTime<Utc> {
    let tree_dt = |l0: &std::collections::VecDeque<slatedb::manifest::SsTableView>,
                   last_compacted: Option<Ulid>| {
        if l0.is_empty() {
            last_compacted.map(|u| DateTime::<Utc>::from(u.datetime()))
        } else {
            l0.iter()
                .map(|v| DateTime::<Utc>::from(v.sst.id.value().datetime()))
                .max()
        }
    };
    let mut newest = tree_dt(m.l0(), m.last_compacted_l0_sst_view_id());
    for seg in m.segments() {
        newest = newest.max(tree_dt(seg.l0(), seg.last_compacted_l0_sst_view_id()));
    }
    newest.unwrap_or(DateTime::<Utc>::UNIX_EPOCH)
}

/// The instant past which the GC deletes nothing from `compacted/`
/// regardless of references: the min start time across the compactions
/// file (in-flight outputs land before the manifest references them; a
/// missing/empty file disables compaction-state-based deletion entirely),
/// capped by the newest-L0 barrier.
async fn gc_cutoff(state: &AppState, m: &VersionedManifest) -> Result<DateTime<Utc>, ApiError> {
    let compactor = state.compactor_state_dto().await?;
    let watermark = compactor
        .compactions
        .as_ref()
        .map(|vc| {
            vc.compactions
                .iter()
                .filter_map(|c| Ulid::from_string(&c.id).ok())
                .map(|u| DateTime::<Utc>::from(u.datetime()))
                .min()
                .unwrap_or(DateTime::<Utc>::UNIX_EPOCH)
        })
        .unwrap_or(DateTime::<Utc>::UNIX_EPOCH);
    Ok(watermark.min(newest_l0_dt(m)))
}

/// Deletions observed by diffing consecutive listing refreshes (the GC
/// itself leaves no record). Refreshes the listings first so the feed is
/// as current as a poll can make it.
#[utoipa::path(get, path = "/api/dbs/{db}/garbage/events", tag = "garbage", params(crate::routes::DbPathParam), responses(
    (status = 200, description = "Deletions observed by diffing consecutive listings (per-process, in-memory)", body = GcEventsDto),
    (status = 404, description = "Unknown database or missing resource", body = crate::dto::ErrorDto),
))]
pub async fn gc_events(DbState(state): DbState) -> Result<Json<GcEventsDto>, ApiError> {
    state.compacted_entries().await?;
    state.wal_entries().await?;
    state.manifest_entries().await?;
    let obs = state.gc_observer.lock().unwrap();
    Ok(Json(GcEventsDto {
        observing_since: obs.started_at(),
        events: obs.events().cloned().collect(),
    }))
}

#[utoipa::path(get, path = "/api/dbs/{db}/garbage", tag = "garbage", params(crate::routes::DbPathParam), responses(
    (status = 200, description = "Space-amplification report: live / pinned / reclaimable per object class", body = GarbageDto),
    (status = 404, description = "Unknown database or missing resource", body = crate::dto::ErrorDto),
))]
pub async fn garbage(DbState(state): DbState) -> Result<Json<GarbageDto>, ApiError> {
    let (m, manifest_listing) = state.manifest_snapshot().await?;

    let now = chrono::Utc::now();
    let mut live_checkpoint_count = 0;
    let mut expired_checkpoint_count = 0;
    let mut pinned_checkpoints: Vec<CheckpointPin> = Vec::new();
    let mut pinned_ids: BTreeSet<u64> = BTreeSet::new();
    for c in m.checkpoints() {
        if c.expire_time.is_some_and(|t| t <= now) {
            expired_checkpoint_count += 1;
            continue;
        }
        live_checkpoint_count += 1;
        pinned_checkpoints.push(CheckpointPin {
            id: c.id.to_string(),
            name: c.name.clone(),
            manifest_id: c.manifest_id,
            expire_time: c.expire_time,
        });
        if c.manifest_id != m.id() {
            pinned_ids.insert(c.manifest_id);
        }
    }

    let mut pinned = Vec::with_capacity(pinned_ids.len());
    for id in pinned_ids {
        // An immutable manifest can outlive the object in the LRU.
        if manifest_listing
            .binary_search_by_key(&id, |e| e.id)
            .is_err()
        {
            continue;
        }
        if let Some(pm) = state.manifest_by_id(id).await? {
            pinned.push(manifest_refs(&pm));
        }
    }
    let available: HashSet<u64> = pinned.iter().map(|r| r.id).collect();
    let dangling_checkpoint_count = pinned_checkpoints
        .iter()
        .filter(|cp| cp.manifest_id < m.id() && !available.contains(&cp.manifest_id))
        .count();

    let gc_cutoff = gc_cutoff(&state, &m).await?;
    let compacted_listing = state.compacted_entries_for(Some(&m)).await?;
    let wal_listing = state.wal_entries().await?;

    Ok(Json(compute_garbage(&GarbageInputs {
        latest: manifest_refs(&m),
        pinned,
        pinned_checkpoints,
        live_checkpoint_count,
        expired_checkpoint_count,
        dangling_checkpoint_count,
        compacted_listing: &compacted_listing,
        wal_listing: &wal_listing,
        manifest_listing: &manifest_listing,
        gc_cutoff,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use slatedb::object_store::{memory::InMemory, path::Path, ObjectStoreExt};
    use std::{sync::Arc, time::Duration};

    #[tokio::test]
    async fn a_cached_but_deleted_checkpoint_target_is_dangling() {
        let store = Arc::new(InMemory::new());
        let db = slatedb::Db::open("db", store.clone()).await.unwrap();
        db.close().await.unwrap();
        let state = Arc::new(AppState::new(
            "db".into(),
            "memory".into(),
            store.clone(),
            Duration::ZERO,
        ));
        let cp = state
            .admin
            .create_detached_checkpoint(&Default::default())
            .await
            .unwrap();
        // A second checkpoint targeting the same manifest must also count as
        // dangling once that manifest disappears.
        state
            .admin
            .create_detached_checkpoint(&slatedb::config::CheckpointOptions {
                source: Some(cp.id),
                ..Default::default()
            })
            .await
            .unwrap();
        let before = garbage(DbState(state.clone())).await.unwrap().0;
        assert_eq!(before.dangling_checkpoint_count, 0);
        store
            .delete(&Path::from(format!(
                "db/manifest/{:020}.manifest",
                cp.manifest_id
            )))
            .await
            .unwrap();
        let after = garbage(DbState(state)).await.unwrap().0;
        assert_eq!(after.dangling_checkpoint_count, 2);
        assert_eq!(
            after
                .pinners
                .iter()
                .filter(|p| p.manifest_id == cp.manifest_id && !p.manifest_available)
                .count(),
            2
        );
    }
}
