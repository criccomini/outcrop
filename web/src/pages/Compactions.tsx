import { useEffect, useMemo, useRef, useState } from 'react'
import { useCompactions } from '../api/client'
import type { VersionedCompactionsDto } from '../api/types'
import { CompactionTimeline } from '../components/CompactionTimeline'
import { JobDrawer, VersionsDrawer } from '../components/CompactionDrawers'
import { jobOutputs } from '../components/CompactionJobs'
import { OutputSparkline } from '../components/CompactionProgress'
import { NavIcon } from '../components/NavIcon'
import { QueryGate } from '../components/QueryGate'
import { destination, inputs, jobHistory, latestObservedMs, runProgress, type JobHistory } from '../lib/compactionTimeline'
import { formatBytes, formatRelative, formatTime } from '../lib/format'

const grid = 'grid w-full grid-cols-[3.5rem_2.5rem_minmax(0,1fr)_auto_0.75rem] items-center gap-x-1 gap-y-1 px-3 text-left max-[360px]:px-2 sm:grid-cols-[var(--id-col,4.5rem)_minmax(4rem,0.8fr)_minmax(4rem,0.8fr)_minmax(0,2fr)_minmax(6.5rem,1.2fr)_minmax(7rem,1.45fr)_1rem] sm:gap-x-2 sm:px-5 @min-[54rem]:[--id-col:13rem]'
const control = 'h-8 cursor-pointer rounded-md border border-ink-7 bg-surface-1 px-2 text-[11px] font-medium hover:bg-surface-0 focus-visible:outline-accent disabled:cursor-default disabled:opacity-40 sm:px-3 sm:text-xs'
const pageSize = 50
type Snapshot = { history: JobHistory[]; now: number }

export default function Compactions() {
  const query = useCompactions(200, { progress: true })
  return (
    <div>
      <h1 className="text-3xl">Compactions</h1>
      <div className="mt-5 space-y-4 tabular-nums">
        <QueryGate query={query}>
          {versions => versions.length ? <History versions={versions} /> : (
            <div className="rounded-lg border border-ink-7 bg-surface-1 p-4 text-sm text-ink-4">
              No compactions file. The compactor has never run against this database.
            </div>
          )}
        </QueryGate>
      </div>
    </div>
  )
}

