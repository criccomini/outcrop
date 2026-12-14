import type { SstViewDto } from '../api/types'
import { keyText } from '../components/KeyDisplay'
import { formatBytes } from './format'

/** Intersect the inclusive physical key span with the view, as in src/summary.rs. */
export function effectiveBounds(sst: SstViewDto) {
  const { first_key: first, last_key: last, visible_range: range } = sst
  if (!first || !last) return null
  // Hex strings sort in byte order. On a tie the view may exclude the key.
  const lower = range?.start && range.start.key.hex >= first.hex ? range.start : undefined
  const upper = range?.end && range.end.key.hex <= last.hex ? range.end : undefined
  const start = lower?.key ?? first
  const end = upper?.key ?? last
  const startInclusive = lower?.inclusive ?? true
  const endInclusive = upper?.inclusive ?? true
  if (start.hex > end.hex || (start.hex === end.hex && !(startInclusive && endInclusive))) {
    return null
  }
  return { start, end, startInclusive, endInclusive, projected: !!range }
}

export function formatEffectiveRange(sst: SstViewDto): string {
  const bounds = effectiveBounds(sst)
  if (!bounds) return sst.first_key && sst.last_key ? 'empty range' : 'unknown range'
  const keys = `${keyText(bounds.start)} … ${keyText(bounds.end)}`
  if (!bounds.projected) return keys
  return `${bounds.startInclusive ? '[' : '('}${keys}${bounds.endInclusive ? ']' : ')'}`
}

export function sstTitle(sst: SstViewDto): string {
  const lines = [
    `${formatEffectiveRange(sst)}${sst.visible_range ? ' · projected' : ''}`,
    `SST ${sst.sst_id.ulid} · ${formatBytes(sst.est_bytes)}`,
  ]
  if (sst.visible_range) {
    lines.push(`Physical range ${keyText(sst.first_key)} … ${keyText(sst.last_key)}`)
  }
  if (sst.visible_range || sst.view_id !== sst.sst_id.ulid) {
    lines.push(`View ${sst.view_id}`)
  }
  return lines.join('\n')
}
