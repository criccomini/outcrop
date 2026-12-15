import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import type { ManifestSummaryDto } from '../api/types'
import { useDbPath } from '../lib/dbroute'
import { formatBytes, formatRelative, formatTime } from '../lib/format'
import { signedChange, type ChangeKind, type HistoryRow } from '../lib/manifestHistory'
import { changes } from './ManifestHistoryChart'

const kinds = Object.keys(changes) as ChangeKind[]
const columns = 'grid grid-cols-[minmax(3.5rem,auto)_1fr_auto] items-center gap-x-2 px-3 sm:grid-cols-[1fr_1fr_3.5fr_1fr_1rem] sm:gap-x-3 sm:px-5'
const precise = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
})

function ChangeIcon({ kind }: { kind: ChangeKind }) {
  return (
    <span className={`grid size-5 shrink-0 place-items-center rounded-md bg-current/10 sm:size-6 ${changes[kind].color}`}>
      <svg className="size-3.5 sm:size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d={changes[kind].icon} />
      </svg>
    </span>
  )
}

function counts(rows: HistoryRow[]) {
  return kinds.map(kind => ({ kind, count: rows.filter(r => r.kind === kind).length }))
}

export function ManifestChanges({
  rows, selected, filter, onFilter, focus, onFocus, onOpen, activityError,
}: {
  rows: HistoryRow[]
  selected?: number
  filter?: ChangeKind
  onFilter: (kind?: ChangeKind) => void
  focus?: number
  onFocus: (id?: number) => void
  onOpen: (id: number) => void
  activityError: boolean
}) {
  const dbPath = useDbPath()
  const list = useRef<HTMLDivElement>(null)
  const active = useRef<HTMLDivElement>(null)
  const visible = filter ? rows.filter(r => r.kind === filter) : rows
  // Refresh the relative times even for a stationary comparison window.
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  useLayoutEffect(() => {
    const node = list.current
    const row = active.current
    if (!node || !row) return
    const top = row.offsetTop
    if (top < node.scrollTop + 36 || top + row.offsetHeight > node.scrollTop + node.clientHeight) {
      node.scrollTop = top - 36
    }
  }, [selected, filter])

  return (
    <>
      <div role="group" aria-label="Filter versions" className="flex flex-wrap items-center gap-x-3 border-b border-ink-7 px-3 text-[11px] max-[380px]:gap-x-2 sm:gap-x-6 sm:px-5 sm:text-[13px]">
        {[{ kind: undefined, count: rows.length }, ...counts(rows)].map(({ kind, count }) => (
          (count > 0 || filter === kind) && (
            <button
              key={kind ?? 'all'}
              aria-pressed={filter === kind}
              onClick={() => { onFilter(kind); list.current?.scrollTo(0, 0) }}
              className="-mb-px flex h-11 cursor-pointer items-center gap-1 border-b-2 border-transparent font-medium text-ink-4 hover:text-ink-1 aria-pressed:border-accent aria-pressed:font-semibold aria-pressed:text-ink-1 sm:gap-1.5"
            >
              {kind && <i className={`size-1.5 rounded-[2px] bg-current sm:size-2 ${changes[kind].color}`} />}
              {kind ? changes[kind].plural : 'All'}
              <span className={`font-normal text-ink-4 sm:text-xs ${kind ? 'max-sm:sr-only' : ''}`}>{count}</span>
            </button>
          )
        ))}
      </div>
      {activityError && <p className="px-3 py-2 text-xs text-accent-high sm:px-5">Change details are unavailable. You can still compare versions.</p>}
      <div ref={list} className="relative max-h-[28rem] overflow-y-auto rounded-b-lg [scrollbar-width:thin]">
        <div className={`${columns} sticky top-0 z-10 h-9 border-b border-ink-7 bg-surface-1 text-[11px] font-medium text-ink-4 sm:text-xs`}>
          <span>Version</span>
          <span className="hidden sm:block">Written</span>
          <span>What changed</span>
          <span className="text-right">Δ size</span>
        </div>
        {visible.map(({ version: v, previous, kind, title, tag }) => {
          const current = v.id === (selected ?? rows[0].version.id)
          const delta = previous ? v.est_total_bytes - previous.est_total_bytes : 0
          const age = <time dateTime={v.last_modified} title={formatTime(v.last_modified)} className="text-ink-4">{formatRelative(v.last_modified, now)}</time>
          const url = dbPath(`/manifests/${v.id}`)
          return (
            <div
              key={v.id}
              ref={current ? active : undefined}
              onPointerEnter={e => { if (e.pointerType === 'mouse') onFocus(v.id) }}
              onPointerLeave={() => onFocus()}
              className={`${columns} relative min-h-13 border-b border-ink-7/60 py-1.5 text-xs last:border-0 hover:bg-surface-0 sm:min-h-11 sm:text-[13px] ${
                current ? 'bg-accent-low/45 shadow-[inset_3px_0_var(--color-accent)]' : v.id === focus ? 'bg-surface-0' : ''
              }`}
            >
              <span className="min-w-0">
                <Link
                  to={url}
                  aria-label={`Open manifest #${v.id}`}
                  className={`relative z-1 font-mono font-semibold break-all hover:text-accent-high hover:underline ${current ? 'text-accent-high' : 'text-ink-1'}`}
                >#{v.id}</Link>
                <span className="block text-[10px] sm:hidden">{age}</span>
              </span>
              <span className="hidden sm:block">{age}</span>
              {previous ? (
                <button
                  className="flex min-w-0 cursor-pointer items-center gap-1.5 text-left after:absolute after:inset-0 focus-visible:after:-outline-offset-2 focus-visible:after:outline-2 focus-visible:after:outline-accent sm:gap-2.5"
                  onClick={() => onOpen(v.id)}
                  aria-current={current || undefined}
                  aria-label={`Compare #${previous.id} to #${v.id}, ${title}`}
                >
                  <ChangeIcon kind={kind} />
                  <span className="line-clamp-2 break-words">
                    {title}{tag && <span className="ml-1 hidden font-mono text-xs text-ink-4 sm:inline"> · {tag}</span>}
                  </span>
                </button>
              ) : (
                <Link to={url} className="flex items-center gap-2 text-ink-4 after:absolute after:inset-0"><ChangeIcon kind={kind} />{title}</Link>
              )}
              <span className={`text-right whitespace-nowrap ${delta ? '' : 'text-ink-5'}`}>{signedChange(delta, true)}</span>
              <svg className="hidden text-ink-4 sm:block" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                <path d="m6 3 5 5-5 5" />
              </svg>
            </div>
          )
        })}
        {!visible.length && <p className="p-4 text-sm text-ink-4">No matching changes in the latest versions.</p>}
      </div>
    </>
  )
}

