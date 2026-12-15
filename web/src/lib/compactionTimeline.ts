import type { CompactionDto, VersionedCompactionsDto } from '../api/types'
import { keyText } from './range.ts'
import { ulidTimeMs } from './ulid.ts'

export const preciseClock = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23',
})

export interface JobStep {
  version: number
  status: string
  at?: number
  end?: number
  gap: boolean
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
      if (!last || last.status !== job.status || (gap && row.job.active)) {
        row.steps.push({ version: v.id, status: job.status, at, end: at, gap })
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
export interface Interval {
  version: number
  phase: Phase
  start: number
  end: number
  live: boolean
}

export interface JobBar {
  row: JobHistory
  start: number
  end: number
  intervals: Interval[]
  track: number
}

export interface Lane {
  id: string
  label: string
  bars: JobBar[]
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
// scheduler. Never bridge a gap in retained versions or fill it with ULID time.
function jobBars(row: JobHistory, now: number) {
  const bars: JobBar[] = []
  let bar: JobBar | undefined
  for (const step of row.steps) {
    const phase = phaseOf(step.status)
    if (step.at === undefined || step.end === undefined || !phase) continue
    const live = row.live && step === row.steps.at(-1)
    const end = live ? Math.max(now, step.end) : step.end
    if (!bar || step.gap) {
      bar = { row, start: step.at, end, track: 0, intervals: [] }
      bars.push(bar)
    }
    bar.end = end
    bar.intervals.push({ version: step.version, phase, start: step.at, end, live })
  }
  return bars
}

export function compactionTimeline(rows: JobHistory[], seconds: number, now: number) {
  const bars = rows.flatMap(row => jobBars(row, now)).sort((a, b) => a.start - b.start)
  // Keep the window moving between polls, even when every job has finished.
  // A fresh snapshot may be slightly newer than the last client clock tick.
  const end = bars.reduce((max, bar) => Math.max(max, bar.end), now)
  const start = end - seconds * 1000
  const lanes = new Map<string, Lane>()
  const runs: WorkerRun[] = []
  for (const bar of bars) {
    if (bar.end < start) continue
    const { row } = bar
    let lane = lanes.get(row.segmentId)
    if (!lane) {
      lane = { id: row.segmentId, label: row.segment, bars: [], tracks: 0 }
      lanes.set(row.segmentId, lane)
    }
    lane.bars.push(bar)
    // Both waiting phases count toward the queue time for this attempt.
    let queued: number | undefined
    for (const part of bar.intervals) {
      if (part.phase === 'submitted' || part.phase === 'scheduled') {
        queued = (queued ?? 0) + (part.end - part.start)
        continue
      }
      if (part.phase === 'running' && part.end >= start) runs.push({ ...part, row, queued })
      queued = undefined
    }
  }
  for (const lane of lanes.values()) {
    const ends: number[] = []
    for (const bar of lane.bars) {
      const free = ends.findIndex(t => t < bar.start)
      bar.track = free < 0 ? ends.length : free
      ends[bar.track] = bar.end
    }
    lane.tracks = ends.length
  }
  runs.sort((a, b) => a.start - b.start || a.row.segmentId.localeCompare(b.row.segmentId))
  const times = [...new Set(runs.map(r => r.start))]
  return { start, end, hasHistory: bars.length > 0, lanes: [...lanes.values()].sort((a, b) => a.id.localeCompare(b.id)), runs, times }
}

// Show workers already running when another one starts. Align their actual
// start offsets so a partial overlap doesn't look like a simultaneous start.
export function workerGroup(runs: WorkerRun[], at: number) {
  const group = runs.filter(r => r.start === at || (r.start < at && r.end > at))
  const start = group[0]?.start ?? at
  const duration = group.reduce((n, r) => Math.max(n, r.end - start), 0)
  const unit = 10 ** Math.floor(Math.log10(Math.max(10, duration / 4)))
  const scale = [1, 2, 5, 10].find(m => m * unit * 4 >= duration) ?? 10
  return { group, start, width: scale * unit * 5 }
}

export function elapsed(ms: number) {
  if (ms < 1000) return `${ms} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s`
  return `${Math.floor(ms / 60_000)}m ${Math.floor(ms / 1000) % 60}s`
}
