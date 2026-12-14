import { Link } from 'react-router-dom'
import { useCompactions } from '../api/client'
import { useDbPath } from '../lib/dbroute'
import { JobCells, JobHeaders, jobColumns } from '../components/CompactionJobs'
import { HelpTip } from '../components/HelpTip'
import { Panel } from '../components/Panel'
import { useVersionPicker } from '../components/VersionPicker'
import { QueryGate } from '../components/QueryGate'

export default function Compactions() {
  const historyQuery = useCompactions()
  const dbPath = useDbPath()
  const { checkbox, diffButton } = useVersionPicker('compactions')

  return (
    <div>
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-3xl">Compactions</h1>
        <div className="flex items-center gap-3">
          {historyQuery.data?.[0] && (
            <span className="font-mono text-sm text-ink-4">
              epoch {historyQuery.data[0].compactor_epoch}
            </span>
          )}
          {diffButton}
        </div>
      </div>
      <div className="mt-6">
        <QueryGate query={historyQuery}>
          {(history) => {
            const columns = jobColumns(history.flatMap((vc) => vc.compactions))
            return (
              <Panel
                action={
                  <HelpTip>
                    Newest first; each group is one .compactions file version
                    with its recent compactor jobs beneath. Pick two versions
                    to diff them, or open one for its full contents.
                  </HelpTip>
                }
              >
                {history.length === 0 ? (
                  <span className="text-sm text-ink-5">
                    No compactions file — the compactor has never run against
                    this DB.
                  </span>
                ) : (
                  <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-xs font-semibold uppercase tracking-wider text-ink-5">
                        <th className="pb-2 pr-2"></th>
                        <JobHeaders columns={columns} />
                      </tr>
                    </thead>
                    {history.map((vc) => (
                      <tbody key={vc.id} className="border-t border-ink-7/50">
                        <tr>
                          <td className="py-2 pr-2">
                            {checkbox(vc.id)}
                          </td>
                          <td colSpan={columns.labels.length} className="py-2">
                            <Link
                              to={dbPath(`/compactions/${vc.id}`)}
                              className="font-mono text-accent hover:text-accent-high"
                            >
                              v{vc.id}
                            </Link>
                            <span className="ml-3 text-xs text-ink-4">
                              epoch {vc.compactor_epoch} ·{' '}
                              {vc.compactions.length} job
                              {vc.compactions.length === 1 ? '' : 's'} ·{' '}
                              {vc.compactions.filter((c) => c.active).length}{' '}
                              active
                            </span>
                          </td>
                        </tr>
                        {vc.compactions.map((job) => (
                          <tr key={job.id} className="border-t border-ink-7/30">
                            <td className="pr-2"></td>
                            <JobCells
                              job={job}
                              columns={columns}
                              version={vc === history[0] && job.active ? undefined : vc.id}
                            />
                          </tr>
                        ))}
                      </tbody>
                    ))}
                  </table>
                  </div>
                )}
              </Panel>
            )
          }}
        </QueryGate>
      </div>
    </div>
  )
}
