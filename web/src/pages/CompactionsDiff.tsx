import { Link, useSearchParams } from 'react-router-dom'
import { useCompactionsVersion } from '../api/client'
import { useDbPath } from '../lib/dbroute'
import type { CompactionDto } from '../api/types'
import {
  CompactionJobsTable,
  jobOutputs,
  outputsText,
} from '../components/CompactionJobs'
import { Panel } from '../components/Panel'
import { StatusBadge } from '../components/StatusBadge'
import { parseCompactionVersion } from '../lib/compactions'
import { compactionJobSummary } from '../lib/feed'
import { formatBytes } from '../lib/format'

interface JobChange {
  job: CompactionDto
  changes: string[]
}

// A worker can release or reclaim a job without changing any output files.
// Compare the files and their finalization state independently of the label.
function outputsChanged(a: CompactionDto, b: CompactionDto): boolean {
  if (a.output_ssts.length !== b.output_ssts.length) return true
  const before = jobOutputs(a)
  const after = jobOutputs(b)
  return (
    before.length !== after.length ||
    before.some(
      (o, i) =>
        o.ulid !== after[i].ulid || o.est_bytes !== after[i].est_bytes,
    )
  )
}

/** Job-level diff of two immutable .compactions versions, keyed by ULID. */
function diffVersions(
  a: CompactionDto[],
  b: CompactionDto[],
): { added: CompactionDto[]; removed: CompactionDto[]; changed: JobChange[] } {
  const byId = new Map(a.map((c) => [c.id, c]))
  const added: CompactionDto[] = []
  const changed: JobChange[] = []
  for (const job of b) {
    const old = byId.get(job.id)
    if (old === undefined) {
      added.push(job)
      continue
    }
    const changes: string[] = []
    if (old.status !== job.status) changes.push(`status ${old.status} → ${job.status}`)
    if (old.worker?.worker_id !== job.worker?.worker_id)
      changes.push(
        `worker ${old.worker?.worker_id ?? 'none'} → ${job.worker?.worker_id ?? 'none'}`,
      )
    if (old.bytes_processed !== job.bytes_processed)
      changes.push(
        `processed ${formatBytes(old.bytes_processed)} → ${formatBytes(job.bytes_processed)}`,
      )
    const oldCount = old.subcompactions?.length ?? 0
    const count = job.subcompactions?.length ?? 0
    if (oldCount !== count) changes.push(`subcompactions ${oldCount} → ${count}`)
    if (outputsChanged(old, job)) {
      const before = outputsText(old)
      const after = outputsText(job)
      // Different files can have the same count and rounded total.
      changes.push(before === after ? 'output SSTs changed' : `outputs ${before} → ${after}`)
    }
    // Preserve millisecond precision when a heartbeat is the only update.
    if (!changes.length && old.worker?.last_heartbeat !== job.worker?.last_heartbeat) {
      changes.push(
        `heartbeat ${old.worker?.last_heartbeat ?? 'none'} → ${job.worker?.last_heartbeat ?? 'none'}`,
      )
    }
    if (changes.length > 0) changed.push({ job, changes })
  }
  const inB = new Set(b.map((c) => c.id))
  const removed = a.filter((c) => !inB.has(c.id))
  return { added, removed, changed }
}

export default function CompactionsDiff() {
  const [params] = useSearchParams()
  const dbPath = useDbPath()
  const a = parseCompactionVersion(params.get('a'))
  const b = parseCompactionVersion(params.get('b'))
  if (a === undefined || b === undefined) {
    return (
      <Panel title="Invalid compaction versions">
        Use non-negative integers for both a and b, or{' '}
        <Link to={dbPath('/compactions')} className="text-accent hover:text-accent-high">
          select two versions
        </Link>
        .
      </Panel>
    )
  }
  return <VersionDiff a={a} b={b} />
}

function VersionDiff({ a, b }: { a: number; b: number }) {
  const queryA = useCompactionsVersion(a)
  const queryB = useCompactionsVersion(b)
  const dbPath = useDbPath()

  const loading = queryA.isPending || queryB.isPending

  return (
    <div>
      <div className="flex items-baseline justify-between gap-4">
        <h1 className="text-3xl">
          Diff{' '}
          <Link
            to={dbPath(`/compactions/${a}`)}
            className="text-accent hover:text-accent-high"
          >
            v{a}
          </Link>{' '}
          →{' '}
          <Link
            to={dbPath(`/compactions/${b}`)}
            className="text-accent hover:text-accent-high"
          >
            v{b}
          </Link>
        </h1>
        <Link
          to={dbPath('/compactions')}
          className="text-sm text-accent hover:text-accent-high"
        >
          ← all compactions
        </Link>
      </div>
      <div className="mt-6 space-y-5">
        {loading ? (
          <div className="py-12 text-center text-ink-4">Loading…</div>
        ) : queryA.isError || queryB.isError ? (
          <div className="rounded-lg border border-accent/40 bg-accent-low px-4 py-3 text-accent-high">
            {(queryA.error ?? queryB.error)?.message}
          </div>
        ) : queryA.data === null || queryB.data === null ? (
          <Panel>
            <span className="text-sm text-ink-5">
              {queryA.data === null ? `v${a}` : `v${b}`} not found
              (possibly GC'd).
            </span>
          </Panel>
        ) : (
          (() => {
            const { added, removed, changed } = diffVersions(
              queryA.data.compactions,
              queryB.data.compactions,
            )
            const epochChanged =
              queryA.data.compactor_epoch !== queryB.data.compactor_epoch
            return (
              <>
                <div className="rounded-lg border border-accent/30 bg-accent-low px-4 py-2 text-sm text-accent-high">
                  {added.length} job{added.length === 1 ? '' : 's'} added ·{' '}
                  {changed.length} changed · {removed.length} dropped
                  {epochChanged &&
                    ` · compactor epoch ${queryA.data.compactor_epoch} → ${queryB.data.compactor_epoch}`}
                </div>
                <Panel title={`Jobs added (${added.length})`}>
                  {added.length === 0 ? (
                    <span className="text-sm text-ink-5">none</span>
                  ) : (
                    <CompactionJobsTable jobs={added} version={b} />
                  )}
                </Panel>
                <Panel title={`Jobs changed (${changed.length})`}>
                  {changed.length === 0 ? (
                    <span className="text-sm text-ink-5">none</span>
                  ) : (
                    <ol className="divide-y divide-ink-7/50">
                      {changed.map(({ job, changes }) => (
                        <li
                          key={job.id}
                          className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-2"
                        >
                          <StatusBadge status={job.status} />
                          <span className="font-mono text-xs">{compactionJobSummary(job)}</span>
                          <span className="min-w-0 text-sm text-ink-3">
                            {changes.join('; ')}
                          </span>
                          <Link
                            to={dbPath(`/compactions/job/${job.id}?version=${b}`)}
                            className="ml-auto shrink-0 font-mono text-xs text-accent hover:text-accent-high"
                          >
                            {job.id}
                          </Link>
                        </li>
                      ))}
                    </ol>
                  )}
                </Panel>
                <Panel title={`Jobs dropped from the log (${removed.length})`}>
                  {removed.length === 0 ? (
                    <span className="text-sm text-ink-5">none</span>
                  ) : (
                    <CompactionJobsTable jobs={removed} version={a} />
                  )}
                </Panel>
              </>
            )
          })()
        )}
      </div>
    </div>
  )
}
