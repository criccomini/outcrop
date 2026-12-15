import { useEffect, useState } from 'react'
import { formatRelative, formatTime } from '../lib/format'
import { metrics, signedChange, type ChangeKind, type HistoryRow, type SizeMetric } from '../lib/manifestHistory'
import { changes } from './ManifestHistoryChart'

const kinds = Object.keys(changes) as ChangeKind[]
const columns = 'grid grid-cols-[minmax(3.5rem,auto)_1fr_auto] items-center gap-x-2 px-3 sm:grid-cols-[1fr_1fr_3.5fr_minmax(6.5rem,1fr)_1rem] sm:gap-x-3 sm:px-5'
const pager = 'cursor-pointer rounded-md border border-ink-7 px-2 py-1.5 enabled:hover:bg-surface-2 disabled:cursor-default disabled:opacity-40 max-[360px]:px-1.5 sm:px-2.5'

export function ChangeBadge({ kind, labeled = false }: { kind: ChangeKind; labeled?: boolean }) {
  const change = changes[kind]
  const color = labeled && kind === 'compaction' ? 'text-accent-high' : change.color
  return (
    <span className={`inline-flex shrink-0 items-center justify-center rounded-md bg-current/10 ${color} ${labeled
      ? 'gap-1 px-2 py-1 text-[11px] leading-3.5 font-semibold max-[380px]:px-1.5'
      : 'size-5 sm:size-6'}`}>
      <svg className={labeled ? 'size-3.5 max-[380px]:hidden' : 'size-3.5 sm:size-4'} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d={change.icon} />
      </svg>
      {labeled && change.label}
    </span>
  )
}

export function ManifestChanges({
  rows, sizeMetric, selected, filter, onFilter, focus, onFocus, onOpen, activityError,
}: {
  rows: HistoryRow[]
  sizeMetric: SizeMetric
  selected?: number
  filter?: ChangeKind
  onFilter: (kind?: ChangeKind) => void
  focus?: number
  onFocus: (id?: number) => void
  onOpen: (row: HistoryRow) => void
  activityError: boolean
}) {
  const visible = filter ? rows.filter(r => r.kind === filter) : rows
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  return (
    <>
      <div role="group" aria-label="Filter versions" className="flex flex-wrap items-center gap-x-3 border-b border-ink-7 px-3 text-[11px] max-[380px]:gap-x-2 sm:gap-x-6 sm:px-5 sm:text-[13px]">
        {[undefined, ...kinds].map(kind => {
          const count = kind ? rows.filter(r => r.kind === kind).length : rows.length
          if (!count && filter !== kind) return null
          return (
            <button
              key={kind ?? 'all'}
              aria-pressed={filter === kind}
              onClick={() => onFilter(kind)}
              className="-mb-px flex h-11 cursor-pointer items-center gap-1 border-b-2 border-transparent font-medium text-ink-4 hover:text-ink-1 aria-pressed:border-accent aria-pressed:font-semibold aria-pressed:text-ink-1 sm:gap-1.5"
            >
              {kind && <i className={`size-1.5 rounded-[2px] bg-current sm:size-2 ${changes[kind].color}`} />}
              {kind ? changes[kind].plural : 'All'}
              <span className={`font-normal text-ink-4 sm:text-xs ${kind ? 'max-sm:sr-only' : ''}`}>{count}</span>
            </button>
          )
        })}
      </div>
      {activityError && <p className="px-3 py-2 text-xs text-accent-high sm:px-5">Change summaries are unavailable. Open a version to see its details.</p>}
      <div className={`${columns} sticky top-14 z-10 h-9 border-b border-ink-7 bg-surface-1 text-[11px] font-medium text-ink-4 sm:text-xs`}>
        <span>Version</span>
        <span className="hidden sm:block">Written</span>
        <span>What changed</span>
        <span className="text-right">Δ {metrics[sizeMetric]}</span>
      </div>
      {visible.map(row => {
        const { version: v, previous, kind, title, tag } = row
        const current = v.id === selected
        const delta = previous ? v[sizeMetric] - previous[sizeMetric] : 0
        const age = <time dateTime={v.last_modified} title={formatTime(v.last_modified)} className="text-ink-4">{formatRelative(v.last_modified, now)}</time>
        return (
          <button
            type="button"
            key={v.id}
            aria-label={`Open manifest #${v.id}, ${title}`}
            aria-haspopup="dialog"
            aria-expanded={current}
            onClick={() => onOpen(row)}
            onPointerEnter={e => { if (e.pointerType === 'mouse') onFocus(v.id) }}
            onPointerLeave={() => onFocus()}
            className={`${columns} min-h-13 w-full cursor-pointer scroll-mt-24 border-b border-ink-7/60 py-1.5 text-left text-xs focus-visible:-outline-offset-2 focus-visible:outline-accent sm:min-h-11 sm:text-[13px] ${
              current ? 'bg-accent-low/45 shadow-[inset_3px_0_var(--color-accent)]' : v.id === focus ? 'bg-surface-0' : 'hover:bg-surface-0'
            }`}
          >
            <span className="min-w-0">
              <span className={`font-mono font-semibold break-all ${current ? 'text-accent-high' : 'text-ink-1'}`}>#{v.id}</span>
              <span className="block text-[10px] sm:hidden">{age}</span>
            </span>
            <span className="hidden sm:block">{age}</span>
            <span className="flex min-w-0 items-center gap-1.5 sm:gap-2.5">
              <ChangeBadge kind={kind} />
              <span className="line-clamp-2 wrap-anywhere">
                {title}{tag && <span className="ml-1 hidden font-mono text-xs text-ink-4 sm:inline"> · {tag}</span>}
              </span>
            </span>
            <span className={`text-right whitespace-nowrap ${delta ? '' : 'text-ink-5'}`}>{signedChange(delta, true)}</span>
            <svg className="hidden text-ink-4 sm:block" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <path d="m6 3 5 5-5 5" />
            </svg>
          </button>
        )
      })}
      {!visible.length && <p className="border-b border-ink-7 p-4 text-sm text-ink-4">No matching changes on this page.</p>}
    </>
  )
}

export function ManifestPager({ range, older, newer, latest, onPage }: {
  range: string
  older?: number
  newer?: number
  latest: boolean
  onPage: (end?: number) => void
}) {
  return (
    <nav aria-label="Manifest pages" className="flex flex-wrap items-center justify-between gap-1 px-3 py-2.5 text-xs text-ink-4 max-[360px]:text-[11px] sm:px-5">
      <span>{range}<span className="max-sm:hidden"> manifests</span></span>
      <div className="flex gap-1.5">
        {newer !== undefined && <button className="cursor-pointer px-1 font-medium text-accent-high hover:underline" onClick={() => onPage()}>Latest</button>}
        <button className={pager} disabled={latest} onClick={() => onPage(newer)}>Newer</button>
        <button className={pager} disabled={older === undefined} onClick={() => onPage(older)}>Older</button>
      </div>
    </nav>
  )
}
