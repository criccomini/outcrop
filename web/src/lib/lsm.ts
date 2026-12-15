import type { KeyDto, LevelSummaryDto, SstViewDto } from '../api/types'
import { effectiveBounds } from './range.ts'

interface FileBar {
  level: LevelSummaryDto
  sst: SstViewDto
  sizeWeight: number
}

// Positions are percentages along the same axis as the coverage histograms.
export interface RangeBar extends FileBar {
  bounds: NonNullable<ReturnType<typeof effectiveBounds>>
  left: number
  right: number
}

export type SstLayout = RangeBar | (FileBar & { bounds: null })

function position(edges: string[], key: string) {
  if (edges.length < 2) return 0
  let lo = 0
  let hi = edges.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (edges[mid] < key) lo = mid + 1
    else hi = mid
  }
  // Use the first copy of repeated edges, or the containing bucket.
  const bucket = edges[lo] === key ? lo : Math.max(lo - 1, 0)
  return (bucket / (edges.length - 1)) * 100
}

function before(a: RangeBar, b: RangeBar) {
  // Rounding can hide a real overlap or turn distinct keys into one pixel.
  if (a.right > b.left) return false
  const end = a.bounds.end.hex
  const start = b.bounds.start.hex
  return end < start || (end === start && (!a.bounds.endInclusive || !b.bounds.startInclusive))
}

export function layoutLevels(levels: LevelSummaryDto[], bucketKeys: KeyDto[]) {
  const edges = bucketKeys.map((k) => k.hex)
  return levels.map((level) => {
    const rows: RangeBar[][] = []
    // A file can contribute several views, but only one file's worth of bytes.
    const counts = new Map<string, number>()
    for (const { ulid } of level.ssts ?? []) {
      counts.set(ulid, (counts.get(ulid) ?? 0) + 1)
    }
    const files = level.ssts?.map((sst): SstLayout => {
      const bounds = effectiveBounds(sst)
      const sizeWeight = Math.max(sst.est_bytes, 1) / (counts.get(sst.ulid) ?? 1)
      if (!bounds) return { level, sst, sizeWeight, bounds }

      // Give a single key (or a span rounded to one bucket edge) a hit target.
      const left = Math.min(position(edges, bounds.start.hex), 99)
      const right = Math.max(position(edges, bounds.end.hex), left + 1)
      const bar = { level, sst, sizeWeight, bounds, left, right }
      // Keep manifest order, including unsorted L0. Test the drawn spans too:
      // distinct ranges may coincide after bucketing. Detail is capped at 64.
      const row = rows.find((r) => r.every((b) => before(b, bar) || before(bar, b)))
      if (row) row.push(bar)
      else rows.push([bar])
      return bar
    })
    return { level, files, rows }
  })
}
