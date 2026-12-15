import type { KeyDto, SstViewDto } from '../api/types'
import { formatBytes } from './format.ts'

export function keyText(k: KeyDto | undefined): string {
  if (!k) return '—'
  if (k.utf8 !== undefined) return k.utf8
  return k.hex.length > 0 ? `0x${k.hex}` : '(empty)'
}

/** Compare printable keys by code point and hex keys by whole byte. */
export function sharedKeyPrefix(first: KeyDto, last: KeyDto): string {
  if (!first.hex || !last.hex || first.hex === last.hex) return ''
  if ((first.utf8 === undefined) !== (last.utf8 === undefined)) return ''
  const a = keyText(first)
  const b = keyText(last)
  let length = 0
  for (const char of a) {
    if (!b.startsWith(char, length)) break
    length += char.length
  }
  if (first.utf8 === undefined) length -= length % 2
  return a.slice(0, length)
}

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
    `SST ${sst.ulid} · ${formatBytes(sst.est_bytes)}`,
  ]
  if (sst.visible_range) {
    lines.push(`Physical range ${keyText(sst.first_key)} … ${keyText(sst.last_key)}`)
  }
  if (sst.visible_range || sst.view_id !== sst.ulid) {
    lines.push(`View ${sst.view_id}`)
  }
  return lines.join('\n')
}
