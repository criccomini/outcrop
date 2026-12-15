import type { ActivityDto, DiffSummaryDto, ManifestIdDto, ManifestSummaryDto } from '../api/types'
import { classify } from './feed.ts'
import { formatBytes } from './format.ts'
import { timeBars, type ChartRange } from './timeBars.ts'

export const historyLimit = 50
const maxChartVersions = 499
export const sizeMetrics = ['est_total_bytes', 'manifest_size_bytes'] as const
export type SizeMetric = typeof sizeMetrics[number]
export const metrics = {
  l0_count: 'L0 SSTs',
  sorted_run_count: 'Runs',
  sst_count: 'SSTs',
  est_total_bytes: 'LSM size',
  manifest_size_bytes: 'Manifest size',
  checkpoint_count: 'Checkpoints',
}
export type Metric = keyof typeof metrics
export function isSizeMetric(metric: Metric): metric is SizeMetric {
  return sizeMetrics.some(key => key === metric)
}

export type ChangeKind = 'flush' | 'compaction' | 'checkpoint' | 'other'

export interface HistoryRow {
  version: ManifestSummaryDto
  previous?: ManifestSummaryDto
  kind: ChangeKind
  title: string
  detail?: string
  tag?: string
}

const count = (n: number, name: string) => `${n} ${name}${n === 1 ? '' : 's'}`

function describe(d: DiffSummaryDto): Pick<HistoryRow, 'kind' | 'title' | 'detail' | 'tag'> {
  // Keep the common transitions short. For mixed changes retain the feed's
  // complete description rather than explaining only the net counts.
  const { kind, text } = classify(d)
  const category = kind === 'flush' || kind === 'compaction' || kind === 'checkpoint' ? kind : 'other'
  if (!d.segments_added && !d.segments_removed && !d.external_dbs_added && !d.external_dbs_removed) {
    const checkpoints = d.checkpoints_added.length + d.checkpoints_removed.length + d.checkpoints_changed
    const compaction = d.l0_removed.count + d.runs_added.length + d.runs_removed.length + d.runs_changed.length
    if (d.l0_added.count && !compaction && !checkpoints) {
      return { kind: 'flush', title: `${count(d.l0_added.count, 'SST')} flushed to L0`, detail: `${formatBytes(d.l0_added.bytes)} added to L0` }
    }
    if (compaction && !checkpoints && !d.l0_added.count) {
      if (d.l0_removed.count && d.runs_added.length && !d.runs_removed.length && !d.runs_changed.length) {
        return {
          kind: 'compaction',
          title: `${count(d.l0_removed.count, 'L0 SST')} → ${count(d.runs_added.length, 'sorted run')}`,
          detail: d.runs_added.map(r => `SR ${r.id} (${count(r.sst_count, 'SST')})`).join(' · '),
        }
      }
      if (!d.l0_removed.count && d.runs_removed.length && !d.runs_added.length && d.runs_changed.length === 1) {
        return {
          kind: 'compaction',
          title: `${count(d.runs_removed.length, 'run')} merged into SR ${d.runs_changed[0].id}`,
          detail: text,
        }
      }
      const inputs = [
        d.l0_removed.count && count(d.l0_removed.count, 'L0 SST'),
        d.runs_removed.length && count(d.runs_removed.length, 'run'),
      ].filter(Boolean)
      const outputs = d.runs_added.length + d.runs_changed.length
      if (inputs.length && outputs) {
        return { kind: 'compaction', title: `${inputs.join(' + ')} → ${count(outputs, 'sorted run')}`, detail: text }
      }
      if (!inputs.length && !d.runs_added.length && d.runs_changed.length) {
        const title = d.runs_changed.length === 1 ? `SR ${d.runs_changed[0].id}` : count(d.runs_changed.length, 'run')
        return { kind: 'compaction', title: `${title} updated`, detail: text }
      }
    }
    if (checkpoints && !compaction && !d.l0_added.count && !d.checkpoints_changed
        && !(d.checkpoints_added.length && d.checkpoints_removed.length)) {
      const items = d.checkpoints_added.length ? d.checkpoints_added : d.checkpoints_removed
      const action = d.checkpoints_added.length ? 'added' : 'removed'
      const title = checkpoints === 1 ? 'Checkpoint' : count(checkpoints, 'checkpoint')
      const labels = items.map(c => c.name || c.id.slice(0, 8))
      return { kind: 'checkpoint', title: `${title} ${action}`, tag: checkpoints === 1 ? labels[0] : undefined, detail: labels.join(' · ') }
    }
  }
  return { kind: category, title: text.charAt(0).toUpperCase() + text.slice(1) }
}

