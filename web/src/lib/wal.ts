import type { WalSstDto } from '../api/types'
import { timeBars, type ChartRange } from './timeBars.ts'

export type WalRange = ChartRange

// Keep a reader on the same files across live polls. An unanchored list
// follows new writes. GC can remove the anchor or even the whole page.
export function walPageStart(entries: WalSstDto[], anchor: number | undefined, pageSize: number) {
  if (anchor === undefined) return 0
  const index = entries.findIndex((file) => file.id <= anchor)
  return index < 0 ? Math.max(0, entries.length - pageSize) : index
}

export function walLayout(
  entries: WalSstDto[], replayAfter: number, end: number, range: WalRange, width: number,
) {
  const { bars, slot, labels, gaps, nearest } = timeBars(entries.map(file => ({
    id: file.id, time: Date.parse(file.last_modified), file, pending: file.id > replayAfter,
  })), end, range, width)

  // There is no single dividing time if uploads finished out of order.
  // In that case the bar colors and ID-sorted table still show the split.
  const split = bars.findIndex((b) => b.pending)
  let marker: number | undefined
  if (split > 0 && bars.slice(split).every((b) => b.pending)) {
    const previous = Math.max(bars[split - 1].x, bars[split].x - slot)
    marker = (previous + bars[split].x) / 2
  } else if (split === -1 && bars.at(-1)?.file.id === replayAfter) {
    const last = bars[bars.length - 1]
    marker = last.x + last.width / 2
  }

  // Binary steps keep labels simple across B, KiB, MiB and GiB files.
  const max = bars.reduce((n, b) => Math.max(n, b.file.size_bytes), 1)
  const step = Math.max(1, 2 ** Math.round(Math.log2(max / 3)))
  const top = Math.max(step * 3.5, max * 1.08)
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  // A large seed file can otherwise hide every subsequent write.
  const log = range === 'All' && step >= 64 && bars.filter(b => b.file.size_bytes < max / 10).length > bars.length / 2
  const unit = Math.min(units.length - 1, Math.floor(Math.log2(log ? step / 16 : max) / 10))
  const fraction = (bytes: number) => log ? Math.log1p(bytes / step * 64) / Math.log1p(top / step * 64) : bytes / top
  const levels = log
    ? [0, step / 64, step / 16, step / 4, step, step * 4].filter(n => n <= top)
    : Array.from({ length: Math.floor(top / step) + 1 }, (_, i) => i * step)
  const ticks = levels.map(bytes => ({ value: bytes / 1024 ** unit, fraction: fraction(bytes) }))

  return { bars, ticks, unit: units[unit], top, fraction, log, marker, labels, gaps, nearest }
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
