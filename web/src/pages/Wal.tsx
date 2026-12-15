import { useEffect, useState } from 'react'
import { useWal } from '../api/client'
import type { WalDto, WalSstDto } from '../api/types'
import { QueryGate } from '../components/QueryGate'
import { SegmentedControl } from '../components/SegmentedControl'
import { WalChart } from '../components/WalChart'
import { WalFiles } from '../components/WalFiles'
import { WalSstDrawer } from '../components/WalSstDrawer'
import { formatBytes } from '../lib/format'
import { walAge, type WalRange } from '../lib/wal'

const card = 'rounded-lg border border-ink-7/60 bg-surface-1 shadow-sm'
const rangeLabel = (s: WalRange) => s === 'All' ? s : s < 60 ? `${s}s` : `${s / 60}m`
const count = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'file' : 'files'}`

export default function Wal() {
  const [range, setRange] = useState<WalRange>(180)
  const query = useWal(2000, { history: range === 'All' })
  return (
    <div>
      <h1 className="text-3xl">WAL</h1>
      <QueryGate query={query}>
        {(wal) => wal.wal_object_store_uri ? (
          <section className={`${card} mt-5 p-4 text-sm`}>
            The WAL is in a separate object store. Outcrop can only list files in the main store.
            <p className="mt-2 font-mono text-xs break-all text-ink-4">{wal.wal_object_store_uri}</p>
          </section>
        ) : wal.total_count === 0 ? (
          <section className={`${card} mt-5 p-4 text-sm text-ink-4`}>
            No WAL files are currently stored. They may have been garbage-collected, or no writes have occurred yet.
          </section>
        ) : <WalView wal={wal} range={range} onRange={setRange} />}
      </QueryGate>
    </div>
  )
}

function WalView({ wal, range, onRange }: { wal: WalDto; range: WalRange; onRange: (range: WalRange) => void }) {
  // GC can remove most of the older history. Keep the recent rate for All.
  const seconds = range === 'All' ? 180 : range
  const stats = wal.write_stats.find((s) => s.seconds === seconds) ?? wal.write_stats[0]
  // A chart bar can represent a file outside the current page. Keep its
  // metadata while the live manifest and replay watermark advance.
  const [selected, setSelected] = useState<WalSstDto>()
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const rate = stats.bytes / stats.seconds
  const frequency = stats.count === stats.seconds ? '1 file/s' : `${(stats.count / stats.seconds).toFixed(2)} files/s`
  return (
    <div className="mt-5 space-y-4 tabular-nums">
      <section className={card} aria-label="WAL activity">
        <dl className="grid grid-cols-2 gap-y-3 p-3.5 sm:grid-cols-3 sm:px-5 sm:py-4">
          <Metric
            label="Replay on restart"
            icon="M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l3 2"
            value={formatBytes(wal.replay_bytes)}
            detail={count(wal.replay_count) + (wal.oldest_replay_at ? ` · oldest ${walAge(wal.oldest_replay_at, now)}` : '')}
            primary
          />
          <Metric
            label="WAL write rate"
            icon="M2 12h5l3-9 4 18 3-9h5"
            value={rate > 0 && rate < 0.1 ? '<0.1 B/s' : formatBytes(Number(rate.toFixed(1))) + '/s'}
            detail={`${frequency} · ${rangeLabel(stats.seconds)} avg`}
          />
          <Metric
            label="Retained WAL"
            icon="M4 5.5a8 3 0 1 1 16 0 8 3 0 1 1-16 0v13c0 4 16 4 16 0v-13M4 12c0 4 16 4 16 0"
            value={formatBytes(wal.total_bytes)}
            detail={`${count(wal.total_count)} · main store`}
          />
        </dl>
        <div className="border-t border-ink-7 px-3.5 py-3 sm:px-5 sm:py-4">
          <div className="flex flex-wrap items-center justify-between gap-1 max-[360px]:[&_button]:min-w-8 max-[360px]:[&_button]:px-1">
            <h2 className="font-sans! text-sm font-semibold tracking-tight sm:text-base">WAL file sizes</h2>
            <SegmentedControl<WalRange>
              label="WAL time range"
              options={[...wal.write_stats.map((s) => s.seconds), 'All']}
              value={range}
              format={rangeLabel}
              onChange={onRange}
            />
          </div>
          <WalChart wal={wal} stats={range === 'All' ? undefined : stats} onSelect={setSelected} />
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ink-3 sm:gap-x-4 sm:text-xs">
            <span className="inline-flex items-center gap-1.5">
              <i className="size-2 rounded-xs bg-ink-5/85 sm:size-2.5" />In LSM
            </span>
            <span className="inline-flex items-center gap-1.5">
              <i className="size-2 rounded-xs bg-accent sm:size-2.5" />To replay
            </span>
            {wal.last_write_at && (
              <span className="ml-auto inline-flex items-center gap-1.5 text-ink-4">
                <svg className="hidden sm:block" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                  <circle cx="12" cy="12" r="9" /><path d="M12 6v6l4 2" />
                </svg>
                Last write {walAge(wal.last_write_at, now)}
              </span>
            )}
          </div>
        </div>
      </section>
      <section className={card} aria-label="WAL files">
        <WalFiles wal={wal} now={now} selectedId={selected?.id} onSelect={setSelected} />
      </section>
      {selected && (
        <WalSstDrawer entry={selected} wal={wal} now={now} onClose={() => setSelected(undefined)} />
      )}
    </div>
  )
}

function Metric({ label, icon, value, detail, primary }: {
  label: string
  icon: string
  value: string
  detail: string
  primary?: boolean
}) {
  const [amount, unit] = value.split(' ')
  return (
    <div className={primary
      ? 'max-sm:col-span-2 max-sm:grid max-sm:grid-cols-[1fr_auto] max-sm:items-center max-sm:gap-x-2 max-sm:border-b max-sm:border-ink-7 max-sm:pb-3'
      : 'border-ink-7 last:border-l last:pl-3 sm:border-l sm:pl-5 sm:last:pl-5'}
    >
      <dt className="flex items-center gap-1.5 text-xs font-medium text-ink-3">
        <svg className="max-[360px]:hidden" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d={icon} />
        </svg>
        {label}
      </dt>
      <dd className={`mt-1 flex flex-wrap items-baseline gap-x-1 text-[22px] leading-tight font-semibold tracking-tight sm:text-[27px] ${
        primary ? 'text-accent-high max-sm:col-start-2 max-sm:row-span-2 max-sm:row-start-1 max-sm:mt-0 max-sm:text-2xl' : 'text-ink-1'
      }`}>
        {amount}<span className="text-[13px] font-medium sm:text-[15px]">{unit}</span>
      </dd>
      <dd className="mt-0.5 text-[11px] leading-4 text-ink-4 max-[360px]:text-[10px] sm:text-xs">{detail}</dd>
    </div>
  )
}
