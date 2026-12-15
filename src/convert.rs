use std::collections::{Bound, HashSet, VecDeque};
use std::ops::RangeBounds;

use chrono::{DateTime, Utc};
use slatedb::bytes::Bytes;
use slatedb::manifest::{SortedRun, SsTableHandle, SsTableView, VersionedManifest};
use slatedb::Checkpoint;
use ulid::Ulid;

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

pub fn sst_view_dto(v: &SsTableView) -> SstViewDto {
    let info = &v.sst.info;
    SstViewDto {
        view_id: v.id.to_string(),
        ulid: v.sst.id.value().to_string(),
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
        .filter(|v| seen.insert(&v.ulid))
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

pub(crate) fn tree_dto(l0: &VecDeque<SsTableView>, compacted: &[SortedRun]) -> TreeDto {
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

pub fn external_dbs(m: &VersionedManifest) -> Vec<ExternalDbDto> {
    m.external_dbs()
        .iter()
        .map(|e| ExternalDbDto {
            path: e.path.clone(),
            source_checkpoint_id: e.source_checkpoint_id.to_string(),
            final_checkpoint_id: e.final_checkpoint_id.map(|id| id.to_string()),
            sst_count: e.sst_ids.len(),
            detached: e.final_checkpoint_id.is_none(),
        })
        .collect()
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
        last_compacted_l0_sst_view_id: m.last_compacted_l0_sst_view_id().map(|u| u.to_string()),
        wal_object_store_uri: m.wal_object_store_uri().map(|s| s.to_string()),
        segment_extractor_name: m.segment_extractor_name().map(|s| s.to_string()),
        tree: tree_dto(m.l0(), m.compacted()),
        segments,
        checkpoints: m.checkpoints().iter().map(checkpoint_dto).collect(),
        external_dbs: external_dbs(m),
    }
}

/// Counts describe views and runs. Bytes count each physical file once,
/// even if multiple segments reference it.
pub fn manifest_totals(m: &VersionedManifest) -> ManifestTotals {
    let l0 = m
        .l0()
        .iter()
        .chain(m.segments().iter().flat_map(|s| s.l0()));
    let runs = m
        .compacted()
        .iter()
        .chain(m.segments().iter().flat_map(|s| s.compacted()));
    let mut seen = HashSet::new();
    let mut file_bytes = |view: &SsTableView| {
        if seen.insert(view.sst.id) {
            view.estimate_size()
        } else {
            0
        }
    };
    // Process all L0s first so files also present in a run count towards L0.
    let l0_count = l0.clone().count();
    let l0_bytes = l0.map(&mut file_bytes).sum::<u64>();
    let sorted_run_count = runs.clone().count();
    let compacted = runs.flat_map(SortedRun::sst_views);
    ManifestTotals {
        l0_count,
        l0_bytes,
        sorted_run_count,
        sst_count: l0_count + compacted.clone().count(),
        est_total_bytes: l0_bytes + compacted.map(file_bytes).sum::<u64>(),
    }
}

pub fn output_sst_dto(h: &SsTableHandle) -> OutputSstDto {
    OutputSstDto {
        ulid: h.id.value().to_string(),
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
        worker: c
            .worker()
            .map(|w| worker_dto(&w.worker_id, w.last_heartbeat_ms)),
        subcompactions: c
            .subcompactions()
            .iter()
            .enumerate()
            .map(|(index, sub)| SubcompactionDto {
                index,
                output_ssts: sub.output_ssts().iter().map(output_sst_dto).collect(),
            })
            .collect(),
        publication: None,
        active: c.active(),
    }
}

// Only sorted-run merges that reuse an input run can publish before the
// final commit. A worker heartbeat alone doesn't establish publication.
pub fn has_incremental_output(job: &CompactionDto) -> bool {
    job.status == "running"
        && !job.is_drain
        && job.sources.iter().all(|s| s.kind == "sorted_run")
        && job
            .destination
            .is_some_and(|dest| job.sources.iter().any(|s| s.id.parse() == Ok(dest)))
        && job.subcompactions.iter().any(|s| !s.output_ssts.is_empty())
}

fn published_outputs(job: &CompactionDto, destination: impl Iterator<Item = Ulid>) -> Vec<String> {
    let mut outputs: HashSet<Ulid> = job
        .subcompactions
        .iter()
        .flat_map(|s| &s.output_ssts)
        .filter_map(|file| file.ulid.parse().ok())
        .collect();
    // Several projected views can reference the same physical file.
    destination
        .filter(|id| outputs.remove(id))
        .map(|id| id.to_string())
        .collect()
}

pub fn add_publications(version: &mut VersionedCompactionsDto, manifest: &VersionedManifest) {
    for job in &mut version.compactions {
        if !has_incremental_output(job) {
            continue;
        }
        let runs = match &job.segment {
            Some(key) => {
                let Some(segment) = hex::decode(&key.hex)
                    .ok()
                    .and_then(|p| manifest.segment(&p))
                else {
                    continue;
                };
                segment.compacted()
            }
            None => manifest.compacted(),
        };
        let Some(run) = runs.iter().find(|run| Some(run.id) == job.destination) else {
            continue;
        };
        let files = run.sst_views().iter().map(|view| view.sst.id.value());
        job.publication = Some(CompactionPublicationDto {
            manifest_id: manifest.id(),
            sst_ulids: published_outputs(job, files),
        });
    }
}

pub fn versioned_compactions_dto(vc: &slatedb::VersionedCompactions) -> VersionedCompactionsDto {
    VersionedCompactionsDto {
        id: vc.id(),
        last_modified: None,
        compactor_epoch: vc.compactor_epoch(),
        compactions: vc.recent_compactions().map(compaction_dto).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incremental_publication_intersects_worker_output_with_distinct_destination_files() {
        let visible = Ulid::new();
        let mut job = CompactionDto {
            id: Ulid::new().to_string(),
            status: "running".into(),
            active: true,
            is_drain: false,
            segment: None,
            sources: vec![SourceDto {
                kind: "sorted_run".into(),
                id: "0".into(),
            }],
            destination: Some(0),
            bytes_processed: 0,
            output_ssts: vec![],
            worker: None,
            subcompactions: vec![],
            publication: None,
        };
        assert!(!has_incremental_output(&job));
        for (index, id) in [visible, Ulid::new()].into_iter().enumerate() {
            job.subcompactions.push(SubcompactionDto {
                index,
                output_ssts: vec![OutputSstDto {
                    ulid: id.to_string(),
                    est_bytes: 100,
                }],
            });
        }
        assert!(has_incremental_output(&job));
        let destination = [Ulid::new(), visible, visible];
        assert_eq!(
            published_outputs(&job, destination.into_iter()),
            [visible.to_string()]
        );
        assert!(published_outputs(&job, std::iter::empty()).is_empty());

        job.status = "compacted".into();
        assert!(!has_incremental_output(&job));
        job.status = "running".into();
        job.destination = Some(1);
        assert!(!has_incremental_output(&job));
        job.destination = Some(0);
        job.sources.push(SourceDto {
            kind: "l0".into(),
            id: Ulid::new().to_string(),
        });
        assert!(!has_incremental_output(&job));
    }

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
    fn split_views_count_once_per_file_across_runs_and_segments() {
        let file = ulid::Ulid::new().to_string();
        let view = |start: &[u8], end: &[u8]| SstViewDto {
            view_id: ulid::Ulid::new().to_string(),
            ulid: file.clone(),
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
            ulid: ulid::Ulid::new().to_string(),
            est_bytes: 20,
            ..view(b"g", b"m")
        };
        let tree = tree_from_views(vec![other.clone()], vec![run]);
        assert_eq!((tree.l0_bytes, tree.total_bytes), (20, 70));
        let segment = tree_from_views(vec![other, view(b"a", b"d"), view(b"e", b"f")], vec![]);
        assert_eq!(segment.l0_bytes, 70);
        assert_eq!(physical_bytes(tree.l0.iter().chain(&segment.l0)), 70);
        assert_eq!(serde_json::to_value(&segment.l0[1]).unwrap()["ulid"], file);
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
