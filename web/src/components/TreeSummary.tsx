import type { LsmSummaryDto } from '../api/types'
import { formatBytes } from '../lib/format'
import { keyText } from '../lib/range'
import { HelpTip } from './HelpTip'

/** Each column shows peak L0 overlap across a group of adjacent key buckets. */
function OverlapProfile({ coverage, peak }: { coverage: number[]; peak: number }) {
  const bars = []
  const step = Math.max(1, Math.ceil(coverage.length / 24))
  for (let i = 0; i < coverage.length; i += step) {
    const depth = Math.max(...coverage.slice(i, i + step))
    bars.push(
      <span
        key={i}
        className={`flex-1 rounded-t-[1px] ${depth ? 'bg-accent' : 'bg-ink-7'}`}
        style={{ height: depth ? `${(depth / peak) * 100}%` : '2px' }}
      />,
    )
  }
  return <span className="flex h-5 w-20 items-end gap-px" aria-hidden="true">{bars}</span>
}

export function TreeSummary({ summary }: { summary: LsmSummaryDto }) {
  const { levels, bucket_keys: keys, total_bytes, l0_bytes } = summary
  const l0 = levels.find((l) => l.is_l0)
  const ssts = levels.reduce((n, l) => n + l.sst_count, 0)
  const runs = levels.filter((l) => !l.is_l0).length
  const peak = Math.max(0, ...(l0?.coverage ?? []))
  const share = total_bytes ? l0_bytes / total_bytes * 100 : 0
  return (
    <div className="border-t border-ink-7/80 px-4 py-4">
      <dl className="lsm-metrics grid grid-cols-2 gap-y-3 tabular-nums md:grid-cols-[1fr_1.1fr_1fr_1.2fr_1.3fr] md:divide-x md:divide-ink-7">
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
        <div className="relative col-span-2 flex items-center justify-between md:col-span-1 md:block">
          <dt className="flex items-center gap-1.5">
            Peak L0 overlap
            <HelpTip>
              The largest number of L0 SST ranges covering a single key.
              The bars show how that depth varies from the lowest to highest key.
            </HelpTip>
          </dt>
          <dd>
            {peak}×
            {l0 && <OverlapProfile coverage={l0.coverage} peak={peak} />}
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
