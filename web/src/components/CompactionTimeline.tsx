import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  barSteps, compactionTimeline, destination, elapsed, inputs, preciseClock, workerLabel,
  type GroupBy, type JobBar, type JobHistory, type Phase,
} from '../lib/compactionTimeline'
import { formatBytes } from '../lib/format'
import { EstimatedInput, jobOutputs } from './CompactionJobs'
import { OutputSparkline } from './CompactionProgress'
import { SegmentedControl } from './SegmentedControl'

const clock = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})
const labels = { submitted: 'Submitted', scheduled: 'Scheduled', running: 'Running', commit: 'Awaiting commit', failed: 'Failed' }
const color = { submitted: 'bg-ink-4', scheduled: 'bg-ink-6', running: 'bg-accent', commit: 'bg-teal-700', failed: 'bg-rose-600' }
const segmentLabelWidth = 36

interface Actions {
  highlight?: string
  onHighlight: (id?: string) => void
  onOpen: (row: JobHistory, runVersion?: number) => void
}

export function CompactionTimeline({ rows, now, paused, onTogglePause, highlight, onHighlight, onOpen }: Actions & {
  rows: JobHistory[]; now: number; paused: boolean; onTogglePause: () => void
}) {
  const [seconds, setSeconds] = useState(30)
  const [groupBy, setGroupBy] = useState<GroupBy>('segment')
  const byWorker = groupBy === 'worker'
  const [hover, setHover] = useState<{ key: string; button: HTMLButtonElement }>()
  const plot = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const labelMs = byWorker && width ? seconds * 1000 * segmentLabelWidth / width : 0
  const { start, end, hasHistory, lanes } = compactionTimeline(rows, seconds, now, groupBy, labelMs)
  const hoverPresent = !!hover && lanes.some(l => l.bars.some(b => `${b.row.job.id}-${b.intervals[0].version}` === hover.key))
  useEffect(() => {
    if (hover && !hoverPresent) {
      setHover(undefined)
      onHighlight()
    }
  }, [hover, hoverPresent, onHighlight])
  useLayoutEffect(() => {
    const el = plot.current
    if (!el || !byWorker) return
    const measure = () => setWidth(el.clientWidth)
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    measure()
    return () => observer.disconnect()
  }, [byWorker, hasHistory])
  const trackHeight = byWorker ? 38 : 26
  const position = (ms: number) => Math.max(0, Math.min(100, (ms - start) / (end - start) * 100))
  const phases: Phase[] = ['submitted', 'scheduled', 'running', 'commit']
  if (lanes.some(l => l.bars.some(b => b.row.job.status === 'failed'))) phases.push('failed')
  const hasVisibleOutput = (i: JobBar['intervals'][number]) =>
    i.end > Math.max(start, i.start) && i.progress.some(s => s.bytes > 0)
  const hasOutput = lanes.some(l => l.bars.some(b => b.intervals.some(hasVisibleOutput)))
  const ticks = seconds === 10 ? 5 : 6
  const mobileTicks = seconds === 10 ? [0, 2, 5] : [0, 2, 4, 6]
  const wide = byWorker || lanes.some(l => l.label.length > 5)
  const playback = paused ? 'Resume' : 'Pause'

  return (
    <section aria-label="Compaction timeline" className="rounded-lg border border-ink-7/60 bg-surface-1 px-3 py-4 shadow-sm sm:px-5">
      <div className="flex flex-wrap items-center justify-between gap-2 max-[400px]:[&_button]:min-w-8 max-[400px]:[&_button]:px-1.5">
        <h2 className="font-sans! text-sm font-semibold tracking-tight sm:text-base">Compaction timeline</h2>
        <div className="order-last flex items-center gap-2 md:order-none md:ml-auto md:mr-3">
          <span className="text-xs text-ink-4">Group by</span>
          <SegmentedControl<GroupBy> label="Group by" options={['segment', 'worker']} value={groupBy}
            onChange={setGroupBy} format={value => value === 'segment' ? 'Segment' : 'Worker'} />
        </div>
        <div className="flex shrink-0 items-center gap-2 sm:gap-3">
          <SegmentedControl label="Timeline range" options={[10, 30, 60]} value={seconds} onChange={setSeconds} format={n => n === 60 ? '1m' : n + 's'} />
          {(hasHistory || paused) && (
            <button
              type="button" aria-label={playback + ' timeline'} title={playback + ' timeline'}
              onClick={onTogglePause}
              className={`inline-flex size-[34px] cursor-pointer items-center justify-center gap-1.5 rounded-lg border text-xs font-semibold focus-visible:outline-accent sm:w-23 ${
                paused ? 'border-accent/30 bg-accent-low text-accent-high hover:border-accent' : 'border-ink-7 text-ink-3 hover:bg-surface-0'
              }`}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                {paused ? <path d="M4 3a.8.8 0 0 1 1.2-.7l8 5a.8.8 0 0 1 0 1.4l-8 5A.8.8 0 0 1 4 13Z" /> : (
                  <><rect x="3.5" y="2.5" width="3" height="11" rx="1" /><rect x="9.5" y="2.5" width="3" height="11" rx="1" /></>
                )}
              </svg>
              <span className="hidden sm:inline">{playback}</span>
            </button>
          )}
        </div>
      </div>
      {!hasHistory ? (
        <p className="py-6 text-sm text-ink-4">No timed job transitions in the retained versions.</p>
      ) : (
        <>
          <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-ink-4 min-[410px]:text-[11px] sm:gap-x-5 sm:text-xs">
            {phases.map(phase => (
              <span key={phase} className="inline-flex items-center gap-1 sm:gap-1.5">
                <i className={`size-2 rounded-xs sm:size-2.5 ${color[phase]}`} />{labels[phase]}
              </span>
            ))}
            {hasOutput && (
              <span className="inline-flex items-center gap-1 sm:gap-1.5" title="Cumulative output bytes reported by the worker, scaled to each run">
                <svg width="18" height="11" viewBox="0 0 18 11" className="rounded-xs bg-accent" aria-hidden="true">
                  <path d="M1 9h5V6h6V2h5" stroke="white" strokeWidth="1.5" fill="none" />
                </svg>
                Incremental output
              </span>
            )}
            <span className="ml-auto hidden sm:inline">{new Date(end).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>
          </div>
          <div className={`relative mt-4 mr-4 pb-7 sm:mr-5 ${wide ? 'ml-20 sm:ml-28' : 'ml-10 sm:ml-14'}`}>
            {Array.from({ length: ticks + 1 }, (_, i) => (
              <div key={i} className={`absolute top-0 bottom-7 border-l border-ink-7/60 ${mobileTicks.includes(i) ? '' : 'max-sm:hidden'}`} style={{ left: (100 * i / ticks) + '%' }}>
                <span className="absolute top-full mt-1.5 -translate-x-1/2 text-[9px] text-ink-4 sm:text-[11px]">
                  {clock.format(start + (end - start) * i / ticks)}
                </span>
              </div>
            ))}
            <div ref={plot} className="border-t border-ink-7/70">
              {!lanes.length && (
                <div className="relative grid h-24 place-items-center border-b border-ink-7/70 text-center text-xs text-ink-4">
                  <span className="bg-surface-1 px-2">No compactions in the last {seconds} seconds.</span>
                </div>
              )}
              {lanes.map(lane => (
                <div key={lane.id} role="group" aria-label={byWorker && lane.id ? 'Worker ' + lane.id : lane.label}
                  className="relative border-b border-ink-7/70" style={{ height: lane.tracks * trackHeight + 12 }}>
                  <span title={lane.label} className={`absolute top-1/2 right-full mr-1.5 -translate-y-1/2 truncate font-mono text-[11px] font-medium sm:mr-3 sm:text-xs ${wide ? 'max-w-18 sm:max-w-24' : 'max-w-9 sm:max-w-12'}`}>
                    {byWorker ? workerLabel(lane.label) : lane.label}
                  </span>
                  {lane.bars.map(bar => {
                    const { row } = bar
                    const id = row.job.id
                    const key = id + '-' + bar.intervals[0].version
                    const left = position(bar.start)
                    const right = position(bar.end)
                    const intervals = bar.end > start
                      ? bar.intervals.filter(i => i.end > start)
                      : bar.intervals.filter(i => i.end >= start)
                    const run = bar.intervals.filter(i => i.phase === 'running').at(-1)
                    const hitLeft = position(bar.hitStart)
                    const hitRight = position(bar.hitEnd)
                    const show = (button: HTMLButtonElement) => { setHover({ key, button }); onHighlight(id) }
                    const hide = () => { setHover(undefined); onHighlight() }
                    return (
                      <div key={key}>
                        <button
                          aria-label={`Job ${id} · ${row.segment} · ${inputs(row.job)} to ${destination(row.job)} · ${row.job.status}`}
                          aria-describedby={hover?.key === key ? 'compaction-job-tooltip' : undefined}
                          aria-haspopup="dialog"
                          className={`absolute flex min-w-1 cursor-pointer items-center rounded-sm focus-visible:outline-accent ${byWorker ? 'pt-3.5' : ''} ${id === highlight ? 'ring-1 ring-accent' : ''}`}
                          style={{
                            top: 6 + bar.track * trackHeight, height: trackHeight,
                            left: `min(${hitLeft}%, 100% - 4px)`, width: hitRight - hitLeft + '%',
                            paddingLeft: `min(${left - hitLeft}%, ${hitRight - hitLeft}% - 4px)`,
                            paddingRight: `min(${hitRight - right}%, ${hitRight - left}% - 4px)`,
                          }}
                          onClick={() => { hide(); onOpen(row, run?.version) }}
                          onPointerEnter={e => { if (e.pointerType === 'mouse') show(e.currentTarget) }}
                          onPointerLeave={hide} onBlur={hide}
                          onFocus={e => { if (e.target.matches(':focus-visible')) show(e.currentTarget) }}
                          onKeyDown={e => { if (e.key === 'Escape') hide() }}
                        >
                          {byWorker && (
                            <span className="absolute inset-x-0 top-0 truncate px-1 text-center font-mono text-[10px] leading-4 text-ink-3">
                              {row.segment}
                            </span>
                          )}
                          {/* Weight phases by visible duration. Reserve a sliver for subpixel
                              transitions without extending the job or covering the next phase. */}
                          {intervals.map((i, index) => {
                            const sparkline = hasVisibleOutput(i)
                            return (
                              <span key={i.version} className={`relative h-3.5 basis-0 overflow-hidden ${index === 0 ? 'rounded-l-sm' : ''} ${index === intervals.length - 1 ? 'rounded-r-sm' : ''} ${color[i.phase]} ${i.live && !paused && !sparkline ? 'motion-safe:animate-pulse' : ''}`}
                                style={{
                                  flexGrow: right > left ? i.end - Math.max(i.start, start) : 1,
                                  minWidth: `min(2px, ${50 / intervals.length}%)`,
                                }}>
                                {sparkline && (
                                  <span className="absolute inset-px text-white">
                                    <OutputSparkline samples={i.progress} window={{ start: Math.max(start, i.start), end: i.end }} />
                                  </span>
                                )}
                              </span>
                            )
                          })}
                        </button>
                        {hover?.key === key && <JobTooltip bar={bar} button={hover.button} center={(left + right) / 2} />}
                      </div>
                    )
                  })}
                </div>
              ))}
            </div>
          </div>
        </>
      )}
      {paused && (
        <p role="status" className="mt-2 border-t border-ink-7/70 pt-2.5 text-[11px] text-ink-4">
          <span className="font-semibold text-accent-high">Paused at {clock.format(end)}.</span> The Jobs list is live.
        </p>
      )}
    </section>
  )
}

function JobTooltip({ bar, button, center }: { bar: JobBar; button: HTMLButtonElement; center: number }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const card = ref.current!
    const position = () => {
      const rect = button.getBoundingClientRect()
      const above = rect.top - 56 // Leave room for the sticky page header.
      const below = window.innerHeight - rect.bottom
      const offset = above < card.offsetHeight + 6 && below > above ? button.offsetHeight + 6 : -card.offsetHeight - 6
      card.style.top = button.offsetTop + offset + 'px'
    }
    position()
    window.addEventListener('scroll', position, true)
    window.addEventListener('resize', position)
    return () => {
      window.removeEventListener('scroll', position, true)
      window.removeEventListener('resize', position)
    }
  }, [button, bar])

  const { row } = bar
  const { job } = row
  const outputs = jobOutputs(job)
  const steps = barSteps(bar)
  const progress = bar.intervals.filter(i => i.phase === 'running').at(-1)?.progress.at(-1)
  return (
    <div id="compaction-job-tooltip" role="tooltip" ref={ref}
      className="pointer-events-none absolute z-10 w-72 max-w-[110%] rounded-lg bg-ink-1 px-3 py-2 text-[11px] text-white shadow-lg sm:text-xs"
      style={{ left: `clamp(-10%, ${center}% - 9rem, 100% - 18rem)` }}>
      <div className="flex items-baseline gap-2 font-semibold">
        Job <span className="font-mono font-normal break-all text-ink-6">{job.id}</span>
      </div>
      <div className="mt-1 flex items-baseline gap-2 font-semibold">
        <span className="truncate font-mono text-ink-6">{row.segment}</span>
        <span className="shrink-0">{inputs(job)} → {destination(job)}</span>
      </div>
      <div className="mt-2 grid grid-cols-[1fr_auto_auto] items-center gap-x-2 border-t border-white/15 pt-1.5 leading-5 text-ink-7 sm:gap-x-5">
        {steps.map(({ step, interval, hasNext }) => {
          let duration: string | undefined
          if (interval) {
            if (interval.live) {
              duration = interval.end > interval.start ? `${elapsed(interval.end - interval.start)}+` : 'Active'
            } else if (hasNext) {
              duration = interval.end === interval.start ? '<1 ms' : elapsed(interval.end - interval.start)
            }
          }
          return (
            <div key={step.version} className="contents">
              <span className="inline-flex items-center gap-1.5 capitalize">
                <i className={`size-2 rounded-xs ${interval ? color[interval.phase] : 'border border-ink-5'}`} />
                {step.status}
              </span>
              <span className="text-ink-6">{preciseClock.format(step.at)}</span>
              <span className="text-right whitespace-nowrap text-white">{duration}</span>
            </div>
          )
        })}
      </div>
      <div className="mt-1.5 space-y-1 border-t border-white/15 pt-1.5 text-ink-7">
        <div className="flex justify-between"><span>Estimated input</span><EstimatedInput row={row} /></div>
        {!!progress?.count && <div className="flex justify-between">
          <span>Incremental output</span>
          {progress.count} SST{progress.count !== 1 && 's'} · {formatBytes(progress.bytes)}
        </div>}
        {outputs.length > 0 && (job.output_ssts.length > 0 || (!progress?.count && bar.intervals.at(-1)?.live)) && <div className="flex justify-between">
          <span>{job.output_ssts.length ? 'Estimated output' : 'Partial output'}</span>
          {formatBytes(outputs.reduce((sum, o) => sum + o.est_bytes, 0))}
        </div>}
      </div>
    </div>
  )
}
