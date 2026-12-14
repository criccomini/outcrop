//! Pure aggregation for the summary-first LSM endpoint: per-level rollups
//! plus a bucketed key-coverage histogram, so the payload stays
//! O(levels × buckets) for arbitrarily large trees instead of O(SSTs).

use crate::dto::{
    KeyDto, LevelSummaryDto, LsmSummaryDto, ManifestDto, SegmentMetaDto, SstViewDto, TreeDto,
};

struct EffectiveBounds<'a> {
    start: &'a KeyDto,
    start_inclusive: bool,
    end: &'a KeyDto,
    end_inclusive: bool,
}

/// Intersect the inclusive physical bounds with the projection from a
/// range clone or incremental compaction. A projection can exclude a key
/// even when it coincides with the first or last key in the file.
/// Hex strings compare in byte order, so string comparison is key order.
fn effective_bounds(sst: &SstViewDto) -> Option<EffectiveBounds<'_>> {
    let mut b = EffectiveBounds {
        start: sst.first_key.as_ref()?,
        start_inclusive: true,
        end: sst.last_key.as_ref()?,
        end_inclusive: true,
    };
    if let Some(r) = &sst.visible_range {
        if let Some(s) = &r.start {
            if s.key.hex >= b.start.hex {
                b.start = &s.key;
                b.start_inclusive = s.inclusive;
            }
        }
        if let Some(e) = &r.end {
            if e.key.hex <= b.end.hex {
                b.end = &e.key;
                b.end_inclusive = e.inclusive;
            }
        }
    }
    (b.start.hex < b.end.hex || (b.start.hex == b.end.hex && b.start_inclusive && b.end_inclusive))
        .then_some(b)
}

/// Levels at or below this SST count ship per-SST detail.
pub const DETAIL_CAP: usize = 64;
/// Key-space buckets in each coverage histogram.
pub const BUCKETS: usize = 96;
/// Boundary keys are sampled down to this many before ranking; bucket
/// resolution only needs ~BUCKETS distinct edges, so this is generous.
const MAX_BOUNDARY_SAMPLE: usize = 8192;

/// Summarize `m` viewed at `segment` (None = root tree). Returns None when
/// the segment index is out of range.
pub fn summarize(m: &ManifestDto, segment: Option<usize>) -> Option<LsmSummaryDto> {
    let root_sst_count = tree_sst_count(&m.tree);
    // Auto-pick: a segmented DB with an empty root tree opens on its first
    // segment, since the root view would always be blank.
    let segment = match segment {
        Some(i) if i >= m.segments.len() => return None,
        Some(i) => Some(i),
        None if root_sst_count == 0 && !m.segments.is_empty() => Some(0),
        None => None,
    };
    let tree = match segment {
        Some(i) => &m.segments[i].tree,
        None => &m.tree,
    };
    let (levels, bucket_keys) = summarize_tree(tree, BUCKETS, DETAIL_CAP);
    Some(LsmSummaryDto {
        manifest_id: m.id,
        segment_extractor_name: m.segment_extractor_name.clone(),
        segments: m
            .segments
            .iter()
            .map(|s| SegmentMetaDto {
                prefix: s.prefix.clone(),
                sst_count: tree_sst_count(&s.tree),
                est_bytes: s.tree.total_bytes,
            })
            .collect(),
        segment,
        root_sst_count,
        buckets: BUCKETS,
        bucket_keys,
        levels,
        total_bytes: tree.total_bytes,
        l0_bytes: tree.l0_bytes,
    })
}

fn tree_sst_count(t: &TreeDto) -> usize {
    t.l0.len() + t.runs.iter().map(|r| r.ssts.len()).sum::<usize>()
}

/// SSTs of one level (L0 when `run` is None, else that sorted run) whose
/// effective (visibility-clamped) key range overlaps `[start, end]` — hex
/// bounds as in `KeyDto::hex`, `None` end = unbounded. Returns the
/// overlapping total and at most `cap` of them; None when the run id
/// doesn't exist in the tree.
pub fn slice_level(
    tree: &TreeDto,
    run: Option<u32>,
    start: &str,
    end: Option<&str>,
    cap: usize,
) -> Option<(usize, Vec<SstViewDto>)> {
    let ssts: &[SstViewDto] = match run {
        None => &tree.l0,
        Some(id) => &tree.runs.iter().find(|r| r.id == id)?.ssts,
    };
    let hits: Vec<&SstViewDto> = ssts
        .iter()
        .filter(|s| {
            effective_bounds(s).is_some_and(|b| {
                let first = b.start.hex.as_str();
                let last = b.end.hex.as_str();
                (last > start || (last == start && b.end_inclusive))
                    && end.is_none_or(|e| first < e || (first == e && b.start_inclusive))
            })
        })
        .collect();
    let total = hits.len();
    Some((total, hits.into_iter().take(cap).cloned().collect()))
}

