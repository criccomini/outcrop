import { useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useActivity, useManifestIds, useManifests } from '../api/client'
import type { ManifestIdDto, ManifestSummaryDto } from '../api/types'
import { ManifestChanges, ManifestPager } from '../components/ManifestChanges'
import { ManifestDrawer } from '../components/ManifestDrawer'
import { ManifestHistoryChart } from '../components/ManifestHistoryChart'
import { QueryGate } from '../components/QueryGate'
import { SegmentedControl } from '../components/SegmentedControl'
import { useDbPath } from '../lib/dbroute'
import {
  comparePair, historyLimit, manifestHistory, manifestPage, metrics, signedChange,
  type ChangeKind, type HistoryRow, type Metric,
} from '../lib/manifestHistory'

const card = 'rounded-lg border border-ink-7/60 bg-surface-1 shadow-sm'
const rangeFormat = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
})
const metricKeys = Object.keys(metrics) as Metric[]

export default function Manifests() {
  const [end, setEnd] = useState<number>()
  const [metric, setMetric] = useState<Metric>('l0_count')
  const [filter, setFilter] = useState<ChangeKind>()
  const heading = useRef<HTMLHeadingElement>(null)
  const query = useManifests(historyLimit + 1, end)
  const activity = useActivity(historyLimit, end)
  const ids = useManifestIds()

  function changePage(id?: number) {
    setEnd(id)
    heading.current?.focus({ preventScroll: true })
    heading.current?.scrollIntoView({ block: 'start' })
  }

  return (
    <div>
      <h1 ref={heading} tabIndex={-1} className="scroll-mt-20 text-3xl outline-none">Manifests</h1>
      <div className="mt-5 space-y-4 tabular-nums">
        <QueryGate query={query}>
          {versions => versions.length ? (
            <ManifestHistory
              key={end ?? 'latest'} latest={versions} activity={activity}
              metric={metric} onMetric={setMetric} filter={filter} onFilter={setFilter}
              ids={ids.data ?? []} end={end} onPage={changePage}
            />
          ) : (
            <section className={`${card} p-4 text-sm text-ink-4`}>
              No manifests are available{end === undefined ? '.' : ' on this page.'}
              {end !== undefined && <button className="ml-2 cursor-pointer text-accent-high hover:underline" onClick={() => changePage()}>Show latest</button>}
            </section>
          )}
        </QueryGate>
      </div>
    </div>
  )
}