function History({ versions }: { versions: VersionedCompactionsDto[] }) {
  const latestObserved = useMemo(() => latestObservedMs(versions), [versions])
  const skew = useRef(0)
  const [now, setNow] = useState(() => Math.max(Date.now(), latestObserved ?? 0))
  const [paused, setPaused] = useState<Snapshot>()
  const [segment, setSegment] = useState('')
  const [barHighlight, setBarHighlight] = useState<string>()
  const [rowHighlight, setRowHighlight] = useState<string>()
  const highlight = barHighlight ?? rowHighlight
  const [page, setPage] = useState(0)
  const jobsPanel = useRef<HTMLElement>(null)
  const [selected, setSelected] = useState<{ row: JobHistory; follow: boolean; snapshot: Snapshot; runVersion?: number }>()
  const [comparison, setComparison] = useState<VersionedCompactionsDto[]>()
  useEffect(() => {
    if (latestObserved !== undefined) {
      const diff = latestObserved - Date.now()
      if (diff > skew.current) skew.current = diff
      setNow(prev => Math.max(prev, Date.now() + skew.current, latestObserved))
    }
  }, [latestObserved])
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now() + skew.current), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const viewNow = latestObserved !== undefined ? Math.max(now, latestObserved) : now

  const history = useMemo(() => jobHistory(versions), [versions])
  // Keep the frozen timeline filterable even as jobs age out of the live list.
  const segments = new Map(history.map(r => [r.segmentId, r.segment]))
  for (const r of paused?.history ?? []) segments.set(r.segmentId, r.segment)
  const hasSegment = !segment || segments.has(segment)
  const filter = hasSegment ? segment : ''
  useEffect(() => {
    if (!hasSegment) setSegment('')
  }, [hasSegment])
  const forSegment = (jobs: JobHistory[]) => filter ? jobs.filter(r => r.segmentId === filter) : jobs
  const rows = forSegment(history)
  const active = rows.filter(r => r.live).length
  const maxPage = Math.max(0, Math.ceil(rows.length / pageSize) - 1)
  useEffect(() => {
    if (page > maxPage) setPage(maxPage)
  }, [page, maxPage])
  const offset = Math.min(page, maxPage) * pageSize
  const current = rows.slice(offset, offset + pageSize)
  const hoveredRowPresent = !!rowHighlight && current.some(r => r.job.id === rowHighlight)
  useEffect(() => {
    if (rowHighlight && !hoveredRowPresent) setRowHighlight(undefined)
  }, [rowHighlight, hoveredRowPresent])
  // Pin the drawer to its last observed version when opened from the paused
  // timeline or when a live job leaves the retained window.
  const latest = selected?.follow && history.find(r => r.job.id === selected.row.job.id)
  useEffect(() => {
    if (latest && selected && latest !== selected.row) {
      setSelected(prev => prev && prev.follow && prev.row.job.id === latest.job.id
        ? { ...prev, row: latest, snapshot: { history, now: viewNow } }
        : prev)
    }
  }, [latest, selected, history, viewNow])
  const detail = latest || (selected && { ...selected.row, live: false })
  const source = latest ? undefined : selected?.snapshot
  function showPage(index: number) {
    setPage(index)
    jobsPanel.current?.focus({ preventScroll: true })
    jobsPanel.current?.scrollIntoView({ block: 'start' })
  }
  function open(row: JobHistory, snapshot?: Snapshot, runVersion?: number) {
    setComparison(undefined)
    setBarHighlight(undefined)
    setRowHighlight(undefined)
    setSelected({ row, follow: !snapshot, snapshot: snapshot ?? { history, now: viewNow }, runVersion })
  }

  return (
    <>
      <CompactionTimeline
        rows={paused ? forSegment(paused.history) : rows} now={paused?.now ?? viewNow}
        paused={!!paused} onTogglePause={() => setPaused(paused ? undefined : { history, now: viewNow })}
        highlight={highlight} onHighlight={setBarHighlight} onOpen={(row, runVersion) => open(row, paused, runVersion)}
      />
      <section ref={jobsPanel} tabIndex={-1} className="@container scroll-mt-16 rounded-lg border border-ink-7/60 bg-surface-1 shadow-sm outline-none" aria-label="Compaction jobs">
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 pt-4 pb-2 sm:px-5">
          <div className="flex items-center gap-2">
            <h2 className="font-sans! text-sm font-semibold tracking-tight sm:text-base">Jobs</h2>
            <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${active ? 'bg-accent-low text-accent-high' : 'bg-surface-2 text-ink-4'}`}>
              <i className="size-1.5 rounded-full bg-current" />{active ? `${active} active` : 'Idle'}
            </span>
          </div>
          <div className="flex items-center gap-1.5 sm:gap-2">
            {(segments.size > 1 || filter) && (
              <div className="relative flex items-center">
                <select aria-label="Segment" className={`${control} max-w-29 appearance-none pr-6 sm:max-w-48 sm:pr-8`} value={filter}
                  onChange={e => { setSegment(e.target.value); setPage(0) }}>
                  <option value="">All segments</option>
                  {[...segments].sort(([a], [b]) => a.localeCompare(b)).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                </select>
                <svg className="pointer-events-none absolute right-1.5 text-ink-4 sm:right-2.5" width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M5 8l5 5 5-5" />
                </svg>
              </div>
            )}
            <button className={`${control} inline-flex items-center gap-1.5`} aria-haspopup="dialog"
              onClick={() => { setSelected(undefined); setComparison(versions) }}>
              <svg className="max-[385px]:hidden" width="15" height="15" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 4v6h6M3 10a9 9 0 1 1 2 8M12 7v5l3 2" />
              </svg>
              Versions <span className="hidden font-mono sm:inline">v{versions[0].id}</span>
            </button>
          </div>
        </div>
        <div className={`${grid} h-9 border-b border-ink-7 text-xs font-medium text-ink-4 max-sm:hidden`}>
          <span>Job ID</span><span>Started</span><span>Segment</span><span>Compaction</span><span>Last status</span><span className="text-right">Output</span>
        </div>
        {current.map(row => (
          <JobRow key={row.job.id} row={row} now={viewNow} selected={selected?.row.job.id === row.job.id}
            hovered={highlight === row.job.id} onHighlight={setRowHighlight} onOpen={open} />
        ))}
        {!rows.length && <p className="p-5 text-sm text-ink-4">No jobs in the retained versions.</p>}
        {rows.length > pageSize && (
          <div className="flex items-center justify-between border-t border-ink-7 px-3 py-2 text-xs text-ink-4 sm:px-5">
            {offset + 1}–{offset + current.length} of {rows.length} jobs
            <div className="flex gap-1.5">
              <button className={control} disabled={!offset} onClick={() => showPage(offset / pageSize - 1)}>Newer</button>
              <button className={control} disabled={offset + pageSize >= rows.length} onClick={() => showPage(offset / pageSize + 1)}>Older</button>
            </div>
          </div>
        )}
      </section>
      {detail && (
        <JobDrawer key={detail.job.id} row={detail} history={source?.history ?? history}
          runVersion={selected?.runVersion} onOpen={run => open(run.row, source, run.version)}
          onClose={() => setSelected(undefined)} />
      )}
      {comparison && <VersionsDrawer key={`${comparison[0].id}-${comparison.length}`} versions={comparison} onClose={() => setComparison(undefined)} />}
    </>
  )
}

function JobRow({ row, now, hovered, selected, onHighlight, onOpen }: {
  row: JobHistory; now: number; hovered: boolean; selected: boolean
  onHighlight: (id?: string) => void; onOpen: (row: JobHistory) => void
}) {
  const { job, created } = row
  const l0 = job.sources.some(s => s.kind === 'l0')
  const files = useMemo(() => jobOutputs(job), [job])
  const progress = runProgress(row)
  const showProgress = progress.length > 1 && progress.some(s => s.bytes > 0)
  const iso = created !== undefined ? new Date(created).toISOString() : undefined
  return (
    <button
      aria-haspopup="dialog" aria-expanded={selected}
      className={`${grid} min-h-11 cursor-pointer border-b border-ink-7/60 py-2 text-xs last:border-0 hover:bg-surface-0 focus-visible:-outline-offset-2 focus-visible:outline-accent sm:text-[13px] ${selected ? 'bg-accent-low/40' : hovered ? 'bg-surface-0' : ''}`}
      onClick={() => onOpen(row)}
      onPointerEnter={e => { if (e.pointerType === 'mouse') onHighlight(job.id) }} onPointerLeave={() => onHighlight()}
    >
      <span className="font-mono text-xs whitespace-nowrap max-sm:text-[11px]" title={job.id}>
        <span className="sr-only">Job ID </span>
        <span className="sr-only @min-[54rem]:not-sr-only">{job.id.slice(0, -6)}</span>
        <span aria-hidden="true" className="@min-[54rem]:hidden">…</span>{job.id.slice(-6)}
      </span>
      <time className="text-ink-4 max-sm:col-start-1 max-sm:row-start-2 max-sm:text-[10px]" dateTime={iso} title={formatTime(iso)}>{formatRelative(iso, now)}</time>
      <span className="truncate font-mono max-sm:col-start-2 max-sm:row-start-2 max-sm:text-[11px]" title={row.segment}>{row.segment}</span>
      <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 max-sm:col-span-2 max-sm:col-start-2 max-sm:row-start-1 max-sm:text-[11px]">
        <span className={`hidden size-6 items-center justify-center rounded-md bg-current/10 md:inline-flex ${l0 ? 'text-teal-700' : 'text-accent'}`}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d={l0 ? 'M4 4h4v4H4zM4 16h4v4H4zM11 6c3 0 2 6 6 6h4m-4-4 4 4-4 4M11 18c3 0 2-4 5-5' : 'M4 4h3c5 0 4 8 9 8h4m-4-4 4 4-4 4M4 20h3c3 0 4-3 5-5'} />
          </svg>
        </span>
        {inputs(job)}<span className="text-ink-4">→</span>
        <span className="font-mono font-semibold">{destination(job)}</span>
      </span>
      <span className={`flex items-center gap-1.5 text-xs capitalize max-[375px]:[&>*]:hidden max-sm:col-start-3 max-sm:row-start-2 max-sm:text-[11px] ${job.status === 'failed' ? 'text-rose-700' : row.live ? 'font-medium text-accent-high' : 'text-ink-4'}`}>
        {job.status === 'completed' ? (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="text-teal-700" aria-hidden="true">
            <path d="M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0m5 0 3 3 5-6" />
          </svg>
        ) : job.status === 'compacted' ? <NavIcon name="layers" /> : <i className="mx-1 size-1.5 rounded-full bg-current" />}
        {job.status}
      </span>
      <span className="flex items-center justify-end gap-x-1 text-right whitespace-nowrap max-sm:col-start-4 sm:gap-x-2 max-sm:row-span-2 max-sm:row-start-1">
        {showProgress && (
          <span className="h-5 w-10 min-w-0 text-accent max-[360px]:w-6 sm:w-14">
            <OutputSparkline samples={progress} />
          </span>
        )}
        {files.length ? (
          <span className={`flex flex-col items-end gap-x-2 ${showProgress ? 'leading-[14px]' : '@min-[54rem]:flex-row @min-[54rem]:items-baseline'}`}>
            <span className={`order-last text-[11px] text-ink-4 ${showProgress ? '' : '@min-[54rem]:order-none'}`}>
              {files.length} SST{files.length === 1 ? '' : 's'}{!job.output_ssts.length && <span className="@max-[54rem]:sr-only"> partial</span>}
            </span>
            <span className="font-semibold lg:min-w-16">{formatBytes(files.reduce((n, f) => n + f.est_bytes, 0))}</span>
          </span>
        ) : '—'}
      </span>
      <svg width="13" height="13" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.6" fill="none" aria-hidden="true" className="text-ink-4 max-sm:col-start-5 max-sm:row-span-2 max-sm:row-start-1">
        <path d="m6 3 5 5-5 5" />
      </svg>
    </button>
  )
}
