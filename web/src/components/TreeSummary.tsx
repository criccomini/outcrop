import type { LsmSummaryDto } from '../api/types'
import { formatBytes } from '../lib/format'

export function TreeSummary({ summary }: { summary: LsmSummaryDto }) {
  const { levels, total_bytes, l0_bytes } = summary
  const l0 = levels.find((l) => l.is_l0)
  const ssts = levels.reduce((n, l) => n + l.sst_count, 0)
  const runs = levels.filter((l) => !l.is_l0).length
  const share = total_bytes ? l0_bytes / total_bytes * 100 : 0
  return (
    <dl className="lsm-metrics grid grid-cols-2 gap-y-3 py-4 tabular-nums md:grid-cols-4 md:divide-x md:divide-ink-7">
      <div>
        <dt>Tree size</dt>
        <dd>{formatBytes(total_bytes)}</dd>
      </div>
      <div>
        <dt>SST views</dt>
        <dd>
          {ssts.toLocaleString()}
          <small>{(l0?.sst_count ?? 0).toLocaleString()} in L0</small>
        </dd>
      </div>
      <div>
        <dt>Sorted runs</dt>
        <dd>{runs.toLocaleString()}</dd>
      </div>
      <div>
        <dt>L0 size</dt>
        <dd>
          {formatBytes(l0_bytes)}
          <small>{share > 0 && share < 0.1 ? '<0.1' : Number(share.toFixed(1))}%</small>
        </dd>
      </div>
    </dl>
  )
}
