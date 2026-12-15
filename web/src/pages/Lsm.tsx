import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useLsmSummary, useManifestIds } from '../api/client'
import type { LsmSummaryDto } from '../api/types'
import { LsmTreeViz, type TreeView } from '../components/LsmTreeViz'
import { QueryGate } from '../components/QueryGate'
import { SstDetailDrawer } from '../components/SstDetailDrawer'
import { ManifestTimeline } from '../components/ManifestTimeline'
import { TreeSummary } from '../components/TreeSummary'
import { keyText } from '../lib/range'
import { formatBytes } from '../lib/format'

const card = 'rounded-lg border border-ink-7/60 bg-surface-1 shadow-sm'

export default function Lsm() {
  const [params, setParams] = useSearchParams()
  const [view, setView] = useState<TreeView>('Keyspace')
  const rawId = params.get('manifest_id')
  const manifestId = rawId !== null ? Number(rawId) : undefined
  const rawSegment = params.get('segment')
  const segment = rawSegment && /^\d+$/.test(rawSegment) ? Number(rawSegment) : undefined
  // ?sst=ULID (e.g. from search results) opens the drawer — on load, and
  // when the param changes while the page is already mounted (clicking a
  // search result from the LSM page itself only updates the URL).
  const sstParam = params.get('sst')
  const [selected, setSelected] = useState<string | null>(() => sstParam)
  useEffect(() => {
    setSelected(sstParam)
  }, [sstParam, manifestId, segment])
  // Closing also strips ?sst=, so re-clicking the same search result is a
  // param change again rather than a no-op.
  function closeDrawer() {
    setSelected(null)
    if (params.has('sst')) {
      const next = new URLSearchParams(params)
      next.delete('sst')
      setParams(next, { replace: true })
    }
  }
  const query = useLsmSummary(manifestId, segment)
  const ids = useManifestIds()

  function viewSegment(index?: number) {
    const next = new URLSearchParams(params)
    next.delete('sst')
    if (index === undefined) next.delete('segment')
    else next.set('segment', String(index))
    setParams(next, { replace: true })
  }

  // A different manifest can have a different set of segment indices.
  function viewManifest(id: number | undefined) {
    // The listing can be a version ahead of the tree during a live refresh.
    // Picking the newest tick then needs a fresh summary at the same URL.
    if (id === undefined && manifestId === undefined) {
      void query.refetch()
      return
    }
    setParams(id === undefined ? {} : { manifest_id: String(id) }, {
      replace: true,
    })
  }

  return (
    <div>
      <h1 className="text-3xl">LSM Tree</h1>
      {query.isError && manifestId !== undefined && (
        <button className="my-3 cursor-pointer text-sm font-medium text-accent-high hover:underline" onClick={() => viewManifest(undefined)}>
          Go live
        </button>
      )}
      <QueryGate query={query}>
        {(lsm) => (
          <div className="mt-5 space-y-4">
            <section className={card} aria-label="Manifest history">
              <ManifestTimeline
                current={lsm.manifest_id}
                requested={manifestId}
                ids={ids.data ?? []}
                onChange={viewManifest}
              />
            </section>
            <section className={card} aria-label="Tree summary">
              {lsm.segments.length > 0 && (
                <SegmentTabs summary={lsm} onChange={viewSegment} />
              )}
              <div
                id="lsm-tree-panel"
                role={lsm.segments.length ? 'tabpanel' : undefined}
                aria-labelledby={lsm.segments.length ? segmentTabId(lsm.segment) : undefined}
                aria-busy={query.isPlaceholderData}
                tabIndex={lsm.segments.length ? 0 : undefined}
                className="px-4 focus-visible:-outline-offset-2 focus-visible:outline-accent"
              >
                <TreeSummary summary={lsm} />
                <LsmTreeViz
                  key={`${manifestId ?? 'live'}:${lsm.segment ?? 'root'}`}
                  view={view}
                  onViewChange={setView}
                  summary={lsm}
                  selected={selected}
                  onSelect={setSelected}
                />
              </div>
            </section>
          </div>
        )}
      </QueryGate>
      {selected && <SstDetailDrawer ulid={selected} onClose={closeDrawer} />}
    </div>
  )
}