const fields = {
  l0_count: 'L0 SSTs', sorted_run_count: 'Sorted runs', sst_count: 'SSTs',
  est_total_bytes: 'Size (bytes)', checkpoint_count: 'Checkpoints',
  writer_epoch: 'Writer epoch', compactor_epoch: 'Compactor epoch',
} as const
const fieldKeys = Object.keys(fields) as (keyof typeof fields)[]

export function ManifestComparison({ rows, from, to, onClose }: {
  rows: HistoryRow[]
  from: ManifestSummaryDto
  to: ManifestSummaryDto
  onClose: () => void
}) {
  const dbPath = useDbPath()
  const included = rows.filter(r => r.version.id > from.id && r.version.id <= to.id)
  const single = included.length === 1 ? included[0] : undefined
  const breakdown = counts(included).filter(c => c.count).map(({ kind, count }) =>
    `${count} ${(count === 1 ? changes[kind].label : changes[kind].plural).toLowerCase()}`).join(' · ')
  const link = (id: number) => (
    <Link className="font-mono hover:text-accent-high hover:underline" to={dbPath(`/manifests/${id}`)}>#{id}</Link>
  )
  return (
    <div className="p-3.5 sm:p-5">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="font-sans! text-sm font-semibold sm:text-base">{link(from.id)} → {link(to.id)}</h2>
          {from.last_modified && to.last_modified && (
            <p className="mt-1 text-[11px] text-ink-4 sm:text-xs">
              {precise.format(Date.parse(from.last_modified))} → {precise.format(Date.parse(to.last_modified))}
            </p>
          )}
        </div>
        <button aria-label="Close comparison" onClick={onClose} className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-md border border-ink-7 text-ink-4 hover:bg-surface-0">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="m3 3 10 10M3 13 13 3" /></svg>
        </button>
      </div>
      <div className="my-3 flex items-center gap-2.5 rounded-lg bg-accent-low/45 p-3 text-xs break-words sm:text-[13px]">
        {single && <ChangeIcon kind={single.kind} />}
        <div className="min-w-0">
          <div className="font-semibold">{single ? single.title : `${included.length} changes`}</div>
          <div className="text-ink-4">{single ? single.detail : breakdown}</div>
        </div>
      </div>
      <table className="w-full table-fixed text-right text-[11px] [overflow-wrap:anywhere] sm:text-[13px]">
        <thead className="text-ink-4">
          <tr>
            <th className="w-[29%] text-left font-medium">Metric</th>
            <th className="py-1.5 font-medium">{link(from.id)}</th>
            <th className="font-medium">{link(to.id)}</th>
            <th className="w-[21%] font-medium">Change</th>
          </tr>
        </thead>
        <tbody>
          {fieldKeys.map(key => {
            const delta = to[key] - from[key]
            return (
              <tr key={key} className={`border-t border-ink-7/60 ${delta ? 'font-semibold' : ''}`}>
                <th className="py-2 text-left font-normal text-ink-4">
                  {key === 'est_total_bytes' ? <>Size<span className="hidden sm:inline"> (bytes)</span></> : fields[key]}
                </th>
                {[from, to].map(m => (
                  <td key={m.id} className="pl-1">
                    {key === 'est_total_bytes' ? (
                      <>
                        <span className="sm:hidden" title={`${m[key].toLocaleString()} bytes`}>{formatBytes(m[key])}</span>
                        <span className="hidden sm:inline">{m[key].toLocaleString()}</span>
                      </>
                    ) : m[key].toLocaleString()}
                  </td>
                ))}
                <td className={delta ? 'text-accent-high' : 'text-ink-5'}>{signedChange(delta, key === 'est_total_bytes')}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <Link className="mt-2 inline-block text-sm font-medium text-accent-high hover:underline" to={dbPath(`/manifests/diff?a=${from.id}&b=${to.id}`)}>
        Open full diff →
      </Link>
    </div>
  )
}