// The two live queries can be a poll apart. Match both IDs and never infer a
// single flush or compaction across a gap in the retained versions.
export function manifestHistory(versions: ManifestSummaryDto[], activity: ActivityDto[], limit = historyLimit): HistoryRow[] {
  const transitions = new Map(activity.map(t => [t.b, t]))
  return versions.slice(0, limit).map((version, i) => {
    const previous = versions[i + 1]
    if (!previous) return { version, kind: 'other', title: 'Oldest retained manifest' }
    const transition = transitions.get(version.id)
    if (version.id !== previous.id + 1) {
      return { version, previous, kind: 'other', title: `Changes since #${previous.id}`, detail: 'Some intermediate versions are no longer available.' }
    }
    if (transition?.a !== previous.id) {
      return { version, previous, kind: 'other', title: `Changes since #${previous.id}` }
    }
    return { version, previous, ...describe(transition.diff) }
  })
}

// The listing is ascending. Anchor older pages to a retained ID so new
// manifests don't shift the rows on every refresh. The extra summary is
// both the predecessor of row 50 and the start of the next page.
export function manifestPage(versions: ManifestSummaryDto[], ids: ManifestIdDto[], end?: number) {
  const index = ids.findIndex(m => m.id === versions[0]?.id)
  const offset = end === undefined ? 0 : index < 0 ? undefined : ids.length - index - 1
  const count = Math.min(versions.length, historyLimit)
  const newer = offset !== undefined && offset > historyLimit ? ids[index + historyLimit].id : undefined
  const range = offset !== undefined && ids.length >= offset + count
    ? `${offset + 1}–${offset + count} of ${ids.length.toLocaleString()}`
    : String(count)
  return { older: versions[historyLimit]?.id, newer, range }
}

export function signedChange(n: number, bytes = false) {
  if (n === 0) return '—'
  const amount = bytes ? formatBytes(Math.abs(n)) : Math.abs(n).toLocaleString()
  return (n < 0 ? '−' : '+') + amount
}

// If an endpoint crosses the other one, move its partner to the neighboring
// retained version. The inputs are newest first, and IDs need not be contiguous.
export function comparePair(versions: ManifestSummaryDto[], from: number, to: number, edited: 'from' | 'to') {
  const a = versions.findIndex(m => m.id === from)
  const b = versions.findIndex(m => m.id === to)
  return {
    from: versions[a <= b && edited === 'to' ? b + 1 : a],
    to: versions[a <= b && edited === 'from' ? a - 1 : b],
  }
}

// Use the cheap timestamp listing to size a single bounded summary request.
// Fetch in page-sized steps to keep query keys stable as the window slides.
// Reserve one predecessor for the oldest change, even at the API's 500 cap.
export function historyWindow(ids: ManifestIdDto[], end: number | undefined, range: ChartRange) {
  let last = ids.length - 1
  if (end !== undefined) while (last >= 0 && ids[last].id > end) last--
  const available = ids.slice(Math.max(0, last - maxChartVersions), last + 1)
  const times = available.map(m => Date.parse(m.last_modified))
  const start = range === 'All' ? -Infinity : Math.max(...times) - range * 1000
  const first = times.findIndex(time => time > start)
  const count = first < 0 ? 0 : times.length - first
  const pages = Math.max(1, Math.ceil(count / historyLimit))
  return { limit: Math.min(maxChartVersions, pages * historyLimit), clipped: count > maxChartVersions }
}

export function historyLayout(rows: HistoryRow[], metric: Metric, range: ChartRange, width: number) {
  const timed = rows.flatMap(row => {
    const { id, last_modified } = row.version
    if (!last_modified) return []
    const time = Date.parse(last_modified)
    return Number.isFinite(time) ? [{ row, id, time, written: last_modified }] : []
  })
  const end = timed.length ? Math.max(...timed.map(p => p.time)) : 0
  const layout = timeBars(timed, end, range, width)
  const max = Math.max(0, ...layout.bars.map(bar => bar.row.version[metric]))
  const bytes = isSizeMetric(metric)
  const unit = bytes ? Math.min(5, Math.floor(Math.log2(Math.max(1, max)) / 10)) : 0
  const divisor = 1024 ** unit
  const high = max / divisor
  const desired = Math.max(1 / divisor, high / 4)
  const magnitude = Math.floor(Math.log10(desired))
  const base = 10 ** magnitude
  const step = base * [1, 2, 3, 4, 5, 8, 10].find(n => n * base >= desired)!
  const top = Math.max(step * 3.5, high * 1.08)
  const axis = new Intl.NumberFormat(undefined, {
    notation: high >= 1000 ? 'compact' : 'standard', maximumFractionDigits: 1,
  })
  const display = new Intl.NumberFormat(undefined, { maximumFractionDigits: unit ? 3 : 0 })
  const ticks = Array.from({ length: Math.floor(top / step) + 1 }, (_, i) => ({
    value: axis.format(i * step),
    fraction: i * step / top,
  }))
  const bars = layout.bars.map(bar => {
    const value = bar.row.version[metric] / divisor
    return { ...bar, fraction: value / top, value: display.format(value) }
  })
  const countUnit = metric === 'sorted_run_count' ? 'Runs' : metric === 'checkpoint_count' ? 'Count' : 'SSTs'
  return { ...layout, bars, ticks, unit: bytes ? ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'][unit] : countUnit }
}
