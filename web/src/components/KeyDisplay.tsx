import type { KeyDto } from '../api/types'
import { keyText } from '../lib/range'
export { keyText }

export function KeyDisplay({
  k,
  className = '',
}: {
  k: KeyDto | undefined
  className?: string
}) {
  if (!k) return <span className={`text-ink-5 ${className}`}>—</span>
  return (
    <span
      className={`font-mono text-xs ${className}`}
      title={`hex: ${k.hex}${k.utf8 !== undefined ? `\nutf8: ${k.utf8}` : ''}`}
    >
      {keyText(k)}
    </span>
  )
}
