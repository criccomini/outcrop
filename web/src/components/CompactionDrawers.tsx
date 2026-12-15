import { useState } from 'react'
import { Link } from 'react-router-dom'
import type { CompactionDto, VersionedCompactionsDto } from '../api/types'
import {
  destination, elapsed, inputs, preciseClock, workerGroup, workerLabel, workerRuns, type JobHistory, type WorkerRun,
} from '../lib/compactionTimeline'
import { useDbPath } from '../lib/dbroute'
import { formatBytes, formatTime } from '../lib/format'
import { EstimatedInput, jobOutputs, outputsText } from './CompactionJobs'
import { ProgressHistory } from './CompactionProgress'
import { Drawer, Row } from './Details'
import { StatusBadge } from './StatusBadge'

const action = 'inline-flex items-center justify-center rounded-md border border-ink-7 bg-surface-1 px-2.5 py-1.5 text-xs font-medium text-ink-2 shadow-sm hover:border-accent/50 hover:text-accent-high focus-visible:outline-accent'
const heading = 'font-sans! text-lg font-semibold tracking-tight'
const section = 'mt-4 mb-2 text-sm font-semibold text-ink-1'

function MergeDiagram({ job }: { job: CompactionDto }) {
  const sources = job.sources.slice(0, 5)
  const more = job.sources.length - sources.length
  const count = sources.length + Number(more > 0)
  if (!count) return null
  const height = 26 * count - 4
  const middle = height / 2
  const chip = 'h-[22px] rounded border border-ink-7 bg-surface-1 px-1.5 text-center font-mono text-[11px] leading-5'
  return (
    <div className="mt-4 flex items-center justify-center rounded-lg border border-ink-7 bg-surface-0/60 p-3">
      <div className="grid shrink-0 gap-1">
        {sources.map(s => (
          <span key={s.kind + s.id} className={chip} title={s.id}>
            {s.kind === 'l0' ? 'L0 …' + s.id.slice(-6) : 'SR ' + s.id}
          </span>
        ))}
        {more > 0 && <span className={chip}>+{more} more</span>}
      </div>
      <svg aria-hidden="true" className="min-w-6 flex-1 text-accent" viewBox={`0 0 100 ${height}`} height={height}
        preserveAspectRatio="none" fill="none" stroke="currentColor" strokeWidth="1.4">
        {Array.from({ length: count }, (_, i) => {
          const y = 11 + i * 26
          return <path key={i} d={`M0 ${y}C52 ${y} 42 ${middle} 88 ${middle}`} opacity=".75" />
        })}
        <path d={`M85 ${middle}h13m-7-5 7 5-7 5`} />
      </svg>
      <div className="max-w-[51%] rounded-lg border border-accent/30 bg-accent-low/60 px-2 py-2 text-center">
        <div className="font-mono text-xs font-semibold">{destination(job)}</div>
        <div className="mt-0.5 text-[11px] text-ink-4">{outputsText(job)}</div>
      </div>
    </div>
  )
}

const executionGrid = 'grid grid-cols-[4.5rem_3rem_minmax(0,1fr)_3.25rem] items-center gap-1.5 px-1 text-[11px] tabular-nums'

function ConcurrentExecution({ runs, jobId, runVersion, onOpen }: {
  runs: WorkerRun[]; jobId: string; runVersion?: number; onOpen: (run: WorkerRun) => void
}) {
  const execution = workerGroup(runs, jobId, runVersion)
  if (!execution) return null
  const { selected, group, start, width } = execution
  const multipleWorkers = group.some(r => r.workerId !== selected.workerId)
  return (
    <section aria-label="Concurrent execution" className="mt-4">
      <div className="flex items-baseline justify-between gap-2">
        <h4 className="text-sm font-semibold">Concurrent execution</h4>
        <span className="font-mono text-[11px] text-ink-4">{preciseClock.format(start)}</span>
      </div>
      <div className={`${executionGrid} mt-2 h-6 text-ink-4`}>
        <span>Segment</span>
        <span className="text-right">Queued</span>
        <div className="flex justify-between whitespace-nowrap text-[10px]">
          <span>0</span><span className="max-[370px]:hidden">{elapsed(width / 2)}</span><span>{elapsed(width)}</span>
        </div>
        <span className="text-right">Run</span>
      </div>
      {group.map(run => {
        const { job, segment } = run.row
        const current = run === selected
        const duration = run.live
          ? (run.end > run.start ? `${elapsed(run.end - run.start)}+` : 'Active')
          : (run.end === run.start ? '<1 ms' : elapsed(run.end - run.start))
        return (
          <button key={run.version + job.id} type="button" disabled={current} aria-current={current}
            title={`Job ${job.id} · ${preciseClock.format(run.start)}`}
            onClick={() => onOpen(run)}
            className={`${executionGrid} w-full rounded text-left focus-visible:outline-accent ${current ? 'bg-accent-low/50 text-accent-high' : 'cursor-pointer hover:bg-surface-0'}`}>
            <span className="py-1 font-mono leading-4">
              <span className="block truncate font-semibold" title={segment}>{segment}</span>
              <span className="block truncate text-[10px] text-ink-4">{destination(job)}</span>
              {multipleWorkers && <span className="block truncate text-[10px] text-ink-4" title={run.workerId}>
                {run.workerId ? workerLabel(run.workerId) : '—'}
              </span>}
            </span>
            <span className="text-right text-ink-4">{run.queued === undefined ? '—' : run.queued === 0 ? '<1 ms' : elapsed(run.queued)}</span>
            <span className="relative flex h-full items-center border-x border-ink-7">
              <i className="absolute inset-y-0 left-1/2 border-l border-ink-7" />
              <span className={`absolute h-2.5 min-w-[2px] rounded-xs ${current ? 'bg-accent' : 'bg-ink-5'}`}
                style={{ left: (run.start - start) * 100 / width + '%', width: (run.end - run.start) * 100 / width + '%' }} />
            </span>
            <span className="text-right font-semibold whitespace-nowrap">{duration}</span>
          </button>
        )
      })}
    </section>
  )
}

