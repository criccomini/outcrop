import type {
  DiffSummaryDto,
  ManifestDiffDto,
  ManifestDto,
  SstDeltaDto,
  SstViewDto,
} from '../api/types'

// Count every view, but charge each physical file only once, even across segments.
function sstTotals(ssts: SstViewDto[]): SstDeltaDto {
  const seen = new Set<string>()
  let bytes = 0
  for (const sst of ssts) {
    if (seen.has(sst.ulid)) continue
    seen.add(sst.ulid)
    bytes += sst.est_bytes
  }
  return { count: ssts.length, bytes }
}

export function manifestTotals(m: ManifestDto) {
  // Unsegmented manifests already carry a deduplicated total for the entire DB.
  if (!m.segments.length) {
    const { l0, runs, total_bytes } = m.tree
    return {
      l0Count: l0.length,
      runCount: runs.length,
      count: runs.reduce((n, r) => n + r.ssts.length, l0.length),
      bytes: total_bytes,
    }
  }
  const trees = [m.tree, ...m.segments.map((s) => s.tree)]
  const l0 = trees.flatMap((t) => t.l0)
  const runs = trees.flatMap((t) => t.runs)
  return {
    l0Count: l0.length,
    runCount: runs.length,
    ...sstTotals(l0.concat(runs.flatMap((r) => r.ssts))),
  }
}

/** Match the activity endpoint's compact diff shape for the shared summary. */
export function summarizeDiff(d: ManifestDiffDto): DiffSummaryDto {
  return {
    ...d,
    l0_added: sstTotals(d.l0_added),
    l0_removed: sstTotals(d.l0_removed),
    runs_changed: d.runs_changed.map((r) => ({
      id: r.id,
      added: sstTotals(r.ssts_added),
      removed: sstTotals(r.ssts_removed),
    })),
    segments_added: d.segments_added.length,
    segments_removed: d.segments_removed.length,
    checkpoints_changed: d.checkpoints_changed.length,
    external_dbs_added: d.external_dbs_added.length,
    external_dbs_removed: d.external_dbs_removed.length,
  }
}
