use std::collections::{Bound, HashSet, VecDeque};
use std::ops::RangeBounds;

use chrono::{DateTime, Utc};
use slatedb::bytes::Bytes;
use slatedb::manifest::{
    SortedRun, SsTableHandle, SsTableId, SsTableView, VersionedManifest,
};
use slatedb::Checkpoint;

use crate::dto::*;

pub fn key_dto(b: &[u8]) -> KeyDto {
    let utf8 = std::str::from_utf8(b)
        .ok()
        .filter(|s| !s.is_empty() && s.chars().all(|c| !c.is_control()))
        .map(|s| s.to_string());
    KeyDto {
        hex: hex::encode(b),
        utf8,
    }
}

fn bound_dto(b: Bound<&Bytes>) -> Option<BoundDto> {
    match b {
        Bound::Unbounded => None,
        Bound::Included(k) => Some(BoundDto {
            key: key_dto(k),
            inclusive: true,
        }),
        Bound::Excluded(k) => Some(BoundDto {
            key: key_dto(k),
            inclusive: false,
        }),
    }
}

fn range_dto<R: RangeBounds<Bytes>>(r: &R) -> RangeDto {
    RangeDto {
        start: bound_dto(r.start_bound()),
        end: bound_dto(r.end_bound()),
    }
}

pub fn sst_id_dto(id: &SsTableId) -> SstIdDto {
    SstIdDto::Compacted {
        ulid: id.value().to_string(),
    }
}

pub fn sst_view_dto(v: &SsTableView) -> SstViewDto {
    let info = &v.sst.info;
    SstViewDto {
        view_id: v.id.to_string(),
        sst_id: sst_id_dto(&v.sst.id),
        first_key: info.first_entry.as_deref().map(key_dto),
        last_key: info.last_entry.as_deref().map(key_dto),
        est_bytes: v.estimate_size(),
        compression: info
            .compression_codec
            .as_ref()
            .map(|c| format!("{c:?}").to_lowercase()),
        visible_range: v.visible_range().map(|r| range_dto(&r)),
    }
}

/// Incremental compaction can expose several views of one physical SST.
/// Each distinct file still occupies its entire estimated size.
pub fn physical_bytes<'a>(views: impl IntoIterator<Item = &'a SstViewDto>) -> u64 {
    let mut seen = HashSet::new();
    views
        .into_iter()
        .filter(|v| seen.insert(&v.sst_id))
        .map(|v| v.est_bytes)
        .sum()
}

fn sorted_run_dto(id: u32, ssts: Vec<SstViewDto>) -> SortedRunDto {
    SortedRunDto {
        id,
        est_bytes: physical_bytes(&ssts),
        ssts,
    }
}

fn tree_dto(l0: &VecDeque<SsTableView>, compacted: &[SortedRun]) -> TreeDto {
    let l0: Vec<_> = l0.iter().map(sst_view_dto).collect();
    let runs: Vec<_> = compacted
        .iter()
        .map(|r| sorted_run_dto(r.id, r.sst_views().iter().map(sst_view_dto).collect()))
        .collect();
    tree_from_views(l0, runs)
}

fn tree_from_views(l0: Vec<SstViewDto>, runs: Vec<SortedRunDto>) -> TreeDto {
    let l0_bytes = physical_bytes(&l0);
    let total_bytes = physical_bytes(l0.iter().chain(runs.iter().flat_map(|r| &r.ssts)));
    TreeDto {
        l0,
        runs,
        l0_bytes,
        total_bytes,
    }
}

pub fn checkpoint_dto(c: &Checkpoint) -> CheckpointDto {
    CheckpointDto {
        id: c.id.to_string(),
        name: c.name.clone(),
        manifest_id: c.manifest_id,
        create_time: c.create_time,
        expire_time: c.expire_time,
    }
}