/// One level per L0 + sorted run, each with a coverage histogram over the
/// tree's key space, rank-scaled by distinct SST boundary keys (the same
/// scaling the per-SST view uses) so skewed keyspaces stay readable.
fn summarize_tree(
    tree: &TreeDto,
    buckets: usize,
    detail_cap: usize,
) -> (Vec<LevelSummaryDto>, Vec<KeyDto>) {
    struct Src<'a> {
        label: String,
        run_id: Option<u32>,
        is_l0: bool,
        ssts: &'a [SstViewDto],
        bytes: u64,
    }
    let mut srcs = vec![Src {
        label: "L0".to_string(),
        run_id: None,
        is_l0: true,
        ssts: &tree.l0,
        bytes: tree.l0_bytes,
    }];
    for r in &tree.runs {
        srcs.push(Src {
            label: format!("SR {}", r.id),
            run_id: Some(r.id),
            is_l0: false,
            ssts: &r.ssts,
            bytes: r.est_bytes,
        });
    }

    // Distinct boundary keys (visibility-clamped), sorted. Hex strings
    // compare in byte order.
    let mut boundaries: Vec<&KeyDto> = srcs
        .iter()
        .flat_map(|s| s.ssts.iter())
        .filter_map(effective_bounds)
        .flat_map(|b| [b.start, b.end])
        .collect();
    boundaries.sort_by(|a, b| a.hex.cmp(&b.hex));
    boundaries.dedup_by(|a, b| a.hex == b.hex);
    if boundaries.len() > MAX_BOUNDARY_SAMPLE {
        let n = boundaries.len();
        boundaries = (0..MAX_BOUNDARY_SAMPLE)
            .map(|i| boundaries[i * (n - 1) / (MAX_BOUNDARY_SAMPLE - 1)])
            .collect();
    }
    let n = boundaries.len();

    let levels = srcs
        .iter()
        .map(|src| {
            let coverage = level_coverage(src.ssts, &boundaries, buckets);
            LevelSummaryDto {
                label: src.label.clone(),
                run_id: src.run_id,
                is_l0: src.is_l0,
                sst_count: src.ssts.len(),
                est_bytes: src.bytes,
                coverage,
                ssts: (src.ssts.len() <= detail_cap).then(|| src.ssts.to_vec()),
            }
        })
        .collect();

    // Bucket edges for tooltips, at evenly spaced ranks.
    let bucket_keys = if n == 0 {
        Vec::new()
    } else {
        (0..=buckets)
            .map(|i| boundaries[i * (n - 1) / buckets].clone())
            .collect()
    };
    (levels, bucket_keys)
}

