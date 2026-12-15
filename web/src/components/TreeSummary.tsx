import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyDto, LsmSummaryDto } from '../api/types'
import { formatBytes } from '../lib/format'
import { keyText, sharedKeyPrefix } from '../lib/range'

export function TreeSummary({ summary }: { summary: LsmSummaryDto }) {
  const { levels, bucket_keys: keys, total_bytes, l0_bytes } = summary
  const l0 = levels.find((l) => l.is_l0)
  const ssts = levels.reduce((n, l) => n + l.sst_count, 0)
  const runs = levels.filter((l) => !l.is_l0).length
  const share = total_bytes ? l0_bytes / total_bytes * 100 : 0
  return (
    <div className="border-t border-ink-7/80 px-4">
      <dl className="lsm-metrics grid grid-cols-2 gap-y-3 py-4 tabular-nums md:grid-cols-4 md:divide-x md:divide-ink-7">
        <div>
          <dt>Tree size</dt>
          <dd>{formatBytes(total_bytes)}</dd>
        </div>
        <div>
          <dt>SST views</dt>
          <dd>
            {ssts.toLocaleString()}
            <small>{(l0?.sst_count ?? 0).toLocaleString()} in L0</small>
          </dd>
        </div>
        <div>
          <dt>Sorted runs</dt>
          <dd>{runs.toLocaleString()}</dd>
        </div>
        <div>
          <dt>L0 size</dt>
          <dd>
            {formatBytes(l0_bytes)}
            <small>{share > 0 && share < 0.1 ? '<0.1' : Number(share.toFixed(1))}%</small>
          </dd>
        </div>
      </dl>
      {keys.length > 0 && <KeySpan first={keys[0]} last={keys[keys.length - 1]} />}
    </div>
  )
}

function KeySpan({ first, last }: { first: KeyDto; last: KeyDto }) {
  const single = first.hex === last.hex
  const prefix = sharedKeyPrefix(first, last)
  return (
    <div role="group" aria-label="Key span" className="lsm-key-span border-t border-ink-7/80 py-2.5">
      <KeyEndpoint label={single ? 'Single key' : 'First key'} entry={first} prefix={prefix} />
      {!single && (
        <>
          <span className="lsm-key-line" aria-hidden="true" />
          <KeyEndpoint label="Last key" entry={last} prefix={prefix} />
        </>
      )}
    </div>
  )
}

function KeyEndpoint({ label, entry, prefix }: { label: string; entry: KeyDto; prefix: string }) {
  const value = keyText(entry)
  const code = useRef<HTMLElement>(null)
  const [feedback, setFeedback] = useState('')
  // Long keys scroll independently. Start with the first difference in view.
  useLayoutEffect(() => {
    const el = code.current!
    const sharedWidth = el.firstElementChild!.getBoundingClientRect().width
    el.scrollLeft = Math.max(0, sharedWidth - el.clientWidth / 2)
  }, [prefix, value])

  useEffect(() => {
    if (!feedback) return
    const timer = setTimeout(() => setFeedback(''), 1500)
    return () => clearTimeout(timer)
  }, [feedback])

  async function copy() {
    const el = code.current
    if (!el) return
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value)
      } else {
        // Browsers omit navigator.clipboard on plain HTTP LAN addresses.
        const selection = window.getSelection()
        selection?.selectAllChildren(el)
        if (!selection || !document.execCommand('copy')) throw new Error()
        selection.removeAllRanges()
      }
      setFeedback('Copied')
    } catch {
      window.getSelection()?.selectAllChildren(el)
      setFeedback('Copy manually')
    }
  }

  return (
    <div className="lsm-key-endpoint text-xs">
      <span className="whitespace-nowrap font-medium text-ink-4">{label}</span>
      <div className="flex min-h-8 min-w-0 items-center gap-1 rounded-md bg-surface-0 pl-2.5">
        <code
          ref={code}
          className="min-w-0 flex-1 overflow-x-auto whitespace-pre select-all only:mr-2.5 [scrollbar-width:thin]"
        >
          <span className="text-ink-4">{prefix}</span>
          <strong className="font-semibold text-ink-1">{value.slice(prefix.length)}</strong>
        </code>
        {entry.hex && (
          <button
            type="button"
            onClick={copy}
            aria-label={`Copy ${label.toLowerCase()}`}
            className="relative grid size-8 shrink-0 cursor-pointer place-items-center rounded-md text-ink-4 hover:bg-surface-2 hover:text-accent-high focus-visible:outline-accent"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" fill="none" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="8" y="8" width="13" height="13" rx="2" />
              <path d="M15 5V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h1" />
            </svg>
            <span role="status" className="absolute right-0 bottom-full mb-1 rounded-md bg-ink-1 px-2 py-1 text-[11px] whitespace-nowrap text-white shadow-sm empty:hidden">
              {feedback}
            </span>
          </button>
        )}
      </div>
    </div>
  )
}
