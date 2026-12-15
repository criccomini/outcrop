import { useEffect, useMemo, useState } from 'react'
import { formatRelative } from '../lib/format'
import { historyLayout, isSizeMetric, metrics, type ChangeKind, type HistoryRow, type Metric } from '../lib/manifestHistory'
import type { ChartRange } from '../lib/timeBars'
import { ChartLegend, dateClock, TimeBarChart, useChartWidth } from './TimeBarChart'

export const changes = {
  flush: {
    label: 'Flush', plural: 'Flushes', color: 'text-teal-700', barOpacity: 0.75,
    icon: 'M12 2v9M8 7l4 4 4-4M6.5 10.5 2 13l10 5 10-5-4.5-2.5M2 17l10 5 10-5',
  },
  compaction: {
    label: 'Compaction', plural: 'Compactions', color: 'text-accent', barOpacity: 0.95,
    icon: 'M4 4h3c5 0 4 8 9 8h4m-4-4 4 4-4 4M4 20h3c3 0 4-3 5-5',
  },
  checkpoint: {
    label: 'Checkpoint', plural: 'Checkpoints', color: 'text-violet-600', barOpacity: 0.6,
    icon: 'M6 5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16l-6-4-6 4Z',
  },
  other: {
    label: 'Other', plural: 'Other', color: 'text-ink-4', barOpacity: 0.65,
    icon: 'M5 6h14M5 12h14M5 18h9',
  },
}

export function ManifestHistoryChart({
  rows, metric, range, clipped, live, compare, filter, focus, onFocus, onSelect,
}: {
  rows: HistoryRow[]
  metric: Metric
  range: ChartRange
  clipped: boolean
  live: boolean
  compare?: { from: number; to: number }
  filter?: ChangeKind
  focus?: number
  onFocus: (id?: number) => void
  onSelect: (row: HistoryRow) => void
}) {
  const { plot, width } = useChartWidth()
  const layout = useMemo(() => historyLayout(rows, metric, range, width), [rows, metric, range, width])
  const { bars, gaps, unit } = layout
  const latest = bars.at(-1)
  const kinds = (Object.keys(changes) as ChangeKind[]).filter(kind => bars.some(b => b.row.kind === kind))
  return (
    <>
      <TimeBarChart
        plot={plot} width={width} layout={layout} all={range === 'All'}
        label="Manifest version by write time" empty="No timestamped manifests in this time range."
        focus={focus} onFocus={onFocus} onSelect={bar => onSelect(bar.row)}
        marker={latest && latest.x + latest.width / 2}
        markerText={`${live ? 'Latest' : 'Through'} #${latest?.id}`}
        compare={compare}
        fraction={bar => bar.fraction}
        appearance={({ row: { kind } }, active) => ({
          className: active ? 'fill-ink-1' : `fill-current ${changes[kind].color}`,
          opacity: active ? 1 : filter && filter !== kind ? 0.13 : changes[kind].barOpacity,
        })}
        tooltipWidth={13}
        tooltip={bar => ({
          value: `${bar.value} ${isSizeMetric(metric) ? unit : metrics[metric]}`,
          label: changes[bar.row.kind].label,
        })}
      />
      {range === 'All' && latest && (
        <p className="mt-2 text-[11px] text-ink-4 sm:text-xs">
          {dateClock.formatRange(bars[0].time, latest.time)}
          {gaps.length > 0 && ' · Gaps between retained manifests shortened'}
        </p>
      )}
      {clipped && <p className="mt-2 text-xs text-ink-4">Showing the newest {bars.length} versions in this range.</p>}
      {latest && (
        <ChartLegend lastWrite={<WriteAge time={latest.written} />}>
          {kinds.map(kind => (
            <span key={kind} className="inline-flex items-center gap-1.5">
              <i className={`size-2 rounded-xs bg-current sm:size-2.5 ${changes[kind].color}`} style={{ opacity: changes[kind].barOpacity }} />
              {changes[kind].plural}
            </span>
          ))}
        </ChartLegend>
      )}
    </>
  )
}

function WriteAge({ time }: { time: string }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  return formatRelative(time, now)
}