pub fn manifest_dto(m: &VersionedManifest) -> ManifestDto {
    let segments: Vec<SegmentDto> = m
        .segments()
        .iter()
        .map(|seg| SegmentDto {
            prefix: key_dto(seg.prefix()),
            tree: tree_dto(seg.l0(), seg.compacted()),
        })
        .collect();
    let external_dbs: Vec<ExternalDbDto> = m
        .external_dbs()
        .iter()
        .map(|e| ExternalDbDto {
            path: e.path.clone(),
            source_checkpoint_id: e.source_checkpoint_id.to_string(),
            final_checkpoint_id: e.final_checkpoint_id.map(|id| id.to_string()),
            sst_count: e.sst_ids.len(),
            detached: e.final_checkpoint_id.is_none(),
        })
        .collect();
    ManifestDto {
        id: m.id(),
        initialized: m.initialized(),
        writer_epoch: m.writer_epoch(),
        compactor_epoch: m.compactor_epoch(),
        next_wal_sst_id: m.next_wal_sst_id(),
        replay_after_wal_id: m.replay_after_wal_id(),
        last_l0_seq: m.last_l0_seq(),
        last_l0_clock_tick: m.last_l0_clock_tick(),
        recent_snapshot_min_seq: m.recent_snapshot_min_seq(),
        last_compacted_l0_sst_view_id: m
            .last_compacted_l0_sst_view_id()
            .map(|u| u.to_string()),
        wal_object_store_uri: m.wal_object_store_uri().map(|s| s.to_string()),
        segment_extractor_name: m.segment_extractor_name().map(|s| s.to_string()),
        tree: tree_dto(m.l0(), m.compacted()),
        segments,
        checkpoints: m.checkpoints().iter().map(checkpoint_dto).collect(),
        external_dbs,
    }
}

/// Counts describe views and runs. Bytes count each physical file once,
/// even if multiple segments reference it.
pub fn manifest_totals(dto: &ManifestDto) -> (usize, usize, usize, u64, u64) {
    let trees = std::iter::once(&dto.tree).chain(dto.segments.iter().map(|s| &s.tree));
    let l0 = trees.clone().flat_map(|t| &t.l0);
    let runs = trees.flat_map(|t| &t.runs);
    let l0_count = l0.clone().count();
    let run_count = runs.clone().count();
    let sst_count = l0_count + runs.clone().map(|r| r.ssts.len()).sum::<usize>();
    let (l0_bytes, total_bytes) = if dto.segments.is_empty() {
        (dto.tree.l0_bytes, dto.tree.total_bytes)
    } else {
        let l0_bytes = physical_bytes(l0.clone());
        let total_bytes = physical_bytes(l0.chain(runs.flat_map(|r| &r.ssts)));
        (l0_bytes, total_bytes)
    };
    (l0_count, run_count, sst_count, l0_bytes, total_bytes)
}

pub fn output_sst_dto(h: &SsTableHandle) -> OutputSstDto {
    OutputSstDto {
        sst_id: sst_id_dto(&h.id),
        est_bytes: h.estimate_size(),
    }
}

fn worker_dto(id: &str, heartbeat_ms: u64) -> CompactionWorkerDto {
    let last_heartbeat = i64::try_from(heartbeat_ms)
        .ok()
        .filter(|&ms| ms > 0)
        .and_then(DateTime::<Utc>::from_timestamp_millis);
    CompactionWorkerDto {
        worker_id: id.to_owned(),
        last_heartbeat,
    }
}

pub fn compaction_dto(c: &slatedb::compactor::Compaction) -> CompactionDto {
    use slatedb::compactor::SourceId;
    let spec = c.spec();
    let segment = spec.segment();
    let sources = spec
        .sources()
        .iter()
        .map(|s| match s {
            SourceId::SortedRun(id) => SourceDto {
                kind: "sorted_run".to_string(),
                id: id.to_string(),
            },
            SourceId::SstView(ulid) => SourceDto {
                kind: "l0".to_string(),
                id: ulid.to_string(),
            },
        })
        .collect();
    CompactionDto {
        id: c.id().to_string(),
        status: format!("{:?}", c.status()).to_lowercase(),
        is_drain: spec.is_drain(),
        segment: (!segment.is_empty()).then(|| key_dto(segment)),
        sources,
        destination: spec.destination(),
        bytes_processed: c.bytes_processed(),
        output_ssts: c.output_ssts().iter().map(output_sst_dto).collect(),
        worker: c.worker().map(|w| worker_dto(&w.worker_id, w.last_heartbeat_ms)),
        subcompactions: c
            .subcompactions()
            .iter()
            .enumerate()
            .map(|(index, sub)| SubcompactionDto {
                index,
                output_ssts: sub.output_ssts().iter().map(output_sst_dto).collect(),
            })
            .collect(),
        active: c.active(),
    }
}

