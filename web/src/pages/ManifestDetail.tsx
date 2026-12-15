import { Link } from 'react-router-dom'
import { useManifest, useManifestSize } from '../api/client'
import { useDbPath } from '../lib/dbroute'
import { JsonTree } from '../components/JsonTree'
import { Panel, Stat } from '../components/Panel'
import { QueryGate } from '../components/QueryGate'
import { formatBytes } from '../lib/format'
import { manifestTotals } from '../lib/manifest'

export default function ManifestDetail({ id }: { id: string }) {
  const query = useManifest(id)
  const size = useManifestSize(query.data?.id).data
  const dbPath = useDbPath()

  return (
    <div>
      <div className="flex items-baseline justify-between gap-4">
        <h1 className="text-3xl">Manifest #{id}</h1>
        <Link to={dbPath('/manifests')} className="text-sm text-accent hover:text-accent-high">
          ← all manifests
        </Link>
      </div>
      <QueryGate query={query}>
        {(m) => {
          const { l0Count, runCount, count, bytes } = manifestTotals(m)
          return (
            <div className="mt-6 space-y-6">
              <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
                <Stat
                  label="LSM size"
                  value={formatBytes(bytes)}
                  sub={size != null && `Manifest size ${formatBytes(size)}`}
                />
                <Stat
                  label="SSTs"
                  value={count.toLocaleString()}
                  sub={`${l0Count} in L0 · ${runCount} runs`}
                />
                <Stat
                  label="Checkpoints"
                  value={m.checkpoints.length}
                  sub={`${m.external_dbs.length} clone refs`}
                />
                <Stat
                  label="Epochs"
                  value={`w${m.writer_epoch} / c${m.compactor_epoch}`}
                  sub={m.initialized ? 'initialized' : 'NOT initialized'}
                />
              </div>
              <Panel title="Contents">
                <div className="overflow-x-auto">
                  <JsonTree value={m} />
                </div>
              </Panel>
            </div>
          )
        }}
      </QueryGate>
    </div>
  )
}
