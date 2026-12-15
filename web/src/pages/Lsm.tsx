import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useLsmSummary, useManifestIds } from '../api/client'
import { LsmTreeViz, type TreeView } from '../components/LsmTreeViz'
import { QueryGate } from '../components/QueryGate'
import { SstDetailDrawer } from '../components/SstDetailDrawer'
import { ManifestTimeline } from '../components/ManifestTimeline'
import { TreeSummary } from '../components/TreeSummary'
import { keyText } from '../lib/range'
import { formatBytes } from '../lib/format'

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
            <section className="rounded-lg border border-ink-7/60 bg-surface-1 shadow-sm" aria-label="Tree summary">
              <ManifestTimeline
                current={lsm.manifest_id}
                requested={manifestId}
                ids={ids.data ?? []}
                onChange={viewManifest}
              />
              {lsm.segments.length > 0 && (
                <div
                  role="group"
                  aria-labelledby="lsm-segment-label"
                  aria-describedby="lsm-segment-rule"
                  className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-ink-7/80 bg-surface-0/60 px-4 py-3"
                >
                  <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-xs md:flex-col">
                    <span id="lsm-segment-label" className="font-semibold text-ink-2">Segment</span>
                    <span id="lsm-segment-rule" className="max-w-full text-ink-4">
                      Key prefix
                      {lsm.segment_extractor_name === 'first-slash'
                        ? ' through the first slash'
                        : lsm.segment_extractor_name && (
                          <> via <code className="break-all">{lsm.segment_extractor_name}</code></>
                        )}
                    </span>
                  </div>
                  <div className="flex min-w-0 flex-wrap gap-1.5 max-md:w-full">
                    {lsm.root_sst_count > 0 && (
                      <SegmentTab
                        label="root"
                        count={lsm.root_sst_count}
                        active={lsm.segment === undefined}
                        onClick={() => viewSegment()}
                      />
                    )}
                    {lsm.segments.map((seg, i) => (
                      <SegmentTab
                        key={seg.prefix.hex}
                        label={keyText(seg.prefix)}
                        count={seg.sst_count}
                        bytes={seg.est_bytes}
                        active={lsm.segment === i}
                        onClick={() => viewSegment(i)}
                      />
                    ))}
                  </div>
                </div>
              )}
              <TreeSummary summary={lsm} />
            </section>
            <LsmTreeViz
              key={`${manifestId ?? 'live'}:${lsm.segment ?? 'root'}`}
              view={view}
              onViewChange={setView}
              summary={lsm}
              selected={selected}
              onSelect={setSelected}
            />
          </div>
        )}
      </QueryGate>
      {selected && <SstDetailDrawer ulid={selected} onClose={closeDrawer} />}
    </div>
  )
}

function SegmentTab({
  label,
  count,
  bytes,
  active,
  onClick,
}: {
  label: string
  count: number
  bytes?: number
  active: boolean
  onClick: () => void
}) {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      aria-label={label}
      title={`${count.toLocaleString()} SST views${bytes !== undefined ? ' · ' + formatBytes(bytes) : ''}`}
      className={`flex max-w-full cursor-pointer items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs transition-colors max-md:grow max-md:justify-center ${
        active
          ? 'border-accent/50 bg-accent-low text-accent-high'
          : 'border-ink-7 bg-surface-1 text-ink-3 hover:border-ink-6'
      }`}
    >
      <code className="truncate font-medium">{label}</code>
      {bytes !== undefined && (
        <span className="hidden text-[11px] tabular-nums text-ink-4 min-[72rem]:inline">{formatBytes(bytes)}</span>
      )}
    </button>
  )
}