export function JobDrawer({ row, history, runVersion, onOpen, onClose }: {
  row: JobHistory; history: JobHistory[]; runVersion?: number
  onOpen: (run: WorkerRun) => void; onClose: () => void
}) {
  const dbPath = useDbPath()
  const [allFiles, setAllFiles] = useState(false)
  const { job, steps, version, created } = row
  const outputs = jobOutputs(job)
  const max = outputs.reduce((n, o) => Math.max(n, o.est_bytes), 1)
  const suffix = row.live ? '' : '?version=' + version
  const title = job.is_drain ? 'Drain' : job.sources.some(s => s.kind === 'l0') ? 'L0 merge' : 'Run merge'
  return (
    <Drawer title="Compaction" id={job.id} onClose={onClose} heading={
      <h3 className={`${heading} min-w-0 wrap-anywhere`}>{title} · <span className="font-mono text-accent-high">{row.segment}</span></h3>
    }>
      <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-xs text-ink-4">
        <StatusBadge status={job.status} />
        {created !== undefined && <time dateTime={new Date(created).toISOString()} title={new Date(created).toLocaleString()}>Started {preciseClock.format(created)}</time>}
      </div>
      <MergeDiagram job={job} />
      <div className="mt-2 flex justify-between text-xs text-ink-4">
        <span>Estimated input</span><EstimatedInput row={row} />
      </div>
      <ProgressHistory key={runVersion ?? 'latest'} row={row} runVersion={runVersion} />
      <ConcurrentExecution runs={workerRuns(history)} jobId={job.id} runVersion={runVersion} onOpen={onOpen} />
      <div className="mt-4 mb-1 flex items-baseline justify-between gap-2">
        <h4 className="text-sm font-semibold">Status history</h4>
        <Link className="text-xs text-ink-4 hover:text-accent-high" to={dbPath('/compactions/' + version)}>Last seen in <span className="font-mono">v{version}</span></Link>
      </div>
      <ol>
        {steps.map(step => (
          <li key={step.version}>
            {step.gap && <p className="my-1 text-xs text-ink-4">Gap in observations</p>}
            <Link to={dbPath('/compactions/' + step.version)}
              className="flex items-center gap-2 py-1 text-xs hover:text-accent-high">
              <i className={`size-2 rounded-full ${step.status === 'failed' ? 'bg-rose-600' : step === steps.at(-1) ? 'bg-accent' : 'bg-ink-6'}`} />
              <span className="capitalize">{step.status}</span>
              <span className="ml-auto text-[11px] text-ink-4 tabular-nums" title={step.at !== undefined ? new Date(step.at).toLocaleString() : undefined}>
                {step.at !== undefined ? preciseClock.format(step.at) : '—'}
              </span>
              <span className="font-mono text-[11px] text-ink-4">v{step.version}</span>
            </Link>
          </li>
        ))}
      </ol>
      {outputs.length > 0 && (
        <>
          <h4 className={section}>{job.output_ssts.length ? 'Output SSTs' : 'Partial output SSTs'}</h4>
          {(allFiles ? outputs : outputs.slice(0, 10)).map(o => (
            <Link key={o.ulid} to={dbPath('/lsm?sst=' + o.ulid)} title={o.ulid}
              className="flex items-center gap-2 py-1 text-xs hover:text-accent-high">
              <span className="font-mono">…{o.ulid.slice(-6)}</span>
              <span className="h-1.5 flex-1 overflow-hidden rounded-xs bg-surface-2">
                <span className="block h-full rounded-xs bg-accent/70" style={{ width: 100 * o.est_bytes / max + '%' }} />
              </span>
              <span className="w-17 text-right tabular-nums">{formatBytes(o.est_bytes)}</span>
            </Link>
          ))}
          {!allFiles && outputs.length > 10 && (
            <button className="cursor-pointer text-xs font-medium text-accent-high" onClick={() => setAllFiles(true)}>Show all {outputs.length} SSTs</button>
          )}
        </>
      )}
      <details className="my-4 border-t border-ink-7 pt-3">
        <summary className="cursor-pointer text-xs font-medium">Job and worker details</summary>
        <Row label="Job"><span className="font-mono text-xs">{job.id}</span></Row>
        {job.worker && <>
          <Row label="Worker"><span className="font-mono text-xs">{job.worker.worker_id}</span></Row>
          <Row label="Heartbeat">{formatTime(job.worker.last_heartbeat)}</Row>
        </>}
        <Row label="Processed">{formatBytes(job.bytes_processed)}</Row>
      </details>
      <Link className={action} to={dbPath('/compactions/job/' + job.id + suffix)}>Full job details →</Link>
    </Drawer>
  )
}

