import type { CompactionDto, VersionedCompactionsDto } from '../api/types'
import { workerOutput } from './compactions.ts'
import { keyText } from './range.ts'
import { ulidTimeMs } from './ulid.ts'

export const preciseClock = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23',
})

export interface JobStep {
  version: number
  status: string
  workerId?: string
  at?: number
  end?: number
  gap: boolean
  progress: OutputSample[]
}

export interface JobHistory {
  job: CompactionDto
  version: number
  live: boolean
  created?: number
  segment: string
  segmentId: string
  steps: JobStep[]
}

export type OutputSample = ReturnType<typeof workerOutput> & { version: number; at?: number }

export function runProgress(row: JobHistory, version?: number) {
  const runs = row.steps.filter(s => s.status === 'running')
  return (runs.find(s => s.version === version) ?? runs.at(-1))?.progress ?? []
}

// The Gantt uses the visible time slice of a run. Elsewhere, lay out the
// observations by version so even simultaneous heartbeats remain legible.
export function outputPath(samples: OutputSample[], window?: { start: number; end: number }) {
  const peak = samples.reduce((max, s) => Math.max(max, s.bytes), 0)
  if (!peak) return
  const start = window?.start ?? samples[0].version
  const end = window?.end ?? samples[samples.length - 1].version
  if (end <= start) return
  let path = ''
  let previous: number | undefined
  for (const s of samples) {
    const at = window ? s.at : s.version
    if (at === undefined || at > end || s.bytes === previous) continue
    const y = 100 - 100 * s.bytes / peak
    // Carry the last value at the left edge into the clipped interval.
    const x = 100 * Math.max(0, at - start) / (end - start)
    if (!path || x === 0) path = `M${x} ${y}`
    else path += `H${x}V${y}`
    previous = s.bytes
  }
  return path ? path + 'H100' : undefined
}

export function inputs(job: CompactionDto) {
  const l0 = job.sources.filter(s => s.kind === 'l0').length
  const runs = job.sources.length - l0
  return [
    l0 && `${l0} L0 SST${l0 === 1 ? '' : 's'}`,
    runs && `${runs} run${runs === 1 ? '' : 's'}`,
  ].filter(Boolean).join(' + ') || 'No sources'
}

export function destination(job: CompactionDto) {
  return job.is_drain ? 'Drain' : `SR ${job.destination ?? '?'}`
}

export function workerLabel(id: string) {
  return id.length > 10 ? '…' + id.slice(-8) : id
}

export function latestObservedMs(versions: VersionedCompactionsDto[]): number | undefined {
  let max: number | undefined
  for (const v of versions) {
    const ms = Date.parse(v.last_modified ?? '')
    if (Number.isFinite(ms) && (max === undefined || ms > max)) max = ms
  }
  return max
}

// The API lists snapshots newest first. Only the latest snapshot can tell us
// a job is still active. Older jobs can disappear before we observe a commit.
export function jobHistory(versions: VersionedCompactionsDto[]): JobHistory[] {
  const jobs = new Map<string, JobHistory>()
  for (let i = versions.length - 1; i >= 0; i--) {
    const v = versions[i]
    const ms = Date.parse(v.last_modified ?? '')
    const at = Number.isFinite(ms) ? ms : undefined
    for (const job of v.compactions) {
      let row = jobs.get(job.id)
      if (!row) {
        row = {
          job, version: v.id, steps: [], live: false,
          // Use the same clock as the bars. The ID is a fallback for jobs
          // whose submission has already fallen out of retained history.
          created: job.status === 'submitted' && at !== undefined ? at : ulidTimeMs(job.id) ?? undefined,
          segment: job.segment ? keyText(job.segment) : 'Root',
          segmentId: job.segment?.hex ?? 'root',
        }
        jobs.set(job.id, row)
      }
      const last = row.steps.at(-1)
      const gap = !!last && (v.id !== row.version + 1 ||
        (at === undefined ? last.end !== undefined : last.end === undefined || at < last.end))
      // A completed job can be carried through many more versions. Preserve
      // the first completion time even as the link to its last version changes.
      if (last && !gap && row.job.active) last.end = at
      const workerId = job.worker?.worker_id
      if (!last || last.status !== job.status || (row.job.active && (gap || last.workerId !== workerId))) {
        row.steps.push({ version: v.id, status: job.status, workerId, at, end: at, gap, progress: [] })
      }
      // Keep the observations within the running phase, even after SlateDB
      // replaces the subcompactions with the job's final output.
      if (job.status === 'running' && !job.is_drain) {
        row.steps.at(-1)!.progress.push({ version: v.id, at, ...workerOutput(job) })
      }
      row.job = job
      row.version = v.id
      row.live = i === 0 && job.active
    }
  }
  return [...jobs.values()].sort((a, b) => Number(b.live) - Number(a.live)
    || (b.created ?? b.steps[0].at ?? 0) - (a.created ?? a.steps[0].at ?? 0)
    || b.version - a.version || a.job.id.localeCompare(b.job.id))
}

