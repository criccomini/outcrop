import { useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useActivity, useManifests } from '../api/client'
import type { ManifestSummaryDto } from '../api/types'
import { ManifestChanges, ManifestComparison } from '../components/ManifestChanges'
import { ManifestHistoryChart } from '../components/ManifestHistoryChart'
import { QueryGate } from '../components/QueryGate'
import { SegmentedControl } from '../components/SegmentedControl'
import { useDbPath } from '../lib/dbroute'
import { ESCAPE_SOFT, useEscape } from '../lib/escape'
import {
  comparePair, historyLimit, manifestHistory, metrics, signedChange, type ChangeKind, type Metric,
} from '../lib/manifestHistory'

const card = 'rounded-lg border border-ink-7/60 bg-surface-1 shadow-sm'
const rangeFormat = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
})
const metricKeys = Object.keys(metrics) as Metric[]

export default function Manifests() {
  // One extra summary supplies the baseline for the oldest visible change.
  const query = useManifests(historyLimit + 1)
  const activity = useActivity(historyLimit)
  const dbPath = useDbPath()
  return (
    <div>
      <h1 className="text-3xl">Manifests</h1>
      <div className="mt-5 space-y-4 tabular-nums">
        <QueryGate query={query}>
          {versions => {
            if (!versions.length) {
              return <section className={`${card} p-4 text-sm text-ink-4`}>No manifests are available.</section>
            }
            if (versions.length === 1) {
              const { id } = versions[0]
              return (
                <section className={`${card} p-4 text-sm`}>
                  <Link className="font-semibold text-accent-high hover:underline" to={dbPath(`/manifests/${id}`)}>Manifest #{id}</Link>
                  <p className="mt-1 text-ink-4">Only one version is available.</p>
                </section>
              )
            }
            return <ManifestHistory latest={versions} activity={activity} />
          }}
        </QueryGate>
      </div>
    </div>
  )
}

function ManifestHistory({ latest, activity }: {
  latest: ManifestSummaryDto[]
  activity: ReturnType<typeof useActivity>
}) {
  const live = useMemo(() => ({
    versions: latest,
    rows: manifestHistory(latest, activity.data ?? []),
  }), [latest, activity.data])

  // An explicit selection keeps its entire window while live polling continues.
  // Neither an open diff nor either endpoint should slide to a different ID.
  const [selection, setSelection] = useState<{
    history: typeof live
    from: ManifestSummaryDto
    to: ManifestSummaryDto
  }>()
  const [metric, setMetric] = useState<Metric>('l0_count')
  const [filter, setFilter] = useState<ChangeKind>()
  const [focus, setFocus] = useState<number>()
  const [diff, setDiff] = useState(false)
  const view = useRef<HTMLButtonElement>(null)
  const history = selection?.history ?? live
  const { rows, versions } = history
  const from = selection?.from ?? versions[1]
  const to = selection?.to ?? versions[0]
  const times = rows.flatMap(r => r.version.last_modified ? [Date.parse(r.version.last_modified)] : [])

  function choose(a: ManifestSummaryDto, b: ManifestSummaryDto, open = diff) {
    setSelection({ history, from: a, to: b })
    if (filter && rows.find(r => r.version.id === b.id)?.kind !== filter) setFilter(undefined)
    setDiff(open)
  }

  function selectVersion(id: number, open = diff) {
    const i = versions.findIndex(m => m.id === id)
    // The very first retained version may have no predecessor.
    const index = Math.min(i, versions.length - 2)
    choose(versions[index + 1], versions[index], open)
  }

  function close() {
    setDiff(false)
    view.current?.focus({ preventScroll: true })
  }
  useEscape(diff, close, ESCAPE_SOFT)

  return (
    <>
      <section className={card} aria-label="Manifest history">
        <div className="px-3.5 pt-3.5 sm:px-5 sm:pt-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <h2 className="font-sans! text-sm font-semibold tracking-tight sm:text-base">Manifest history</h2>
                {selection && (
                  <button
                    className="cursor-pointer rounded-full bg-accent-low px-2 py-0.5 text-[11px] font-semibold text-accent-high hover:underline"
                    onClick={() => { setSelection(undefined); setFocus(undefined); setDiff(false) }}
                  >Go live</button>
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
                onChange={setMetric}
              />
            </div>
          </div>
          <ManifestHistoryChart
            rows={rows} metric={metric} from={from.id} to={to.id} filter={filter}
            focus={focus} onFocus={setFocus} onSelect={selectVersion}
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-b-lg border-t border-ink-7 bg-surface-0/70 px-3 py-2.5 sm:px-5 sm:py-3">
          <ComparisonPicker versions={versions} from={from} to={to} onChange={choose} />
          <div className="flex items-center gap-5">
            <div className="hidden text-xs text-ink-4 md:block">
              {metricKeys.filter(k => to[k] !== from[k]).slice(0, 2).map(k => (
                <span key={k} className="not-first:before:mx-2 not-first:before:content-['·']">
                  <b className="font-semibold text-ink-2">{signedChange(to[k] - from[k], k === 'est_total_bytes')}</b>
                  {k !== 'est_total_bytes' && ` ${k === 'l0_count' ? 'L0' : metrics[k]}`}
                </span>
              ))}
            </div>
            <button
              ref={view}
              onClick={() => diff ? close() : choose(from, to, true)}
              aria-expanded={diff}
              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md bg-accent-high px-2.5 text-xs font-semibold text-white hover:bg-accent max-[380px]:px-2 max-[380px]:text-[11px] sm:px-3"
            >
              {diff ? <span className="max-[380px]:capitalize"><span className="max-[380px]:hidden">Show </span>history</span> : <>View diff <Arrow /></>}
            </button>
          </div>
        </div>
      </section>
      <section className={card} aria-label={diff ? 'Manifest comparison' : 'Version changes'}>
        {diff ? (
          <ManifestComparison rows={rows} from={from} to={to} onClose={close} />
        ) : (
          <ManifestChanges
            rows={rows} selected={selection?.to.id} filter={filter} onFilter={setFilter}
            focus={focus} onFocus={setFocus} onOpen={id => { setFocus(undefined); selectVersion(id, true) }}
            activityError={activity.isError}
          />
        )}
      </section>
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
