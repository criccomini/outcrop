import { useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { ESCAPE_SOFT, useEscape } from '../lib/escape'
import { formatBytes } from '../lib/format'
import type { SstLayout } from '../lib/lsm'
import { formatEffectiveRange, keyText } from '../lib/range'

export interface SstAnchor {
  button: HTMLButtonElement
  x?: number
}

/** A single tooltip outside both the scrollable range chart and its stacking context. */
export function SstTooltip({
  anchor,
  file,
  onDismiss,
}: {
  anchor: SstAnchor
  file: SstLayout
  onDismiss: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEscape(true, onDismiss, ESCAPE_SOFT)
  useLayoutEffect(() => {
    const card = ref.current!
    const { button } = anchor
    if (!button.isConnected) {
      onDismiss()
      return
    }
    const rect = button.getBoundingClientRect()
    const x = anchor.x ?? rect.left + rect.width / 2
    const { offsetWidth: w, offsetHeight: h } = card
    const left = Math.max(8, Math.min(innerWidth - w - 8, x - w / 2))
    const above = rect.bottom + h + 18 > innerHeight && rect.top > innerHeight - rect.bottom
    const top = above ? rect.top - h - 10 : rect.bottom + 10
    card.style.left = left + 'px'
    card.style.top = Math.max(8, Math.min(innerHeight - h - 8, top)) + 'px'
    card.style.setProperty('--tip-x', Math.max(16, Math.min(w - 16, x - left)) + 'px')
    card.dataset.side = above ? 'above' : 'below'
    button.setAttribute('aria-describedby', card.id)
    window.addEventListener('scroll', onDismiss, true)
    window.addEventListener('resize', onDismiss)
    return () => {
      button.removeAttribute('aria-describedby')
      window.removeEventListener('scroll', onDismiss, true)
      window.removeEventListener('resize', onDismiss)
    }
  }, [anchor, file, onDismiss])

  const { sst, level, bounds } = file
  const index = level.ssts?.indexOf(sst) ?? -1
  const share = level.est_bytes ? sst.est_bytes / level.est_bytes * 100 : 0
  const l0 = level.is_l0
  return createPortal(
    <div
      id="sst-tooltip"
      ref={ref}
      role="tooltip"
      className="lsm-tooltip pointer-events-none fixed z-40 rounded-xl bg-ink-1 text-xs text-surface-1 shadow-lg"
    >
      <div className="flex items-center gap-2 px-4 pt-3">
        <span className={`rounded px-1.5 py-0.5 font-semibold ${l0 ? 'bg-accent-low text-accent-high' : 'bg-ink-3 text-surface-1'}`}>
          {level.label}
        </span>
        <span className="text-ink-6">
          SST {index >= 0 && `${index + 1} of ${level.sst_count.toLocaleString()}`}
        </span>
        <strong className="ml-auto font-semibold tabular-nums">{formatBytes(sst.est_bytes)}</strong>
      </div>
      <div className="px-4 pt-1.5 pb-3 font-mono text-ink-6">
        {sst.ulid.slice(0, -6)}<b className="text-white">{sst.ulid.slice(-6)}</b>
      </div>
      <div className="border-y border-white/10 bg-ink-2 px-4 py-2.5">
        {bounds ? (
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1.5">
            <dt className="text-ink-6">{bounds.startInclusive ? 'First key' : 'Start (exclusive)'}</dt>
            <dd className="break-all text-right font-mono">{keyText(bounds.start)}</dd>
            <dt className="text-ink-6">{bounds.endInclusive ? 'Last key' : 'End (exclusive)'}</dt>
            <dd className="break-all text-right font-mono">{keyText(bounds.end)}</dd>
          </dl>
        ) : formatEffectiveRange(sst)}
        {sst.visible_range && (
          <div className="mt-2 break-all text-ink-6">
            Physical range <code>{keyText(sst.first_key)} … {keyText(sst.last_key)}</code>
          </div>
        )}
        {(sst.visible_range || sst.view_id !== sst.ulid) && (
          <div className="mt-1 break-all text-ink-6">View <code>{sst.view_id}</code></div>
        )}
      </div>
      <div className="flex items-center gap-2 px-4 py-2.5 text-[11px] text-ink-6">
        {level.est_bytes > 0 && (
          <>
            <span className="h-1.5 w-12 overflow-hidden rounded-full bg-ink-3">
              <span className={`block h-full rounded-full ${l0 ? 'bg-[#eaa37c]' : 'bg-ink-6'}`} style={{ width: share + '%' }} />
            </span>
            {share > 0 && share < 0.1 ? '<0.1' : Number(share.toFixed(1))}% of level
          </>
        )}
        <span className="ml-auto">{sst.compression?.toUpperCase() ?? 'Uncompressed'}</span>
      </div>
    </div>,
    document.body,
  )
}