/// Maximum point depth per bucket. Sweep the actual keys before rounding
/// to histogram positions. Sampling can map both ends of a short interval
/// to one rank, but disjoint intervals must still have a depth of one.
fn level_coverage(ssts: &[SstViewDto], boundaries: &[&KeyDto], buckets: usize) -> Vec<u32> {
    enum Event {
        Start(bool),
        End(bool),
    }
    let mut events = Vec::with_capacity(2 * ssts.len());
    for b in ssts.iter().filter_map(effective_bounds) {
        events.push((&b.start.hex, Event::Start(b.start_inclusive)));
        events.push((&b.end.hex, Event::End(b.end_inclusive)));
    }
    events.sort_unstable_by_key(|(key, _)| *key);

    let mut coverage = vec![0u32; buckets];
    let mut gap = 0;
    let mut prev_bucket = 0;
    let span = boundaries.len().saturating_sub(1).max(1);
    for group in events.chunk_by(|a, b| a.0 == b.0) {
        let key = group[0].0;
        let rank = boundaries.partition_point(|k| &k.hex < key);
        let bucket = (rank * buckets / span).min(buckets - 1);
        if gap > 0 {
            // The open gap ends just before this key. When the key lies
            // exactly on a bucket edge, leave the next bucket untouched.
            let stop = (rank * buckets).div_ceil(span).max(prev_bucket + 1);
            for depth in &mut coverage[prev_bucket..stop] {
                *depth = (*depth).max(gap);
            }
        }

        // Exclusive ends leave and inclusive starts enter at this key.
        // Inclusive ends leave and exclusive starts enter just after it.
        let (mut incl_starts, mut excl_starts, mut incl_ends, mut excl_ends) = (0, 0, 0, 0);
        for (_, event) in group {
            match event {
                Event::Start(true) => incl_starts += 1,
                Event::Start(false) => excl_starts += 1,
                Event::End(true) => incl_ends += 1,
                Event::End(false) => excl_ends += 1,
            }
        }
        let point = gap - excl_ends + incl_starts;
        coverage[bucket] = coverage[bucket].max(point);
        gap = point - incl_ends + excl_starts;
        prev_bucket = bucket;
    }
    coverage
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dto::{BoundDto, RangeDto, SegmentDto, SortedRunDto, SstIdDto};

    fn key(s: &str) -> KeyDto {
        KeyDto {
            hex: hex::encode(s),
            utf8: Some(s.to_string()),
        }
    }

    fn sst(first: &str, last: &str, bytes: u64) -> SstViewDto {
        SstViewDto {
            view_id: format!("{first}-{last}"),
            sst_id: SstIdDto::Compacted {
                ulid: "01ARZ3NDEKTSV4RRFFQ69G5FAV".to_string(),
            },
            first_key: Some(key(first)),
            last_key: Some(key(last)),
            est_bytes: bytes,
            compression: None,
            visible_range: None,
        }
    }

    fn tree(l0: Vec<SstViewDto>, runs: Vec<SortedRunDto>) -> TreeDto {
        let l0_bytes = l0.iter().map(|s| s.est_bytes).sum::<u64>();
        let total_bytes = l0_bytes + runs.iter().map(|r| r.est_bytes).sum::<u64>();
        TreeDto {
            l0,
            runs,
            l0_bytes,
            total_bytes,
        }
    }

    fn run(id: u32, ssts: Vec<SstViewDto>) -> SortedRunDto {
        let est_bytes = ssts.iter().map(|s| s.est_bytes).sum();
        SortedRunDto {
            id,
            est_bytes,
            ssts,
        }
    }

    fn manifest(tree: TreeDto, segments: Vec<SegmentDto>) -> ManifestDto {
        ManifestDto {
            id: 7,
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
            segments,
            checkpoints: vec![],
            external_dbs: vec![],
        }
    }

    fn visible(mut s: SstViewDto, start: Option<&str>, end: Option<&str>) -> SstViewDto {
        let bound = |k: &str| BoundDto {
            key: key(k),
            inclusive: true,
        };
        s.visible_range = Some(RangeDto {
            start: start.map(bound),
            end: end.map(bound),
        });
        s
    }

    fn projected(start: &str, start_inclusive: bool, end: &str, end_inclusive: bool) -> SstViewDto {
        let mut view = sst("a", "z", 10);
        view.view_id = format!("{start}-{end}");
        view.visible_range = Some(RangeDto {
            start: Some(BoundDto {
                key: key(start),
                inclusive: start_inclusive,
            }),
            end: Some(BoundDto {
                key: key(end),
                inclusive: end_inclusive,
            }),
        });
        view
    }

    #[test]
    fn adjacent_projections_share_a_boundary_without_overlapping() {
        let left = projected("a", true, "g", false);
        let right = projected("g", true, "z", true);
        let t = tree(vec![], vec![run(1, vec![left, right.clone()])]);
        let (levels, _) = summarize_tree(&t, 8, 64);
        assert_eq!(levels[1].coverage, vec![1; 8]);
        assert_eq!(
            slice_level(&t, Some(1), &key("g").hex, Some(&key("z").hex), 10),
            Some((1, vec![right]))
        );
    }

    #[test]
    fn split_views_leave_a_gap_and_an_empty_input_run_stays_visible() {
        let left = projected("a", true, "g", false);
        let right = projected("m", true, "z", true);
        let t = tree(vec![], vec![run(1, vec![left, right]), run(2, vec![])]);
        let (levels, _) = summarize_tree(&t, 12, 64);
        assert_eq!(levels[1].coverage, vec![1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 1, 1]);
        assert_eq!(
            slice_level(&t, Some(1), &key("g").hex, Some(&key("l").hex), 10),
            Some((0, vec![]))
        );
        let empty = &levels[2];
        assert_eq!(empty.run_id, Some(2));
        assert_eq!((empty.sst_count, empty.est_bytes), (0, 0));
        assert_eq!(empty.coverage, vec![0; 12]);
    }

    #[test]
    fn exclusive_start_does_not_overlap_an_inclusive_end() {
        let left = projected("a", true, "g", true);
        let right = projected("g", false, "z", true);
        let t = tree(vec![left.clone(), right], vec![]);
        let (levels, _) = summarize_tree(&t, 8, 64);
        assert_eq!(levels[0].coverage, vec![1; 8]);
        assert_eq!(
            slice_level(&t, None, "", Some(&key("g").hex), 10),
            Some((1, vec![left]))
        );
    }

    #[test]
    fn inclusive_projections_overlap_only_at_the_shared_key() {
        let left = projected("a", true, "g", true);
        let right = projected("g", true, "z", true);
        let t = tree(vec![left, right], vec![]);
        let (levels, _) = summarize_tree(&t, 8, 64);
        assert_eq!(levels[0].coverage, vec![1, 1, 1, 1, 2, 1, 1, 1]);
    }

    #[test]
    fn projection_at_a_single_key_must_include_both_ends() {
        for (start, end) in [("g", "g"), ("a", "a"), ("z", "z")] {
            assert!(effective_bounds(&projected(start, true, end, true)).is_some());
            assert!(effective_bounds(&projected(start, false, end, true)).is_none());
            assert!(effective_bounds(&projected(start, true, end, false)).is_none());
        }
        assert!(effective_bounds(&projected("m", true, "g", true)).is_none());
        let wide = projected("0", false, "zz", false);
        let clipped = effective_bounds(&wide).unwrap();
        assert!(clipped.start_inclusive && clipped.end_inclusive);
    }

    #[test]
    fn visible_range_clamps_coverage_to_the_projection() {
        // A clone of range c..f over an SST physically spanning a..z: the
        // histogram must span c..f, not the parent's whole keyspace.
        let t = tree(
            vec![visible(sst("a", "z", 10), Some("c"), Some("f"))],
            vec![],
        );
        let (levels, edges) = summarize_tree(&t, 8, 64);
        assert_eq!(edges[0].utf8.as_deref(), Some("c"));
        assert_eq!(edges[8].utf8.as_deref(), Some("f"));
        assert!(levels[0].coverage.iter().all(|&d| d == 1));
    }

    #[test]
    fn fully_projected_out_sst_contributes_nothing() {
        // Physical a..b but only x.. is visible: nothing of it is readable.
        let t = tree(vec![visible(sst("a", "b", 10), Some("x"), None)], vec![]);
        let (levels, edges) = summarize_tree(&t, 8, 64);
        assert_eq!(levels[0].sst_count, 1);
        assert!(levels[0].coverage.iter().all(|&d| d == 0));
        assert!(edges.is_empty());
    }

    #[test]
    fn overlapping_l0_depth_adds_up() {
        let t = tree(
            vec![sst("a", "z", 10), sst("a", "z", 10), sst("a", "m", 10)],
            vec![],
        );
        let (levels, edges) = summarize_tree(&t, 10, 64);
        assert_eq!(levels.len(), 1);
        let cov = &levels[0].coverage;
        // Both full-span SSTs cover every bucket; "a".."m" adds depth at
        // the low end only.
        assert_eq!(cov[0], 3);
        assert_eq!(cov[9], 2);
        assert!(cov.iter().all(|&d| d >= 2));
        assert_eq!(edges.len(), 11);
        assert_eq!(edges[0].utf8.as_deref(), Some("a"));
        assert_eq!(edges[10].utf8.as_deref(), Some("z"));
    }

    #[test]
    fn disjoint_sorted_run_depth_is_at_most_one() {
        let t = tree(
            vec![],
            vec![run(
                0,
                vec![sst("a", "f", 5), sst("g", "m", 5), sst("n", "z", 5)],
            )],
        );
        let (levels, _) = summarize_tree(&t, 12, 64);
        let sr = &levels[1];
        assert_eq!(sr.label, "SR 0");
        assert_eq!(sr.run_id, Some(0));
        assert!(sr.coverage.iter().all(|&d| d <= 1));
        assert!(sr.coverage.iter().any(|&d| d == 1));
    }

    #[test]
    fn detail_cap_strips_per_sst_lists() {
        let big: Vec<SstViewDto> = (0..5)
            .map(|i| sst(&format!("k{i:02}a"), &format!("k{i:02}z"), 1))
            .collect();
        let t = tree(vec![sst("a", "b", 1)], vec![run(0, big)]);
        let (levels, _) = summarize_tree(&t, 8, 2);
        assert!(levels[0].ssts.is_some(), "small L0 keeps detail");
        assert!(levels[1].ssts.is_none(), "run over cap drops detail");
        assert_eq!(levels[1].sst_count, 5);
    }

    #[test]
    fn empty_tree_summarizes_to_zeroes() {
        let t = tree(vec![], vec![]);
        let (levels, edges) = summarize_tree(&t, 8, 64);
        assert_eq!(levels.len(), 1);
        assert_eq!(levels[0].sst_count, 0);
        assert!(levels[0].coverage.iter().all(|&d| d == 0));
        assert_eq!(levels[0].ssts.as_deref(), Some(&[][..]));
        assert!(edges.is_empty());
    }

    #[test]
    fn boundary_sampling_keeps_extremes() {
        // > MAX_BOUNDARY_SAMPLE distinct boundaries forces the sample path.
        let ssts: Vec<SstViewDto> = (0..5000)
            .map(|i| sst(&format!("k{:06}", i * 2), &format!("k{:06}", i * 2 + 1), 1))
            .collect();
        let t = tree(vec![], vec![run(0, ssts)]);
        let (levels, edges) = summarize_tree(&t, BUCKETS, 64);
        assert_eq!(edges.len(), BUCKETS + 1);
        assert_eq!(edges[0].utf8.as_deref(), Some("k000000"));
        assert_eq!(edges[BUCKETS].utf8.as_deref(), Some("k009999"));
        // Two distinct boundaries can map to one sampled rank. Disjoint
        // files must still be one deep, even with both endpoints excluded.
        assert_eq!(levels[1].coverage, vec![1; BUCKETS]);
        let views = (0..5000)
            .map(|i| {
                projected(
                    &format!("k{:06}", i * 2),
                    false,
                    &format!("k{:06}", i * 2 + 1),
                    false,
                )
            })
            .collect();
        let (levels, _) = summarize_tree(&tree(vec![], vec![run(0, views)]), BUCKETS, 64);
        assert_eq!(levels[1].coverage, vec![1; BUCKETS]);
    }

    #[test]
    fn summarize_picks_root_by_default() {
        let m = manifest(tree(vec![sst("a", "z", 5)], vec![]), vec![]);
        let s = summarize(&m, None).unwrap();
        assert_eq!(s.segment, None);
        assert_eq!(s.root_sst_count, 1);
        assert_eq!(s.manifest_id, 7);
        assert_eq!(s.buckets, BUCKETS);
    }

    #[test]
    fn summarize_auto_falls_to_first_segment_when_root_empty() {
        let seg = SegmentDto {
            prefix: key("t00/"),
            tree: tree(vec![sst("t00/a", "t00/z", 9)], vec![]),
        };
        let m = manifest(tree(vec![], vec![]), vec![seg]);
        let s = summarize(&m, None).unwrap();
        assert_eq!(s.segment, Some(0));
        assert_eq!(s.total_bytes, 9);
        assert_eq!(s.segments.len(), 1);
        assert_eq!(s.segments[0].sst_count, 1);
    }

    #[test]
    fn summarize_rejects_out_of_range_segment() {
        let m = manifest(tree(vec![], vec![]), vec![]);
        assert!(summarize(&m, Some(0)).is_none());
    }

    #[test]
    fn slice_level_filters_by_overlap_and_caps() {
        let t = tree(
            vec![sst("a", "c", 1)],
            vec![run(
                7,
                vec![sst("a", "f", 5), sst("g", "m", 5), sst("n", "z", 5)],
            )],
        );
        // Range g..h overlaps only the middle SST of run 7.
        let (total, ssts) =
            slice_level(&t, Some(7), &hex::encode("g"), Some(&hex::encode("h")), 10).unwrap();
        assert_eq!(total, 1);
        assert_eq!(
            ssts[0].first_key.as_ref().unwrap().utf8.as_deref(),
            Some("g")
        );
        // Unbounded end from "g" hits the last two.
        let (total, _) = slice_level(&t, Some(7), &hex::encode("g"), None, 10).unwrap();
        assert_eq!(total, 2);
        // L0 (run = None), full range, capped at 1 with truncation visible.
        let (total, ssts) = slice_level(&t, None, "", None, 1).unwrap();
        assert_eq!((total, ssts.len()), (1, 1));
        let (total, ssts) = slice_level(&t, Some(7), "", None, 2).unwrap();
        assert_eq!((total, ssts.len()), (3, 2));
        // Unknown run id.
        assert!(slice_level(&t, Some(9), "", None, 10).is_none());
    }

    #[test]
    fn slice_level_respects_visible_range() {
        // Physical a..z but only c..f visible: a probe at x must miss it.
        let t = tree(
            vec![visible(sst("a", "z", 10), Some("c"), Some("f"))],
            vec![],
        );
        let (total, _) = slice_level(&t, None, &hex::encode("x"), None, 10).unwrap();
        assert_eq!(total, 0);
        let (total, _) =
            slice_level(&t, None, &hex::encode("c"), Some(&hex::encode("d")), 10).unwrap();
        assert_eq!(total, 1);
    }
}
