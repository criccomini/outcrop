import { useLevelSlice } from '../api/client'
import type { KeyDto, LevelSummaryDto } from '../api/types'
import { formatBytes } from '../lib/format'
import { formatEffectiveRange, keyText, sstTitle } from '../lib/range'

/**
 * Drill-down panel for one histogram bucket of a level too large for
 * inline per-SST detail: fetches the SSTs overlapping the bucket's key
 * range on demand and lists them as clickable chips.
 */
export function BucketSlice({
  level,
  manifestId,
  segment,
  start,
  end,
  selected,
  onSelect,
  onClose,
}: {
  level: LevelSummaryDto
  manifestId: number
  segment?: number
  start?: KeyDto
  end?: KeyDto
  selected: string | null
  onSelect: (ulid: string) => void
  onClose: () => void
}) {
  const slice = useLevelSlice({
    manifestId,
    segment,
    run: level.run_id,
    start: start?.hex,
    end: end?.hex,
  })
  return (
    <div className="relative z-3 rounded-md border border-ink-7 bg-surface-2 px-3 py-2 text-xs sm:ml-(--lsm-rail)">
      <div className="mb-1.5 flex items-baseline gap-2">
        <span className="font-semibold text-ink-2">{level.label}</span>
        <span className="break-all text-ink-4">
          SSTs covering ≈ {start ? keyText(start) : '…'} …{' '}
          {end ? keyText(end) : '…'}
          {slice.data && ` (${slice.data.total.toLocaleString()})`}
        </span>
        <button
          onClick={onClose}
          className="ml-auto rounded px-1.5 text-ink-4 hover:bg-surface-3 hover:text-ink-1"
          aria-label="Close SST list"
        >
          ✕
        </button>
      </div>
      {slice.isPending && <div className="text-ink-4">Loading…</div>}
      {slice.error && (
        <div className="text-ink-4">{slice.error.message}</div>
      )}
      {slice.data && (
        <div className="flex flex-wrap gap-1">
          {slice.data.ssts.map((sst) => {
            const ulid = sst.ulid
            return (
              <button
                key={sst.view_id}
                title={sstTitle(sst)}
                onClick={() => onSelect(ulid)}
                className={`break-all rounded border bg-surface-1 px-2 py-0.5 font-mono transition-colors ${
                  selected === ulid
                    ? 'border-accent-high text-accent-high'
                    : 'border-ink-6 text-ink-3 hover:border-accent hover:text-ink-1'
                }`}
              >
                …{ulid.slice(-6)} · {formatBytes(sst.est_bytes)}
                {sst.visible_range && ` · ${formatEffectiveRange(sst)}`}
              </button>
            )
          })}
          {slice.data.truncated && (
            <span className="self-center text-ink-5">
              +{(slice.data.total - slice.data.ssts.length).toLocaleString()}{' '}
              more not shown
            </span>
          )}
          {slice.data.total === 0 && (
            <span className="text-ink-5">no SSTs overlap this bucket</span>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * Histogram strip for a level too large to draw per-SST. Buckets with any
 * coverage are clickable and open the per-bucket SST drill-down.
 */
export function CoverageStrip({
  level,
  color,
  bucketKeys,
  activeBucket,
  onBucket,
}: {
  level: LevelSummaryDto
  color: string
  bucketKeys: KeyDto[]
  activeBucket: number | null
  onBucket: (bucket: number) => void
}) {
  const maxDepth = Math.max(...level.coverage, 1)
  return (
    <div className="flex h-(--lsm-height) w-full rounded-sm bg-surface-2">
      {level.coverage.map((depth, i) => {
        const a = bucketKeys[i]
        const b = bucketKeys[i + 1]
        const range = a && b ? `≈ ${keyText(a)} … ${keyText(b)}` : ''
        return (
          <button
            key={i}
            disabled={depth === 0}
            onClick={() => onBucket(i)}
            title={
              depth > 0
                ? `${range}\n${depth} SST${depth === 1 ? '' : 's'} deep\nClick to list SSTs`
                : undefined
            }
            className={`relative h-full flex-1 transition-[opacity,filter] enabled:hover:z-10 enabled:hover:brightness-110 enabled:hover:ring-2 enabled:hover:ring-accent ${
              activeBucket === i ? 'ring-2 ring-inset ring-accent-high' : ''
            }`}
            style={{
              backgroundColor: color,
              opacity: depth === 0 ? 0 : 0.3 + 0.6 * (depth / maxDepth),
            }}
          />
        )
      })}
    </div>
  )
}
