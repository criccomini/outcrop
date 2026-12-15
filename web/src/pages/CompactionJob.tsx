import { Link, useSearchParams } from 'react-router-dom'
import { useCompactionJob } from '../api/client'
import { useDbPath } from '../lib/dbroute'
import type { OutputSstDto } from '../api/types'
import { outputsText } from '../components/CompactionJobs'
import { Row } from '../components/Details'
import { Panel } from '../components/Panel'
import { QueryGate } from '../components/QueryGate'
import { StatusBadge } from '../components/StatusBadge'
import { keyText } from '../components/KeyDisplay'
import { parseCompactionVersion } from '../lib/compactions'
import { compactionJobSummary } from '../lib/feed'
import { formatBytes, formatRelative, formatTime } from '../lib/format'
import { ulidTimeMs } from '../lib/ulid'

function OutputSsts({ outputs }: { outputs: OutputSstDto[] }) {
  const dbPath = useDbPath()
  if (!outputs.length) {
    return <span className="text-sm text-ink-5">no outputs recorded</span>
  }
  return (
    <ol className="divide-y divide-ink-7/50">
      {outputs.map((o) => (
        <li key={o.ulid} className="flex items-baseline gap-3 py-1.5 text-sm">
          <Link
            to={dbPath(`/lsm?sst=${o.ulid}`)}
            className="break-all font-mono text-xs text-accent hover:text-accent-high"
          >
            {o.ulid}
          </Link>
          <span className="ml-auto shrink-0 text-xs text-ink-4">
            {formatBytes(o.est_bytes)}
          </span>
        </li>
      ))}
    </ol>
  )
}

export default function CompactionJob({ id }: { id: string }) {
  const [params] = useSearchParams()
  const dbPath = useDbPath()
  const raw = params.get('version')
  const version = parseCompactionVersion(raw)
  if (raw !== null && version === undefined) {
    return (
      <Panel title="Invalid compaction version">
        Use a non-negative integer for the version or{' '}
        <Link
          to={dbPath(`/compactions/job/${id}`)}
          className="text-accent hover:text-accent-high"
        >
          view the latest job
        </Link>
        .
      </Panel>
    )
  }
  return <JobDetails id={id} version={version} />
}

function JobDetails({ id, version }: { id: string; version?: number }) {
  const query = useCompactionJob(id, version)
  const dbPath = useDbPath()
  const startedMs = ulidTimeMs(id)
  const startedIso = startedMs !== null ? new Date(startedMs).toISOString() : undefined
  return (
    <div>
      <div className="flex items-baseline justify-between gap-4">
        <h1 className="text-3xl">Compaction job</h1>
        <Link
          to={dbPath('/compactions')}
          className="text-sm text-accent hover:text-accent-high"
        >
          ← all compactions
        </Link>
      </div>
      <div className="mt-1 font-mono text-xs text-ink-4">{id}</div>
      {version !== undefined && (
        <div className="mt-2 flex items-baseline gap-3 text-sm text-ink-4">
          <Link
            to={dbPath(`/compactions/${version}`)}
            className="text-accent hover:text-accent-high"
          >
            As of v{version}
          </Link>
          <span>Polling paused</span>
          <Link
            to={dbPath(`/compactions/job/${id}`)}
            className="text-accent hover:text-accent-high"
          >
            View latest
          </Link>
        </div>
      )}
      <div className="mt-6 space-y-5">
        <QueryGate query={query}>
          {(c) => (
            <>
              <Panel title="Job">
                <div className="divide-y divide-ink-7/50 [&>div]:py-1.5">
                  <Row label="Status">
                    <StatusBadge status={c.status} />
                  </Row>
                  {startedIso && (
                    <Row label="Started">
                      {formatTime(startedIso)} ({formatRelative(startedIso)})
                    </Row>
                  )}
                  {c.worker && (
                    <>
                      <Row label="Worker">
                        <span className="font-mono text-xs">{c.worker.worker_id}</span>
                      </Row>
                      <Row label="Last heartbeat">
                        {c.worker.last_heartbeat
                          ? `${formatTime(c.worker.last_heartbeat)} (${formatRelative(c.worker.last_heartbeat)})`
                          : '—'}
                      </Row>
                    </>
                  )}
                  <Row label="Spec">
                    <span className="font-mono text-xs">{compactionJobSummary(c)}</span>
                  </Row>
                  {c.segment && (
                    <Row label="Segment">
                      <span className="font-mono text-xs">{keyText(c.segment)}</span>
                    </Row>
                  )}
                  <Row label="Drain">{c.is_drain ? 'yes' : 'no'}</Row>
                  <Row label="Active">{c.active ? 'yes' : 'no'}</Row>
                  <Row label="Bytes processed">{formatBytes(c.bytes_processed)}</Row>
                  <Row label="Outputs">{outputsText(c)}</Row>
                </div>
              </Panel>
              {c.subcompactions?.length > 0 && (
                <Panel title={`Subcompactions (${c.subcompactions.length})`}>
                  <ol className="divide-y divide-ink-7">
                    {c.subcompactions.map((sub) => (
                      <li key={sub.index} className="flex items-baseline gap-4 py-2">
                        <span className="text-sm font-semibold text-ink-3">
                          #{sub.index}
                        </span>
                        <div className="min-w-0 flex-1">
                          <OutputSsts outputs={sub.output_ssts} />
                        </div>
                      </li>
                    ))}
                  </ol>
                </Panel>
              )}
              {c.output_ssts.length > 0 && (
                <Panel title={`Output SSTs (${c.output_ssts.length})`}>
                  <OutputSsts outputs={c.output_ssts} />
                </Panel>
              )}
            </>
          )}
        </QueryGate>
      </div>
    </div>
  )
}
