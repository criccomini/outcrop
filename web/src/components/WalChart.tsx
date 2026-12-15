import { memo, useMemo, useState } from 'react'
import type { WalDto, WalSstDto, WalWriteStatsDto } from '../api/types'
import { formatBytes } from '../lib/format'
import { walLayout } from '../lib/wal'
import { dateClock, TimeBarChart, useChartWidth } from './TimeBarChart'

export const WalChart = memo(function WalChart({
  wal, stats, onSelect,
}: {
  wal: WalDto
  stats?: WalWriteStatsDto
  onSelect: (file: WalSstDto) => void
}) {
  const { plot, width } = useChartWidth()
  const [focus, setFocus] = useState<number>()
  const all = !stats
  const layout = useMemo(() => walLayout(
    stats ? wal.entries : wal.history ?? wal.entries,
    wal.replay_after_wal_id, Date.parse(wal.observed_at), stats?.seconds ?? 'All', width,
  ), [wal, stats, width])
  const { bars, marker, log, gaps } = layout
  return (
    <>
      <TimeBarChart
        plot={plot} width={width} layout={layout} all={all}
        label="WAL file by write time" empty="No listed WAL files in this time range."
        focus={focus} onFocus={setFocus} onSelect={bar => onSelect(bar.file)}
        marker={marker} markerText={`Replay after #${wal.replay_after_wal_id}`}
        fraction={bar => layout.fraction(bar.file.size_bytes)}
        appearance={({ pending }, active) => ({
          className: active
            ? pending ? 'fill-accent-high' : 'fill-ink-1'
            : pending ? 'fill-accent' : 'fill-ink-5/85',
        })}
        tooltip={({ file, pending }) => ({
          value: formatBytes(file.size_bytes), label: pending ? 'To replay' : 'In LSM',
        })}
      />
      {all && bars.length > 0 && (
        <p className="mt-2 text-[11px] text-ink-4 sm:text-xs">
          {dateClock.formatRange(bars[0].time, bars[bars.length - 1].time)}
          {gaps.length > 0 && ' · Gaps between retained files shortened'}
          {log && ' · Log scale'}
          {wal.history && ' · Peak file per interval plus first and last files'}
        </p>
      )}
      {stats && stats.count > bars.length && (
        <p className="mt-2 text-xs text-ink-4">
          Chart shows {bars.length.toLocaleString()} of {stats.count.toLocaleString()} files in this range.
        </p>
      )}
    </>
  )
})
