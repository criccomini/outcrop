import { clockLabels, clockText } from './timeline.ts'

export type ChartRange = number | 'All'
const shortTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })

interface Gap {
  x: number
  width: number
  ms: number
}

// Checkpoint retention can leave isolated files hours away from recent writes.
// Give long gaps a marked break instead of rendering the entire
// recent workload in the last few pixels. Keep clock time within each run.
function timeAxis(times: number[], end: number, range: ChartRange, width: number) {
  const all = range === 'All'
  const slot = Math.min(32, all ? Math.max(4, width / Math.max(1, times.length)) : width / range)
  const start = all ? times[0] ?? end : end - range * 1000
  const last = all ? times.at(-1) ?? end : end
  const gaps: Gap[] = []
  const labels: { x: number; text: string }[] = []
  const positions: { x: number; left: number; right: number }[] = []
  const breaks = all ? times
    .map((time, i) => ({ i, ms: time - times[i - 1] }))
    .filter(({ ms }) => ms > 120_000 && ms > (last - start) * 0.05)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, Math.max(1, Math.floor(width / 100)))
    .sort((a, b) => a.i - b.i) : []
  const duration = last - start - breaks.reduce((n, gap) => n + gap.ms, 0)
  const gapWidth = Math.min(80, width * 0.36 / Math.max(1, breaks.length))
  const available = width - breaks.length * gapWidth
  const minimum = Math.min(32, available / (breaks.length + 1))
  const free = available - (breaks.length + 1) * minimum
  let left = 0
  let first = 0
  for (const { i, ms } of [...breaks, { i: times.length, ms: 0 }]) {
    const from = first ? times[first] : start
    const to = ms ? times[i - 1] : last
    const run = minimum + (duration ? free * (to - from) / duration : free / (breaks.length + 1))
    const span = Math.max(0, run - slot)
    const origin = left + (run - span) / 2
    const ticks = to > from ? clockLabels(from, to, span, 60) : []
    if (all && !ticks.length && run >= 30) {
      labels.push({ x: left + run / 2, text: clockText(shortTime, from, false) })
    } else {
      for (const { x, text } of ticks) labels.push({ x: origin + x, text })
    }
    for (let j = first; j < i; j++) {
      const x = origin + span * (to === from ? 0.5 : (times[j] - from) / (to - from))
      positions.push({ x, left, right: left + run })
    }
    if (ms) gaps.push({ x: left + run, width: gapWidth, ms })
    left += run + gapWidth
    first = i
  }
  return { slot, labels, gaps, positions }
}

// Keep files in time order even when several arrive within the same pixel.
// Share the free space around a burst, bounded by neighboring times and gaps.
export function timeBars<T extends { id: number; time: number }>(
  entries: T[], end: number, range: ChartRange, width: number,
) {
  const points = entries
    .filter(({ time }) => Number.isFinite(time) &&
      (range === 'All' || (time > end - range * 1000 && time <= end)))
    .sort((a, b) => a.time - b.time || a.id - b.id)
  const { slot, labels, gaps, positions } = timeAxis(points.map(p => p.time), end, range, width)
  const bars: (T & { x: number; width: number })[] = []
  for (let i = 0; i < points.length;) {
    const { x, left, right } = positions[i]
    let j = i + 1
    while (j < points.length && positions[j].left === left && positions[j].x - x < slot / 2) j++
    const last = positions[j - 1].x
    const start = i ? Math.max(left, (positions[i - 1].x + x) / 2) : left
    const stop = j < points.length ? Math.min(right, (last + positions[j].x) / 2) : right
    // Avoid stretching a single instant across seconds of empty history.
    const groupWidth = Math.min(stop - start, slot * (j - i), Math.max(slot, 12))
    const step = groupWidth / (j - i)
    const origin = Math.max(start, Math.min(stop - groupWidth, (x + last - groupWidth) / 2))
    for (let k = i; k < j; k++) {
      bars.push({
        ...points[k], x: origin + (k - i + 0.5) * step, width: Math.max(0.8, step * 0.72),
      })
    }
    i = j
  }

  function nearest(x: number) {
    if (gaps.some(g => x > g.x && x < g.x + g.width)) return
    let lo = 0
    let hi = bars.length - 1
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (x < (bars[mid].x + bars[mid + 1].x) / 2) hi = mid
      else lo = mid + 1
    }
    const hit = bars[lo]
    return hit && Math.abs(hit.x - x) <= Math.max(12, slot / 2) ? hit.id : undefined
  }

  return { bars, slot, labels, gaps, nearest }
}
