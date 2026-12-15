import type { ActivityDto, DiffSummaryDto, ManifestIdDto, ManifestSummaryDto } from '../api/types'
import { classify } from './feed.ts'
import { formatBytes } from './format.ts'

export const historyLimit = 50
export const metrics = {
  l0_count: 'L0 SSTs',
  sorted_run_count: 'Runs',
  sst_count: 'SSTs',
  est_total_bytes: 'Size',
  checkpoint_count: 'Checkpoints',
}
export type Metric = keyof typeof metrics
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
export function manifestHistory(versions: ManifestSummaryDto[], activity: ActivityDto[]): HistoryRow[] {
  const transitions = new Map(activity.map(t => [t.b, t]))
  return versions.slice(0, historyLimit).map((version, i) => {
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

/** Equal slots keep versions individually selectable even at identical write times. */
export function historyLayout(versions: ManifestSummaryDto[], metric: Metric, width: number) {
  const raw = versions.map(m => m[metric])
  const bytes = metric === 'est_total_bytes'
  const max = Math.max(...raw, 0)
  const unit = bytes ? Math.min(5, Math.floor(Math.log2(Math.max(1, max)) / 10)) : 0
  const divisor = 1024 ** unit
  const high = max / divisor
  const low = Math.min(...raw, max) / divisor
  // Use rounded ticks on the observed range. Allow fractional byte *units*,
  // while counts always have integral ticks and a flat series still has a scale.
  const desired = Math.max(1 / divisor, (high - low || high * 0.1) / 4)
  const base = 10 ** Math.floor(Math.log10(desired))
  const step = base * [1, 2, 5, 10].find(n => n * base >= desired)!
  const start = Math.max(0, Math.floor(low / step) - Number(low === high))
  const end = Math.max(start + 2, Math.ceil(high / step))
  const span = end - start
  const precision = Math.max(0, -Math.floor(Math.log10(step)))
  const format = (value: number, digits: number) => value.toLocaleString(undefined, { maximumFractionDigits: digits })
  const ticks = Array.from({ length: span + 1 }, (_, i) => ({
    label: format((start + i) * step, precision), fraction: i / span,
  }))
  const left = Math.max(bytes ? 35 : 24, ...ticks.map(t => t.label.length * 7 + 9))
  const right = Math.max(left + 1, width - 8)
  const slot = (right - left) / Math.max(versions.length, 1)
  const points = versions.map((version, i) => ({
    version,
    x: right - (i + 0.5) * slot,
    fraction: (raw[i] / divisor / step - start) / span,
    value: format(raw[i] / divisor, bytes && unit ? Math.max(3, precision + 1) : 0),
  }))
  const spacing = Math.max(82, ...versions.map(m => String(m.id).length * 7 + 25))
  const intervals = Math.min(7, versions.length - 1, Math.max(1, Math.floor((right - left) / spacing)))
  const labels = Array.from({ length: intervals + 1 }, (_, i) =>
    points[Math.round(i * (versions.length - 1) / Math.max(intervals, 1))])
  function nearest(x: number) {
    return points[Math.max(0, Math.min(points.length - 1, Math.floor((right - x) / slot)))]
  }
  return { points, labels, ticks, left, right, slot, nearest, unit: bytes ? ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'][unit] : '' }
}