export type Phase = 'submitted' | 'scheduled' | 'running' | 'commit' | 'failed'
export type GroupBy = 'segment' | 'worker'
export interface Interval {
  version: number
  workerId?: string
  phase: Phase
  start: number
  end: number
  live: boolean
  progress: OutputSample[]
}

export interface JobBar {
  row: JobHistory
  workerId?: string
  start: number
  end: number
  intervals: Interval[]
}

export interface Lane {
  id: string
  label: string
  bars: (JobBar & { track: number; hitStart: number; hitEnd: number })[]
  tracks: number
}

export interface WorkerRun extends Interval {
  row: JobHistory
  queued?: number
}

function phaseOf(status: string): Phase | undefined {
  switch (status) {
    case 'submitted':
    case 'scheduled':
    case 'running':
    case 'failed': return status
    case 'compacted': return 'commit'
  }
}

// Preserve each attempt, including a worker releasing a claim back to the
// scheduler. Never bridge a gap in retained versions or extrapolate past the
// last observed snapshot.
function jobBars(row: JobHistory, groupBy: GroupBy = 'segment') {
  const bars: JobBar[] = []
  let bar: JobBar | undefined
  for (const step of row.steps) {
    const phase = phaseOf(step.status)
    if (step.at === undefined || step.end === undefined || !phase) continue
    const live = row.live && step === row.steps.at(-1)
    const end = step.end
    // A claim identifies the worker for the preceding wait. Returning to a
    // waiting phase after execution/commit, or handing off to another worker,
    // starts a new attempt even if the job ID is unchanged.
    const waiting = phase === 'submitted' || phase === 'scheduled'
    const prev = bar?.intervals.at(-1)?.phase
    const newClaim = (waiting && !!prev && prev !== 'submitted' && prev !== 'scheduled')
      || (bar?.workerId && step.workerId && step.workerId !== bar.workerId)
    if (!bar || step.gap || (groupBy === 'worker' && newClaim)) {
      bar = { row, start: step.at, end, intervals: [] }
      bars.push(bar)
    }
    bar.workerId ??= step.workerId
    bar.end = end
    bar.intervals.push({ version: step.version, workerId: step.workerId, phase, start: step.at, end, live, progress: step.progress })
  }
  return bars
}

export interface BarStep {
  step: JobStep
  interval?: Interval
  hasNext: boolean
}

// Match steps to a bar by version ownership rather than timestamp range so
// split attempts, same-millisecond handoffs and clock regressions never leak
// steps across bars.
export function barSteps(bar: JobBar): BarStep[] {
  const byVersion = new Map(bar.intervals.map(i => [i.version, i]))
  const { steps } = bar.row
  const firstIndex = steps.findIndex(s => s.version === bar.intervals[0].version)
  const lastIndex = steps.findIndex(s => s.version === bar.intervals.at(-1)!.version)
  if (firstIndex < 0 || lastIndex < 0) return []
  const owned = steps.slice(firstIndex, lastIndex + 1).filter(s => byVersion.has(s.version))
  const after = steps[lastIndex + 1]
  const endedAtNext = !!after && !after.gap && after.at !== undefined
  const terminal = endedAtNext && !phaseOf(after.status) ? after : undefined
  const all = terminal ? [...owned, terminal] : owned
  return all.map((step, index) => ({
    step,
    interval: byVersion.get(step.version),
    hasNext: index < all.length - 1 ? !all[index + 1].gap : !terminal && endedAtNext,
  }))
}