pub fn versioned_compactions_dto(
    vc: &slatedb::VersionedCompactions,
) -> VersionedCompactionsDto {
    VersionedCompactionsDto {
        id: vc.id(),
        compactor_epoch: vc.compactor_epoch(),
        compactions: vc.recent_compactions().map(compaction_dto).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_heartbeat_omits_unset_or_unrepresentable_times() {
        for ms in [0, i64::MAX as u64, u64::MAX] {
            assert_eq!(
                serde_json::to_value(worker_dto("w1", ms)).unwrap(),
                serde_json::json!({ "worker_id": "w1" })
            );
        }
        let worker = worker_dto("w1", 1_700_000_000_123);
        assert_eq!(
            worker.last_heartbeat.unwrap().timestamp_millis(),
            1_700_000_000_123
        );
    }

    #[test]
    fn sst_id_preserves_compacted_wire_format() {
        let ulid = ulid::Ulid::new();
        let dto = sst_id_dto(&SsTableId::new(ulid));
        assert_eq!(
            serde_json::to_value(dto).unwrap(),
            serde_json::json!({ "kind": "compacted", "ulid": ulid.to_string() })
        );
    }

    #[test]
    fn split_views_count_once_per_file_across_runs_and_segments() {
        let file = SsTableId::new(ulid::Ulid::new());
        let view = |start: &[u8], end: &[u8]| SstViewDto {
            view_id: ulid::Ulid::new().to_string(),
            sst_id: sst_id_dto(&file),
            first_key: Some(key_dto(b"a")),
            last_key: Some(key_dto(b"z")),
            est_bytes: 50,
            compression: None,
            visible_range: Some(range_dto(
                &(Bytes::copy_from_slice(start)..Bytes::copy_from_slice(end)),
            )),
        };
        let run = sorted_run_dto(1, vec![view(b"a", b"g"), view(b"m", b"z")]);
        assert_eq!(run.est_bytes, 50);
        let other = SstViewDto {
            sst_id: sst_id_dto(&SsTableId::new(ulid::Ulid::new())),
            est_bytes: 20,
            ..view(b"g", b"m")
        };
        let tree = tree_from_views(vec![other.clone()], vec![run]);
        assert_eq!((tree.l0_bytes, tree.total_bytes), (20, 70));
        let mut manifest = ManifestDto {
            id: 1,
            initialized: true,
            writer_epoch: 1,
            compactor_epoch: 1,
            next_wal_sst_id: 1,
            replay_after_wal_id: 0,
            last_l0_seq: 0,
            last_l0_clock_tick: 0,
            recent_snapshot_min_seq: 0,
            last_compacted_l0_sst_view_id: None,
            wal_object_store_uri: None,
            segment_extractor_name: None,
            tree,
            segments: vec![],
            checkpoints: vec![],
            external_dbs: vec![],
        };
        assert_eq!(manifest_totals(&manifest), (1, 1, 3, 20, 70));
        manifest.segments.push(SegmentDto {
            prefix: key_dto(b"seg/"),
            tree: tree_from_views(vec![other, view(b"a", b"d"), view(b"e", b"f")], vec![]),
        });
        assert_eq!(manifest.segments[0].tree.l0_bytes, 70);
        assert_eq!(manifest_totals(&manifest), (4, 1, 6, 70, 70));
    }

    #[test]
    fn key_dto_printable_utf8() {
        let k = key_dto(b"user:0001");
        assert_eq!(k.hex, hex::encode(b"user:0001"));
        assert_eq!(k.utf8.as_deref(), Some("user:0001"));
    }

    #[test]
    fn key_dto_binary_has_no_utf8() {
        let k = key_dto(&[0xff, 0x00, 0x01]);
        assert_eq!(k.hex, "ff0001");
        assert_eq!(k.utf8, None);
    }

    #[test]
    fn key_dto_control_chars_have_no_utf8() {
        let k = key_dto(b"a\nb");
        assert_eq!(k.utf8, None);
    }

    #[test]
    fn key_dto_empty() {
        let k = key_dto(b"");
        assert_eq!(k.hex, "");
        assert_eq!(k.utf8, None);
    }
}
