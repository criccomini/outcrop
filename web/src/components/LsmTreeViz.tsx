import { Fragment, useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import type { LsmSummaryDto } from '../api/types'
import { formatBytes } from '../lib/format'
import { layoutLevels, type RangeBar, type SstLayout } from '../lib/lsm'
import { keyText, sstTitle } from '../lib/range'
import { HelpTip } from './HelpTip'
import { BucketSlice, CoverageStrip } from './LsmHistogram'
import { Panel } from './Panel'
import { SstTooltip, type SstAnchor } from './SstTooltip'
import './LsmTreeViz.css'

type Layout = ReturnType<typeof layoutLevels>

interface ChartProps {
  layout: Layout
  active?: SstLayout
  onPreview: (viewId: string, anchor?: SstAnchor) => void
  onDismiss: () => void
  onSelect: (ulid: string) => void
}

interface TreeProps {
  summary: LsmSummaryDto
  selected: string | null
  onSelect: (ulid: string) => void
}

export function LsmTreeViz({ summary, selected, onSelect }: TreeProps) {
  const { levels, bucket_keys } = summary
  const layout = useMemo(() => layoutLevels(levels, bucket_keys), [levels, bucket_keys])
  const [previewId, setPreviewId] = useState<string | null>(null)
  const [anchor, setAnchor] = useState<SstAnchor | null>(null)
  const onDismiss = useCallback(() => setAnchor(null), [])

  // A drawer link identifies a physical file. Keep the exact view the user
  // inspected when that file has several projections in the live summary.
  const files = layout.flatMap(({ files }) => files ?? [])
  const preview = files.find((f) => f.sst.view_id === previewId)
  const drawerFile = selected && selected !== preview?.sst.ulid
    ? files.find((f) => f.sst.ulid === selected)
    : undefined
  const active = drawerFile ?? preview ?? files.find((f) => f.bounds) ?? files[0]
  const chart: ChartProps = {
    layout, active, onDismiss, onSelect,
    onPreview(id, target) {
      setPreviewId(id)
      setAnchor(target ?? null)
    },
  }

  return (
    <div className="lsm-charts isolate space-y-4">
      <Panel>
        <div className="flex items-center justify-between">
          <h3 className="text-lg sm:text-xl">Key-range coverage</h3>
          <HelpTip>
            Keys are spaced by rank. Overlapping ranges occupy separate rows.
            A read may need to check several SSTs at the same position.
            Large levels show a histogram. Darker buckets have more overlapping
            SSTs. Select a bucket to list them.
          </HelpTip>
        </div>
        {active ? (
          <p className="mt-1 text-xs text-ink-4">
            Hover to preview an SST. Click or tap a bar for file details.
          </p>
        ) : levels.some((level) => level.sst_count > 0) && (
          <p className="mt-1 text-xs text-ink-4">
            Keys are spaced by rank. Select a shaded bucket to list its SSTs.
          </p>
        )}
        <div className="-mx-1 mt-4 max-h-[max(22rem,58dvh)] scroll-pt-8 overflow-y-auto px-1">
          <KeyRangeView {...chart} summary={summary} selected={selected} />
        </div>
      </Panel>
      <Panel>
        <div className="mb-3 flex items-center justify-between gap-2">
          <h3 className="text-lg sm:text-xl">Levels by size</h3>
          <span className="ml-auto hidden text-xs text-ink-4 sm:inline">
            Bar width shows file size
          </span>
          <HelpTip>
            Each level is scaled to the largest level. Views of one SST share
            its width equally. Select a bar to inspect the file.
          </HelpTip>
        </div>
        <SizeView {...chart} />
      </Panel>
      {anchor && preview && !selected && (
        <SstTooltip anchor={anchor} file={preview} onDismiss={onDismiss} />
      )}
    </div>
  )
}

function SstBar({
  file,
  chart,
  style,
}: {
  file: SstLayout
  chart: ChartProps
  style: CSSProperties
}) {
  const { sst, level } = file
  const active = file === chart.active
  const title = sstTitle(sst)
  return (
    <button
      type="button"
      className={`lsm-bar ${level.is_l0 ? 'lsm-l0' : ''} ${active ? 'is-active' : ''}`}
      style={style}
      aria-label={`${level.label} · ${title}`}
      onPointerEnter={(e) => {
        if (e.pointerType !== 'touch') {
          chart.onPreview(sst.view_id, { button: e.currentTarget, x: e.clientX })
        }
      }}
      onPointerLeave={chart.onDismiss}
      onBlur={chart.onDismiss}
      onFocus={(e) => {
        if (e.currentTarget.matches(':focus-visible')) {
          chart.onPreview(sst.view_id, { button: e.currentTarget })
        }
      }}
      onClick={() => {
        chart.onPreview(sst.view_id)
        chart.onSelect(sst.ulid)
      }}
    >
      <span className="lsm-caption">
        <span>
          <span className="lsm-long">…{sst.ulid.slice(-6, -3)}</span>
          <span className="lsm-short">{sst.ulid.slice(-3, -2)}</span>
          {sst.ulid.slice(-2)}
        </span>
      </span>
    </button>
  )
}

function SizeView(chart: ChartProps) {
  const maxBytes = Math.max(...chart.layout.map(({ level }) => level.est_bytes), 1)
  return (
    <div className="space-y-2">
      {chart.layout.map(({ level, files }) => (
        <div key={level.label} className="lsm-level">
          <LevelLabel label={level.label} detail={formatBytes(level.est_bytes)} />
          <div className="min-w-0 flex-1">
            {level.sst_count === 0 ? (
              <span className="text-xs text-ink-4">empty</span>
            ) : (
              <div
                className="lsm-sizes flex"
                style={{ width: `${Math.max((level.est_bytes / maxBytes) * 100, 1)}%` }}
              >
                {files ? (
                  files.map((file) => (
                    <SstBar
                      key={file.sst.view_id}
                      file={file}
                      chart={chart}
                      style={{ flexGrow: file.sizeWeight }}
                    />
                  ))
                ) : (
                  <div
                    title={`${level.sst_count.toLocaleString()} SSTs · ${formatBytes(level.est_bytes)}\nSelect a key-range bucket to list SSTs`}
                    className={`w-full self-center rounded-sm ${level.is_l0 ? 'bg-accent' : 'bg-ink-4'}`}
                  />
                )}
              </div>
            )}
          </div>
        </div>
      ))}
    </div>
  )
}

function KeyRangeView(props: ChartProps & TreeProps) {
  const { summary, selected, onSelect, layout, active } = props
  const { bucket_keys: edges, manifest_id, segment } = summary
  const [probe, setProbe] = useState<{ label: string; bucket: number } | null>(null)
  return (
    <div className="relative py-0.5">
      {active?.bounds && <RangeGuides file={active} />}
      <div className="divide-y divide-ink-7">
        {layout.map(({ level, files, rows }) => {
          const probed = !files && probe?.label === level.label
          return (
            <Fragment key={level.label}>
              <div className="lsm-level py-1.5 first:pt-0 last:pb-0">
                <LevelLabel
                  label={level.label}
                  detail={`${level.sst_count.toLocaleString()} SST${level.sst_count === 1 ? '' : 's'}`}
                />
                <div className="min-w-0 flex-1">
                  {!files ? (
                    <CoverageStrip
                      level={level}
                      color={level.is_l0 ? 'var(--color-accent)' : 'var(--color-ink-3)'}
                      bucketKeys={edges}
                      activeBucket={probed ? probe.bucket : null}
                      onBucket={(bucket) =>
                        setProbe(probed && probe.bucket === bucket ? null : { label: level.label, bucket })
                      }
                    />
                  ) : rows.length === 0 ? (
                    <div className="lsm-track flex items-center">
                      <span className="relative pl-1 text-xs text-ink-4">
                        {level.sst_count ? 'No visible ranges' : 'empty'}
                      </span>
                    </div>
                  ) : (
                    rows.map((row, i) => (
                      <div key={i} className="lsm-track">
                        {row.map((file) => (
                          <SstBar
                            key={file.sst.view_id}
                            file={file}
                            chart={props}
                            style={{ left: `${file.left}%`, width: `${file.right - file.left}%` }}
                          />
                        ))}
                      </div>
                    ))
                  )}
                </div>
              </div>
              {probed && (
                <BucketSlice
                  level={level}
                  manifestId={manifest_id}
                  segment={segment}
                  start={edges[probe.bucket]}
                  end={edges[probe.bucket + 1]}
                  selected={selected}
                  onSelect={onSelect}
                  onClose={() => setProbe(null)}
                />
              )}
            </Fragment>
          )
        })}
      </div>
    </div>
  )
}

// Allow room for eight monospace characters and a small gap between labels.
const LABEL_WIDTH = 64

/** Keep labels inside the track. Nearby endpoints share one label. */
function RangeGuides({ file }: { file: RangeBar }) {
  const axis = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const el = axis.current!
    const observer = new ResizeObserver(() => setWidth(el.clientWidth))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const { bounds, left, right, level } = file
  const start = Array.from(keyText(bounds.start)).slice(-8).join('')
  const end = Array.from(keyText(bounds.end)).slice(-8).join('')
  const point = bounds.start.hex === bounds.end.hex
  const tone = level.is_l0 ? 'text-accent-high' : 'text-ink-3'
  function center(percent: number, half = LABEL_WIDTH / 2) {
    return Math.max(half, Math.min(width - half, width * percent / 100))
  }
  const a = center(left)
  const b = center(right)
  return (
    <>
      <div aria-hidden="true" className="sticky top-0 z-6 mb-2 h-5 bg-surface-1 text-[11px] text-ink-4 sm:text-xs">
        Key suffix
        <div ref={axis} className={`lsm-guides ${tone}`}>
          {point ? (
            <code style={{ left: a }}>{start}</code>
          ) : b - a < LABEL_WIDTH ? (
            <code style={{ left: center((left + right) / 2, LABEL_WIDTH + 8) }}>
              {start} → {end}
            </code>
          ) : (
            <>
              <code style={{ left: a }}>{start}</code>
              <code style={{ left: b }}>{end}</code>
            </>
          )}
        </div>
      </div>
      <div aria-hidden="true" className={`lsm-guides pointer-events-none ${tone}`}>
        <span style={{ left: `${left}%` }} />
        {!point && <span style={{ left: `${right}%` }} />}
      </div>
    </>
  )
}

function LevelLabel({ label, detail }: { label: string; detail: string }) {
  return (
    <div className="lsm-label text-sm leading-4 font-semibold text-ink-2">
      {label}
      <div className="text-[11px] font-normal text-ink-4 sm:text-xs">{detail}</div>
    </div>
  )
}