function StatusChanges({ from, to }: { from: VersionedCompactionsDto; to: VersionedCompactionsDto }) {
  const before = new Map(from.compactions.map(job => [job.id, job]))
  const after = new Map(to.compactions.map(job => [job.id, job]))
  const ids = [...new Set([...after.keys(), ...before.keys()])]
    .filter(id => after.get(id)?.status !== before.get(id)?.status)
  if (!ids.length) return <p className="mt-3 text-xs text-ink-4">No status changes</p>
  return (
    <ul className="mt-2 divide-y divide-ink-7">
      {ids.map(id => {
        const job = after.get(id) ?? before.get(id)!
        return (
          <li key={id} className="py-2 text-xs">
            <span className="font-medium wrap-anywhere" title={id}>
              {job.segment && <span className="mr-2 font-mono">{job.segment.utf8 ?? '0x' + job.segment.hex}</span>}
              {inputs(job)} → {destination(job)}
            </span>
            <div className="mt-1 text-ink-4">{before.get(id)?.status ?? 'Not listed'} → {after.get(id)?.status ?? 'Not listed'}</div>
          </li>
        )
      })}
    </ul>
  )
}

export function VersionsDrawer({ versions, onClose }: { versions: VersionedCompactionsDto[]; onClose: () => void }) {
  const dbPath = useDbPath()
  const [from, setFrom] = useState(1)
  const [to, setTo] = useState(0)
  const maxIndex = Math.max(0, versions.length - 1)
  const safeFrom = Math.max(1, Math.min(from, maxIndex))
  const safeTo = Math.max(0, Math.min(to, safeFrom - 1))
  return (
    <Drawer title="Compaction versions" id={`v${versions[0].id}`} onClose={onClose} heading={
      <h3 className={heading}>Compaction versions</h3>
    }>
      <p className="text-xs text-ink-4">Compactor epoch {versions[0].compactor_epoch}</p>
      {versions.length > 1 && (
        <div className="mt-4 rounded-lg bg-surface-0 p-3">
          <div className="flex items-center justify-between gap-2">
            {(['from', 'to'] as const).map(side => (
              <div key={side} className="flex min-w-0 flex-1 items-center gap-2">
                {side === 'to' && <span>→</span>}
                <select aria-label={side === 'from' ? 'Starting version' : 'Ending version'} className={`${action} min-w-0 flex-1 cursor-pointer font-mono`}
                  value={side === 'from' ? safeFrom : safeTo}
                  onChange={e => {
                    const index = Number(e.target.value)
                    if (side === 'from') { setFrom(index); setTo(Math.min(index - 1, safeTo)) }
                    else { setTo(index); setFrom(Math.max(index + 1, safeFrom)) }
                  }}>
                  {versions.map((v, i) => <option key={v.id} value={i} disabled={i === (side === 'from' ? 0 : versions.length - 1)}>v{v.id}</option>)}
                </select>
              </div>
            ))}
          </div>
          <StatusChanges from={versions[safeFrom]} to={versions[safeTo]} />
          <Link className="mt-2 inline-block text-xs font-semibold text-accent-high hover:underline"
            to={dbPath(`/compactions/diff?a=${versions[safeFrom].id}&b=${versions[safeTo].id}`)}>Full diff →</Link>
        </div>
      )}
      <h4 className={section}>Recent versions</h4>
      {versions.map(v => (
        <Link key={v.id} to={dbPath('/compactions/' + v.id)}
          className="flex flex-wrap items-center justify-between gap-1 border-b border-ink-7 py-2.5 text-xs hover:bg-surface-0">
          <span className="font-mono font-semibold">v{v.id}</span>
          <span className="text-ink-4">{v.compactions.length} job{v.compactions.length === 1 ? '' : 's'} · {v.compactions.filter(j => j.active).length} active</span>
          {v.last_modified && <time className="text-[11px] text-ink-4 tabular-nums" title={formatTime(v.last_modified)}>{preciseClock.format(Date.parse(v.last_modified))}</time>}
          <span aria-hidden="true">›</span>
        </Link>
      ))}
    </Drawer>
  )
}