export function compactionTimeline(rows: JobHistory[], seconds: number, now: number, groupBy: GroupBy = 'segment', labelMs = 0) {
  const bars = rows.flatMap(row => jobBars(row, groupBy)).sort((a, b) => a.start - b.start)
  // Keep the window moving between polls, even when every job has finished.
  // A fresh snapshot may be slightly newer than the last client clock tick.
  const end = bars.reduce((max, bar) => Math.max(max, bar.end), now)
  const start = end - seconds * 1000
  const grouped = new Map<string, JobBar[]>()
  for (const bar of bars) {
    if (bar.end < start) continue
    const id = groupBy === 'worker' ? bar.workerId ?? '' : bar.row.segmentId
    const lane = grouped.get(id)
    if (lane) lane.push(bar)
    else grouped.set(id, [bar])
  }
  const lanes = [...grouped].map(([id, jobs]): Lane => {
    const label = groupBy === 'worker' ? id || 'Unassigned' : jobs[0].row.segment
    const ends: number[] = []
    const placed = jobs.map(bar => {
      // Center the label and touch target on short bars without changing
      // the measured interval. Keep the whole target inside the viewport.
      const left = Math.max(start, bar.start)
      const span = Math.max(bar.end - left, labelMs)
      const hitStart = Math.max(start, Math.min(end - span, (left + bar.end - span) / 2))
      const hitEnd = hitStart + span
      const free = ends.findIndex(t => t < hitStart)
      const track = free < 0 ? ends.length : free
      ends[track] = hitEnd
      return { ...bar, track, hitStart, hitEnd }
    })
    return { id, label, bars: placed, tracks: ends.length }
  })
  return { start, end, hasHistory: bars.length > 0, lanes: lanes.sort((a, b) => a.id.localeCompare(b.id)) }
}

// The drawer can open from any job in the retained history, including jobs
// outside the visible time window or hidden by the segment filter.
export function workerRuns(rows: JobHistory[]) {
  const runs: WorkerRun[] = []
  for (const bar of rows.flatMap(row => jobBars(row))) {
    // Both waiting phases count toward the queue time for this attempt.
    let queued: number | undefined
    for (const part of bar.intervals) {
      if (part.phase === 'submitted' || part.phase === 'scheduled') {
        queued = (queued ?? 0) + (part.end - part.start)
        continue
      }
      if (part.phase === 'running') runs.push({ ...part, row: bar.row, queued })
      queued = undefined
    }
  }
  return runs.sort((a, b) => a.start - b.start || a.row.segmentId.localeCompare(b.row.segmentId))
}

// Include peers that started partway through the selected run, but exclude
// consecutive runs that only touch at an endpoint.
export function workerGroup(runs: WorkerRun[], jobId: string, version?: number) {
  const attempts = runs.filter(r => r.row.job.id === jobId)
  const selected = attempts.find(r => r.version === version) ?? attempts.at(-1)
  if (!selected) return
  const group = runs.filter(r => r.start === selected.start || (r.start < selected.end && r.end > selected.start))
  const start = group[0].start
  const duration = group.reduce((n, r) => Math.max(n, r.end - start), 0)
  const unit = 10 ** Math.floor(Math.log10(Math.max(1, duration / 2)))
  const scale = [1, 2, 2.5, 5, 10].find(m => m * unit * 2 >= duration && Number.isInteger(m * unit)) ?? 10
  return { selected, group, start, width: scale * unit * 2 }
}

export function elapsed(ms: number) {
  if (ms < 1000) return `${ms} ms`
  if (ms < 59_995) return `${(ms / 1000).toFixed(2)} s`
  const s = Math.round(ms / 1000)
  return `${Math.floor(s / 60)}m ${s % 60}s`
}
