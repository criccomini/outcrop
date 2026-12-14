import { Link } from 'react-router-dom'
import { useDbPath } from '../api/client'
import type { CompactionDto } from '../api/types'
import { keyText } from './KeyDisplay'
import { StatusBadge } from './StatusBadge'
import { formatBytes, formatRelative, formatTime } from '../lib/format'
import { ulidTimeMs } from '../lib/ulid'

export function specText(c: CompactionDto): string {
  const sources = c.sources
    .map((s) => (s.kind === 'sorted_run' ? `SR ${s.id}` : 'L0'))
    .reduce<string[]>((acc, label) => {
      // Collapse repeated L0 sources into "L0 ×n".
      const last = acc[acc.length - 1]
      if (label === 'L0' && last?.startsWith('L0')) {
        const n = last === 'L0' ? 2 : Number(last.slice(4)) + 1
        acc[acc.length - 1] = `L0 ×${n}`
      } else {
        acc.push(label)
      }
      return acc
    }, [])
  const dst = c.is_drain
    ? 'drain'
    : c.destination !== undefined
      ? `SR ${c.destination}`
      : '?'
  return `[${sources.join(', ')}] → ${dst}`
}

export function jobOutputs(c: CompactionDto) {
  return c.output_ssts.length
    ? c.output_ssts
    : c.subcompactions?.flatMap((s) => s.output_ssts) ?? []
}

export function outputsText(c: CompactionDto): string {
  const outputs = jobOutputs(c)
  if (!outputs.length) return '—'
  const bytes = outputs.reduce((total, o) => total + o.est_bytes, 0)
  const label = outputs.length === 1 ? 'SST' : 'SSTs'
  const text = `${outputs.length} ${label} · ${formatBytes(bytes)}`
  if (c.output_ssts.length) return text
  return text + (c.status === 'running' ? ' (in progress)' : ' (partial)')
}

export function jobColumns(jobs: CompactionDto[]) {
  const segment = jobs.some((c) => c.segment)
  const worker = jobs.some((c) => c.worker)
  const labels = ['Started', 'Status', 'Spec']
  if (segment) labels.push('Segment')
  if (worker) labels.push('Worker')
  labels.push('Processed', 'Outputs', 'ID')
  return { segment, worker, labels }
}

type Columns = ReturnType<typeof jobColumns>

export function JobHeaders({ columns }: { columns: Columns }) {
  return columns.labels.map((label) => (
    <th key={label} className="pb-1.5 pr-4 last:pr-0">
      {label}
    </th>
  ))
}

export function JobCells({
  job,
  columns,
  version,
}: {
  job: CompactionDto
  columns: Columns
  version?: number
}) {
  const dbPath = useDbPath()
  const at = ulidTimeMs(job.id)
  const iso = at !== null ? new Date(at).toISOString() : undefined
  const suffix = version === undefined ? '' : `?version=${version}`
  return (
    <>
      <td className="py-1.5 pr-4 text-ink-3" title={iso ? formatTime(iso) : undefined}>
        {iso ? formatRelative(iso) : '—'}
      </td>
      <td className="py-1.5 pr-4">
        <StatusBadge status={job.status} />
      </td>
      <td className="py-1.5 pr-4 font-mono text-xs">{specText(job)}</td>
      {columns.segment && (
        <td className="py-1.5 pr-4 font-mono text-xs text-ink-4">
          {job.segment ? keyText(job.segment) : '—'}
        </td>
      )}
      {columns.worker && (
        <td
          className="max-w-48 truncate py-1.5 pr-4 font-mono text-xs text-ink-4"
          title={job.worker?.worker_id}
        >
          {job.worker?.worker_id ?? '—'}
        </td>
      )}
      <td className="py-1.5 pr-4">{formatBytes(job.bytes_processed)}</td>
      <td className="py-1.5 pr-4">{outputsText(job)}</td>
      <td className="py-1.5 font-mono text-xs">
        <Link
          to={dbPath(`/compactions/job/${job.id}${suffix}`)}
          className="text-accent hover:text-accent-high"
        >
          {job.id}
        </Link>
      </td>
    </>
  )
}

/** A flat table for a specific compactions version or one side of a diff. */
export function CompactionJobsTable({
  jobs,
  version,
}: {
  jobs: CompactionDto[]
  version: number
}) {
  if (jobs.length === 0) {
    return <span className="text-sm text-ink-5">no jobs</span>
  }
  const columns = jobColumns(jobs)
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs font-semibold uppercase tracking-wider text-ink-5">
            <JobHeaders columns={columns} />
          </tr>
        </thead>
        <tbody>
          {jobs.map((job) => (
            <tr key={job.id} className="border-t border-ink-7/50">
              <JobCells job={job} columns={columns} version={version} />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