function ManifestHistory({ latest, activity, metric, onMetric, filter, onFilter, ids, end, onPage }: {
  latest: ManifestSummaryDto[]
  activity: ReturnType<typeof useActivity>
  metric: Metric
  onMetric: (metric: Metric) => void
  filter?: ChangeKind
  onFilter: (kind?: ChangeKind) => void
  ids: ManifestIdDto[]
  end?: number
  onPage: (end?: number) => void
}) {
  const dbPath = useDbPath()
  const live = useMemo(() => ({
    versions: latest,
    rows: manifestHistory(latest, activity.data ?? []),
  }), [latest, activity.data])

  // Keep an explicitly chosen pair or an open drawer stable across polls.
  // The suggested comparison does not select a row.
  const [pair, setPair] = useState<{
    history: typeof live
    from: ManifestSummaryDto
    to: ManifestSummaryDto
  }>()
  const [drawer, setDrawer] = useState<{ history: typeof live; row: HistoryRow }>()
  const [focus, setFocus] = useState<number>()
  const history = drawer?.history ?? pair?.history ?? live
  const { rows, versions } = history
  const from = pair?.from ?? versions[1]
  const to = pair?.to ?? versions[0]
  const times = rows.flatMap(r => r.version.last_modified ? [Date.parse(r.version.last_modified)] : [])

  function open(row: HistoryRow) {
    setFocus(undefined)
    setDrawer(drawer?.row.version.id === row.version.id ? undefined : { history, row })
  }

  return (
    <>
      {from && (
        <section className={card} aria-label="Manifest history">
          <div className="px-3.5 pt-3.5 sm:px-5 sm:pt-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="font-sans! text-sm font-semibold tracking-tight sm:text-base">Manifest history</h2>
                  {pair && (
                    <button
                      className="cursor-pointer rounded-full bg-accent-low px-2 py-0.5 text-[11px] font-semibold text-accent-high hover:underline"
                      onClick={() => { setPair(undefined); setFocus(undefined); setDrawer(undefined) }}
                    >Reset</button>
                  )}
                </div>
                {times.length > 0 && (
                  <p className="mt-1 text-[11px] text-ink-4 sm:text-xs">
                    {rangeFormat.formatRange(Math.min(...times), Math.max(...times))}
                  </p>
                )}
              </div>
              <div className="max-sm:w-full max-sm:[&_button]:min-w-0 max-sm:[&_button]:grow max-sm:[&_button]:px-1 max-sm:[&_button]:text-[11px] max-[360px]:[&_button]:text-[10px]">
                <SegmentedControl
                  label="Chart metric"
                  options={metricKeys}
                  value={metric}
                  format={key => metrics[key]}
                  onChange={onMetric}
                />
              </div>
            </div>
            <ManifestHistoryChart
              rows={rows} metric={metric} from={pair?.from.id} to={pair?.to.id} filter={filter}
              focus={focus} onFocus={setFocus} onSelect={open}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-b-lg border-t border-ink-7 bg-surface-0/70 px-3 py-2.5 sm:px-5 sm:py-3">
            <ComparisonPicker versions={versions} from={from} to={to} onChange={(a, b) => setPair({ history, from: a, to: b })} />
            <div className="flex items-center gap-5">
              <div className="hidden text-xs text-ink-4 md:block">
                {metricKeys.filter(k => to[k] !== from[k]).slice(0, 2).map(k => (
                  <span key={k} className="not-first:before:mx-2 not-first:before:content-['·']">
                    <b className="font-semibold text-ink-2">{signedChange(to[k] - from[k], k === 'est_total_bytes')}</b>
                    {k !== 'est_total_bytes' && ` ${k === 'l0_count' ? 'L0' : metrics[k]}`}
                  </span>
                ))}
              </div>
              <Link
                to={dbPath(`/manifests/diff?a=${from.id}&b=${to.id}`)}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-accent-high px-2.5 text-xs font-semibold text-white hover:bg-accent max-[380px]:px-2 max-[380px]:text-[11px] sm:px-3"
              >
                View diff <Arrow />
              </Link>
            </div>
          </div>
        </section>
      )}
      <section className={card} aria-label="Version changes">
        <ManifestChanges
          rows={rows} selected={drawer?.row.version.id} filter={filter} onFilter={onFilter}
          focus={focus} onFocus={setFocus} onOpen={open} activityError={activity.isError}
        />
        <ManifestPager {...manifestPage(versions, ids, end)} latest={end === undefined} onPage={onPage} />
      </section>
      {drawer && <ManifestDrawer key={drawer.row.version.id} row={drawer.row} onClose={() => setDrawer(undefined)} />}
    </>
  )
}

function ComparisonPicker({ versions, from, to, onChange }: {
  versions: ManifestSummaryDto[]
  from: ManifestSummaryDto
  to: ManifestSummaryDto
  onChange: (a: ManifestSummaryDto, b: ManifestSummaryDto) => void
}) {
  function edit(side: 'from' | 'to', id: number) {
    const pair = comparePair(versions, side === 'from' ? id : from.id, side === 'to' ? id : to.id, side)
    onChange(pair.from, pair.to)
  }
  return (
    <div className="flex items-center gap-1.5 sm:gap-2.5">
      <span className="hidden text-xs font-medium text-ink-4 sm:block">Compare</span>
      {(['from', 'to'] as const).map(side => (
        <div key={side} className="flex items-center gap-1.5 sm:gap-2.5">
          {side === 'to' && <Arrow />}
          <label className="relative">
            <select
              aria-label={side === 'from' ? 'Starting manifest' : 'Ending manifest'}
              className="h-8 max-w-24 cursor-pointer appearance-none rounded-md border border-ink-7 bg-surface-1 pr-5 pl-2 font-mono text-xs font-semibold hover:border-ink-5 focus-visible:outline-accent max-[380px]:max-w-19 max-[380px]:pl-1 max-[380px]:text-[11px] sm:max-w-none sm:pr-7 sm:pl-2.5"
              value={side === 'from' ? from.id : to.id}
              onChange={e => edit(side, Number(e.target.value))}
            >
              {versions.map((m, i) => (
                <option key={m.id} value={m.id} disabled={side === 'from' ? !i : i === versions.length - 1}>
                  #{m.id}
                </option>
              ))}
            </select>
            <svg className="pointer-events-none absolute top-2.5 right-1.5 text-ink-4 sm:right-2" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <path d="m3 6 5 5 5-5" />
            </svg>
          </label>
        </div>
      ))}
    </div>
  )
}

function Arrow() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 8h12M9 3l5 5-5 5" />
    </svg>
  )
}
