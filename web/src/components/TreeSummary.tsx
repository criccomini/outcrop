import type { LsmSummaryDto } from '../api/types'
import { formatBytes } from '../lib/format'
import { keyText } from '../lib/range'

export function TreeSummary({ summary }: { summary: LsmSummaryDto }) {
  const { levels, bucket_keys: keys, total_bytes, l0_bytes } = summary
  const l0 = levels.find((l) => l.is_l0)
  const ssts = levels.reduce((n, l) => n + l.sst_count, 0)
  const runs = levels.filter((l) => !l.is_l0).length
  const share = total_bytes ? l0_bytes / total_bytes * 100 : 0
  return (
    <div className="border-t border-ink-7/80 px-4 py-4">
      <dl className="lsm-metrics grid grid-cols-2 gap-y-3 tabular-nums md:grid-cols-4 md:divide-x md:divide-ink-7">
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
      {keys.length > 0 && (
        <div className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1 text-xs text-ink-4 min-[28rem]:flex min-[28rem]:flex-wrap">
          <span className="hidden min-[28rem]:inline">Key span</span>
          <span className="min-[28rem]:hidden">First key</span>
          <code className="break-all text-ink-3">{keyText(keys[0])}</code>
          <span aria-hidden="true" className="hidden min-[28rem]:inline">→</span>
          <span className="min-[28rem]:hidden">Last key</span>
          <code className="break-all text-ink-3">{keyText(keys.at(-1))}</code>
        </div>
      )}
    </div>
  )
}
