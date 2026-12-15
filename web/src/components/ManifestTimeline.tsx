import type { CSSProperties } from 'react'
import { Link } from 'react-router-dom'
import type { ManifestIdDto } from '../api/types'
import { useDbPath } from '../lib/dbroute'
import { formatTime } from '../lib/format'

export function ManifestTimeline({
  ids,
  current,
  requested,
  onChange,
}: {
  ids: ManifestIdDto[]
  current: number
  requested?: number
  onChange: (id?: number) => void
}) {
  const dbPath = useDbPath()
  const live = requested === undefined
  const timestamp = ids.find((m) => m.id === current)?.last_modified
  // IDs can have gaps. A historical manifest can also remain readable from
  // the cache after it disappears from the current listing.
  const versions = ids.map((m) => m.id)
  if (!live && !versions.includes(requested)) {
    versions.push(requested)
    versions.sort((a, b) => a - b)
  }
  const last = versions.length - 1
  const index = live ? last : versions.indexOf(requested)
  function choose(i: number) {
    onChange(i === last ? undefined : versions[i])
  }
  const stepStyle = 'grid size-8 shrink-0 cursor-pointer place-items-center rounded-md border border-ink-7 bg-surface-1 text-ink-3 hover:bg-surface-2 disabled:cursor-default disabled:opacity-40'
  return (
    <div className="flex flex-col gap-3 px-4 py-3 md:flex-row md:items-center md:gap-8">
      <div className="md:min-w-60">
        <div className="flex flex-wrap items-center gap-2">
          <Link
            className="group inline-flex items-center gap-2 text-sm font-semibold hover:text-accent-high"
            to={dbPath(`/manifests/${current}`)}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="text-ink-4" aria-hidden="true">
              <path d="M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l3 2"/>
            </svg>
            <span>Manifest <span className="font-mono text-accent-high group-hover:underline">#{current}</span></span>
          </Link>
          {live ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
              <span className="size-1.5 rounded-full bg-emerald-600" />Live
            </span>
          ) : (
            <button onClick={() => onChange()} className="cursor-pointer rounded-md bg-accent-low px-2 py-1 text-xs font-medium text-accent-high hover:underline">
              Back to latest
            </button>
          )}
        </div>
        {(!live || ids.length > 0) && (
          <div className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs text-ink-4">
            {timestamp && <time dateTime={timestamp}>{formatTime(timestamp)}</time>}
            {timestamp && <span aria-hidden="true">·</span>}
            <span>{live ? `${ids.length.toLocaleString()} retained` : 'Polling paused'}</span>
          </div>
        )}
      </div>
      {last > 0 && (
        <div className="flex min-w-0 flex-1 items-center gap-2 font-mono text-[11px] text-ink-4 sm:gap-3">
          <button className={stepStyle} aria-label="Previous manifest" disabled={index <= 0} onClick={() => choose(index - 1)}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="M10 3 5 8l5 5" /></svg>
          </button>
          <span>#{versions[0]}</span>
          <input
            type="range"
            aria-label="Manifest version"
            aria-valuetext={`Manifest #${versions[index]}`}
            min={0}
            max={last}
            value={index}
            className="lsm-timeline"
            style={{ '--position': `${index / last * 100}%` } as CSSProperties}
            onChange={(e) => choose(Number(e.target.value))}
          />
          <span>#{versions[last]}</span>
          <button className={stepStyle} aria-label="Next manifest" disabled={index >= last} onClick={() => choose(index + 1)}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="m6 3 5 5-5 5" /></svg>
          </button>
        </div>
      )}
    </div>
  )
}
