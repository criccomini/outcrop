import type { WalSstDto } from '../api/types'
import { clockLabels } from './timeline.ts'

interface WalBar {
  file: WalSstDto
  time: number
  pending: boolean
  x: number
  width: number
}

// Keep a reader on the same files across live polls. An unanchored list
// follows new writes. GC can remove the anchor or even the whole page.
export function walPageStart(entries: WalSstDto[], anchor: number | undefined, pageSize: number) {
  if (anchor === undefined) return 0
  const index = entries.findIndex((file) => file.id <= anchor)
  return index < 0 ? Math.max(0, entries.length - pageSize) : index
}

export function walLayout(
  entries: WalSstDto[], replayAfter: number, end: number, seconds: number, width: number,
) {
  const start = end - seconds * 1000
  const points = entries
    .map((file) => ({ file, time: Date.parse(file.last_modified) }))
    .filter(({ time }) => time > start && time <= end)
    .sort((a, b) => a.time - b.time || a.file.id - b.file.id)

  const slot = Math.min(32, width / seconds)
  const span = width - slot
  const labels = clockLabels(start, end, span, 60).map(({ text, x }) => ({ text, x: x + slot / 2 }))
  const position = (time: number) => slot / 2 + (time - start) / (end - start) * span
  const bars: WalBar[] = []
  // Some object stores only resolve timestamps to the second. Share a
  // slot between ties so each file is still selectable in ID order.
  for (let i = 0; i < points.length;) {
    const time = points[i].time
    let j = i + 1
    while (points[j]?.time === time) j++
    const x = position(time)
    const space = Math.min(
      slot,
      i ? x - position(points[i - 1].time) : slot,
      j < points.length ? position(points[j].time) - x : slot,
    )
    const step = space / (j - i)
    for (let k = i; k < j; k++) {
      const point = points[k]
      bars.push({
        ...point, pending: point.file.id > replayAfter,
        x: x - space / 2 + (k - i + 0.5) * step,
        width: Math.max(0.8, step * 0.72),
      })
    }
    i = j
  }

  // There is no single dividing time if uploads finished out of order.
  // In that case the bar colors and ID-sorted table still show the split.
  const split = bars.findIndex((b) => b.pending)
  let marker: number | undefined
  if (split > 0 && bars.slice(split).every((b) => b.pending)) {
    marker = (bars[split - 1].x + bars[split].x) / 2
  } else if (split === -1 && bars.at(-1)?.file.id === replayAfter) {
    const last = bars[bars.length - 1]
    marker = last.x + last.width / 2
  }

  // Binary steps keep labels simple across B, KiB, MiB and GiB files.
  const max = bars.reduce((n, b) => Math.max(n, b.file.size_bytes), 1)
  const step = Math.max(1, 2 ** Math.round(Math.log2(max / 3)))
  const top = Math.max(step * 3.5, max * 1.08)
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  const unit = Math.min(units.length - 1, Math.floor(Math.log2(max) / 10))
  const ticks = Array.from({ length: Math.floor(top / step) + 1 }, (_, i) => ({
    value: i * step / 1024 ** unit, fraction: i * step / top,
  }))

  function nearest(x: number) {
    let lo = 0
    let hi = bars.length - 1
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (x < (bars[mid].x + bars[mid + 1].x) / 2) hi = mid
      else lo = mid + 1
    }
    const hit = bars[lo]
    return hit && Math.abs(hit.x - x) <= Math.max(12, slot / 2) ? hit.file.id : undefined
  }

  return { bars, ticks, unit: units[unit], top, marker, labels, nearest }
}

export function walAge(iso: string, now: number) {
  const seconds = Math.max(0, Math.floor((now - Date.parse(iso)) / 1000))
  if (seconds < 60) return `${seconds}s ago`
  if (seconds < 3600) {
    const remainder = seconds % 60
    return `${Math.floor(seconds / 60)}m${remainder ? ' ' + remainder + 's' : ''} ago`
  }
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`
  return `${Math.floor(seconds / 86400)}d ago`
}
