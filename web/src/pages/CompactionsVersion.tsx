import { Link } from 'react-router-dom'
import { useCompactionsVersion } from '../api/client'
import { useDbPath } from '../lib/dbroute'
import { CompactionJobsTable } from '../components/CompactionJobs'
import { Panel } from '../components/Panel'
import { QueryGate } from '../components/QueryGate'
import { parseCompactionVersion } from '../lib/compactions'

export default function CompactionsVersion({ id }: { id: string }) {
  const version = parseCompactionVersion(id)
  if (version === undefined) {
    return <Panel title="Invalid compaction version">Use a non-negative safe integer.</Panel>
  }
  return <VersionDetails id={version} />
}

function VersionDetails({ id }: { id: number }) {
  const query = useCompactionsVersion(id)
  const dbPath = useDbPath()
  return (
    <div>
      <div className="flex items-baseline justify-between gap-4">
        <h1 className="text-3xl">Compactions v{id}</h1>
        <Link
          to={dbPath('/compactions')}
          className="text-sm text-accent hover:text-accent-high"
        >
          ← all compactions
        </Link>
      </div>
      <div className="mt-6">
        <QueryGate query={query}>
          {(vc) =>
            vc === null ? (
              <Panel>
                <span className="text-sm text-ink-5">
                  Version v{id} not found (possibly GC'd).
                </span>
              </Panel>
            ) : (
              <Panel
                title={`Jobs (${vc.compactions.length})`}
                action={
                  <span className="text-xs text-ink-4">
                    epoch {vc.compactor_epoch} ·{' '}
                    {vc.compactions.filter((c) => c.active).length} active
                  </span>
                }
              >
                <CompactionJobsTable jobs={vc.compactions} version={vc.id} />
              </Panel>
            )
          }
        </QueryGate>
      </div>
    </div>
  )
}