function segmentTabId(index?: number) {
  return `lsm-segment-${index ?? 'root'}`
}

function SegmentTabs({
  summary,
  onChange,
}: {
  summary: LsmSummaryDto
  onChange: (index?: number) => void
}) {
  const list = useRef<HTMLDivElement>(null)
  const hasRoot = summary.root_sst_count > 0
  const tabs: { index?: number; label: string; count: number; bytes?: number }[] =
    summary.segments.map((seg, index) => ({
      index,
      label: keyText(seg.prefix),
      count: seg.sst_count,
      bytes: seg.est_bytes,
    }))
  if (hasRoot) {
    tabs.unshift({ label: 'root', count: summary.root_sst_count })
  }

  // Search and history can select an offscreen tab. Scroll just the tab strip.
  useLayoutEffect(() => {
    const strip = list.current!
    const tab = strip.querySelector<HTMLElement>('[aria-selected="true"]')
    if (!tab) return
    const reveal = () => {
      const left = tab.offsetLeft
      const right = left + tab.offsetWidth
      if (left < strip.scrollLeft) strip.scrollLeft = left
      else if (right > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = right - strip.clientWidth
    }
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(strip)
    observer.observe(tab)
    return () => observer.disconnect()
  }, [summary.segment, hasRoot])

  function navigate(e: KeyboardEvent<HTMLButtonElement>, position: number) {
    let next: number
    switch (e.key) {
      case 'ArrowLeft': next = (position + tabs.length - 1) % tabs.length; break
      case 'ArrowRight': next = (position + 1) % tabs.length; break
      case 'Home': next = 0; break
      case 'End': next = tabs.length - 1; break
      default: return
    }
    e.preventDefault()
    const tab = list.current!.children[next] as HTMLButtonElement
    tab.focus()
    onChange(tabs[next].index)
  }

  return (
    <div className="flex items-center rounded-t-lg bg-surface-2 pt-2 shadow-[inset_0_-1px_0_var(--color-ink-7)]">
      <span id="lsm-segment-label" className="shrink-0 px-2.5 pb-1 text-xs font-medium text-ink-3 sm:px-4">
        Segment
      </span>
      <div
        ref={list}
        role="tablist"
        aria-labelledby="lsm-segment-label"
        className="relative flex min-w-0 flex-1 gap-0.5 overflow-x-auto pr-2 sm:pr-4"
      >
        {tabs.map(({ index, label, count, bytes }, position) => {
          const active = summary.segment === index
          return (
            <button
              key={segmentTabId(index)}
              type="button"
              role="tab"
              id={segmentTabId(index)}
              aria-label={label}
              aria-selected={active}
              aria-controls="lsm-tree-panel"
              tabIndex={active ? 0 : -1}
              onKeyDown={(e) => navigate(e, position)}
              onClick={() => onChange(index)}
              title={`${label} · ${count.toLocaleString()} SST views${bytes !== undefined ? ' · ' + formatBytes(bytes) : ''}`}
              className={`flex h-10 max-w-full shrink-0 cursor-pointer items-center justify-center gap-2 rounded-t-lg border px-2 text-xs focus-visible:-outline-offset-2 focus-visible:outline-accent max-sm:grow sm:px-4 ${
                active
                  ? 'border-ink-7 border-b-surface-1 bg-surface-1 text-accent-high'
                  : 'border-transparent text-ink-3 hover:bg-surface-1/60 hover:text-ink-1'
              }`}
            >
              <code className="truncate font-semibold">{label}</code>
              {bytes !== undefined && (
                <span className="hidden shrink-0 text-[11px] tabular-nums text-ink-4 md:inline">{formatBytes(bytes)}</span>
              )}
            </button>
          )
        })}
      </div>
    </div>
  )
}
