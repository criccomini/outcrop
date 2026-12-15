import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  compactionTimeline, destination, elapsed, inputs, preciseClock, workerGroup,
  type JobBar, type JobHistory, type Phase, type WorkerRun,
} from '../lib/compactionTimeline'
import { ESCAPE_SOFT, useEscape } from '../lib/escape'
import { formatBytes } from '../lib/format'
import { EstimatedInput, jobOutputs } from './CompactionJobs'
import { SegmentedControl } from './SegmentedControl'

const clock = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})
const labels = { submitted: 'Submitted', scheduled: 'Scheduled', running: 'Running', commit: 'Awaiting commit', failed: 'Failed' }
const color = { submitted: 'bg-ink-4', scheduled: 'bg-ink-6', running: 'bg-accent', commit: 'bg-teal-700', failed: 'bg-rose-600' }
const grid = 'grid grid-cols-[2rem_3.75rem_3.25rem_minmax(0,1fr)] items-center gap-x-1.5 max-sm:pr-7 sm:grid-cols-[5rem_6rem_5rem_minmax(0,1fr)] sm:gap-x-3'

interface Actions {
  highlight?: string
  onHighlight: (id?: string) => void
  onOpen: (row: JobHistory) => void
}

export function CompactionTimeline({ rows, now, paused, onTogglePause, ...actions }: Actions & {
  rows: JobHistory[]; now: number; paused: boolean; onTogglePause: () => void
}) {
  const [seconds, setSeconds] = useState(30)
  const [selected, setSelected] = useState<number>()
  const [hover, setHover] = useState<{ key: string; button: HTMLButtonElement }>()
  const { start, end, hasHistory, lanes, runs, times } = compactionTimeline(rows, seconds, now)
  const at = times.find(time => time === selected)
  // Once a selection leaves the window, widening the range shouldn't revive it.
  useEffect(() => {
    if (selected !== undefined && at === undefined) setSelected(undefined)
  }, [selected, at])
  useEscape(at !== undefined, () => setSelected(undefined), ESCAPE_SOFT)
  const position = (ms: number) => Math.max(0, Math.min(100, (ms - start) / (end - start) * 100))
  const phases: Phase[] = ['submitted', 'scheduled', 'running', 'commit']
  if (lanes.some(l => l.bars.some(b => b.row.job.status === 'failed'))) phases.push('failed')
  const ticks = seconds === 10 ? 5 : 6
  const mobileTicks = seconds === 10 ? [0, 2, 5] : [0, 2, 4, 6]
  const wide = lanes.some(l => l.label.length > 5)
  const playback = paused ? 'Resume' : 'Pause'

  return (
    <section aria-label="Compaction timeline" className="rounded-lg border border-ink-7/60 bg-surface-1 px-3 py-4 shadow-sm sm:px-5">
      <div className="flex items-center justify-between gap-2 max-[400px]:[&_button]:min-w-8 max-[400px]:[&_button]:px-1.5">
        <h2 className="font-sans! text-sm font-semibold tracking-tight sm:text-base">Compaction timeline</h2>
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
            <span className="ml-auto hidden sm:inline">{new Date(end).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>
          </div>
          <div className={`relative mt-4 mr-4 pt-7 pb-7 sm:mr-5 ${wide ? 'ml-16 sm:ml-28' : 'ml-10 sm:ml-14'}`}>
            {Array.from({ length: ticks + 1 }, (_, i) => (
              <div key={i} className={`absolute inset-y-7 border-l border-ink-7/60 ${mobileTicks.includes(i) ? '' : 'max-sm:hidden'}`} style={{ left: (100 * i / ticks) + '%' }}>
                <span className="absolute top-full mt-1.5 -translate-x-1/2 text-[9px] text-ink-4 sm:text-[11px]">
                  {clock.format(start + (end - start) * i / ticks)}
                </span>
              </div>
            ))}
            {at !== undefined && (
              <>
                <div className="pointer-events-none absolute top-6 bottom-7 border-l border-dashed border-accent before:absolute before:-top-0.5 before:-left-[3.5px] before:size-1.5 before:rounded-full before:bg-accent"
                  style={{ left: position(at) + '%' }} />
                <div className="absolute top-0 rounded-md bg-accent-low/70 px-1.5 py-1 font-mono text-[10px] leading-3.5 font-semibold text-accent-high sm:text-[11px]"
                  style={{ left: `clamp(-12px, ${position(at)}% - 46px, 100% - 84px)` }}>{preciseClock.format(at)}</div>
              </>
            )}
            <div className="border-t border-ink-7/70">
              {!lanes.length && (
                <div className="relative grid h-24 place-items-center border-b border-ink-7/70 text-center text-xs text-ink-4">
                  <span className="bg-surface-1 px-2">No compactions in the last {seconds} seconds.</span>
                </div>
              )}
              {lanes.map(lane => (
                <div key={lane.id} className="relative border-b border-ink-7/70" style={{ height: lane.tracks * 26 + 12 }}>
                  <span title={lane.label} className={`absolute top-1/2 right-full mr-1.5 -translate-y-1/2 truncate font-mono text-[11px] font-medium sm:mr-3 sm:text-xs ${wide ? 'max-w-14 sm:max-w-24' : 'max-w-9 sm:max-w-12'}`}>
                    {lane.label}
                  </span>
                  {lane.bars.map(bar => {
                    const { row } = bar
                    const id = row.job.id
                    const key = id + '-' + bar.start
                    const left = position(bar.start)
                    const right = position(bar.end)
                    const intervals = bar.intervals.filter(i => i.end >= start)
                    const run = intervals.filter(i => i.phase === 'running').at(-1)
                    const pressed = run && at === run.start
                    const show = (button: HTMLButtonElement) => { setHover({ key, button }); actions.onHighlight(id) }
                    const hide = () => { setHover(undefined); actions.onHighlight() }
                    return (
                      <div key={key}>
                        <button
                          aria-label={`Job ${id} · ${row.segment} · ${inputs(row.job)} to ${destination(row.job)} · ${row.job.status}`}
                          aria-describedby={hover?.key === key ? 'compaction-job-tooltip' : undefined}
                          aria-pressed={pressed}
                          aria-haspopup={run ? undefined : 'dialog'}
                          className={`absolute flex h-[26px] min-w-1 cursor-pointer items-center rounded-sm focus-visible:outline-accent ${id === actions.highlight ? 'ring-1 ring-accent' : ''}`}
                          style={{ top: 6 + bar.track * 26, left: `min(${left}%, 100% - 4px)`, width: right - left + '%' }}
                          onClick={() => {
                            hide()
                            if (run) setSelected(pressed ? undefined : run.start)
                            else actions.onOpen(row)
                          }}
                          onPointerEnter={e => { if (e.pointerType === 'mouse') show(e.currentTarget) }}
                          onPointerLeave={hide} onBlur={hide}
                          onFocus={e => { if (e.target.matches(':focus-visible')) show(e.currentTarget) }}
                          onKeyDown={e => { if (e.key === 'Escape') hide() }}
                        >
                          {/* Weight phases by visible duration. Reserve a sliver for subpixel
                              transitions without extending the job or covering the next phase. */}
                          {intervals.map(i => (
                            <span key={i.version} className={`h-3.5 basis-0 first:rounded-l-sm last:rounded-r-sm ${color[i.phase]}`}
                              style={{
                                flexGrow: right > left ? i.end - Math.max(i.start, start) : 1,
                                minWidth: `min(2px, ${50 / intervals.length}%)`,
                              }} />
                          ))}
                        </button>
                        {hover?.key === key && <JobTooltip bar={bar} button={hover.button} center={(left + right) / 2} />}
                      </div>
                    )
                  })}
                </div>
              ))}
            </div>
          </div>
          {at !== undefined && (
            <WorkerTimes {...actions} times={times} at={at} runs={runs} onSelect={setSelected} />
          )}
          {paused && (
            <p role="status" className="mt-2 border-t border-ink-7/70 pt-2.5 text-[11px] text-ink-4">
              <span className="font-semibold text-accent-high">Paused at {clock.format(end)}.</span> The Jobs list is live.
            </p>
          )}
        </>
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
  const steps = row.steps.filter(s => s.at !== undefined && s.at >= bar.start && s.at <= bar.end)
  return (
    <div id="compaction-job-tooltip" role="tooltip" ref={ref}
      className="pointer-events-none absolute z-10 w-72 max-w-[110%] rounded-lg bg-ink-1 px-3 py-2 text-[11px] text-white shadow-lg sm:text-xs"
      style={{ left: `clamp(-10%, ${center}% - 9rem, 100% - 18rem)` }}>
      <div className="flex items-baseline gap-2 font-semibold">
        Job <span className="font-mono font-normal break-all text-ink-6">{job.id}</span>
      </div>
      <div className="mt-1 font-semibold">{inputs(job)} → {destination(job)}</div>
      <div className="mt-2 grid grid-cols-[1fr_auto_auto] items-center gap-x-2 border-t border-white/15 pt-1.5 leading-5 text-ink-7 sm:gap-x-5">
        {steps.map((step, index) => {
          const interval = bar.intervals.find(i => i.version === step.version)
          const next = steps[index + 1]
          const timed = interval && (interval.live || (next && !next.gap))
          return (
            <div key={step.version} className="contents">
              <span className="inline-flex items-center gap-1.5 capitalize">
                <i className={`size-2 rounded-xs ${interval ? color[interval.phase] : 'border border-ink-5'}`} />
                {step.status}
              </span>
              <span className="text-ink-6">{preciseClock.format(step.at)}</span>
              <span className="text-right whitespace-nowrap text-white">
                {timed && (interval.end === interval.start ? '<1 ms' : elapsed(interval.end - interval.start))}
              </span>
            </div>
          )
        })}
      </div>
      <div className="mt-1.5 space-y-1 border-t border-white/15 pt-1.5 text-ink-7">
        <div className="flex justify-between"><span>Estimated input</span><EstimatedInput row={row} /></div>
        {outputs.length > 0 && <div className="flex justify-between">
          <span>{job.output_ssts.length ? 'Estimated output' : 'Partial output'}</span>
          {formatBytes(outputs.reduce((sum, o) => sum + o.est_bytes, 0))}
        </div>}
      </div>
    </div>
  )
}

function WorkerTimes({ runs, times, at, onSelect, onOpen, onHighlight, highlight }: Actions & {
  runs: WorkerRun[]; times: number[]; at: number; onSelect: (time?: number) => void
}) {
  const { group, start, width } = workerGroup(runs, at)
  const index = times.indexOf(at)
  const ticks = [0, 1, 2, 3, 4, 5]
  return (
    <div className="border-t border-ink-7 pt-3.5">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="font-sans! text-sm font-semibold tracking-tight">Worker time</h3>
          <p className="mt-0.5 text-[11px] text-ink-4 sm:text-xs">
            {group.length} {group.length === 1 ? 'job' : 'jobs'} running at {preciseClock.format(at)}
          </p>
        </div>
        <div className="flex shrink-0 divide-x divide-ink-7 rounded-md border border-ink-7 text-ink-3">
          {[-1, 1].map(dir => (
            <button key={dir} aria-label={dir === -1 ? 'Previous start time' : 'Next start time'}
              className="grid size-8 cursor-pointer place-items-center enabled:hover:bg-surface-0 disabled:cursor-default disabled:opacity-35"
              disabled={times[index + dir] === undefined} onClick={() => onSelect(times[index + dir])}>
              <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d={dir === -1 ? 'm12 5-5 5 5 5' : 'm8 5 5 5-5 5'} />
              </svg>
            </button>
          ))}
          <button type="button" aria-label="Clear worker time selection" title="Clear selection"
            className="grid size-8 cursor-pointer place-items-center hover:bg-surface-0"
            onClick={() => onSelect()}>
            <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
              <path d="m5 5 10 10M15 5 5 15" />
            </svg>
          </button>
        </div>
      </div>
      <div className={`${grid} mt-3 h-6 text-[10px] text-ink-4 sm:text-[11px]`}>
        <span>Seg<span className="hidden sm:inline">ment</span></span><span>Output</span><span className="pr-1 text-right">Queued</span>
        <div className="relative h-full">
          {ticks.map(i => <span key={i} className={`absolute top-1 whitespace-nowrap first:translate-x-0 last:-translate-x-full -translate-x-1/2 ${i > 0 && i < 5 ? 'max-sm:hidden' : ''}`}
            style={{ left: i * 20 + '%' }}>{i === 0 ? '0' : elapsed(width * i / 5)}</span>)}
        </div>
      </div>
      {group.map(r => {
        const row = r.row
        const right = (r.end - start) * 100 / width
        return (
          <button key={row.job.id + '-' + r.start} aria-haspopup="dialog" onClick={() => onOpen(row)}
            onPointerEnter={e => { if (e.pointerType === 'mouse') onHighlight(row.job.id) }} onPointerLeave={() => onHighlight()}
            className={`${grid} h-8 w-full cursor-pointer rounded text-left text-[10px] hover:bg-surface-0 focus-visible:outline-accent sm:text-xs ${highlight === row.job.id ? 'bg-surface-0' : ''}`}>
            <span title={row.segment} className="truncate font-mono">{row.segment}</span>
            <span className="truncate font-mono" title={destination(row.job)}>{destination(row.job)}</span>
            <span className="pr-1 text-right text-ink-4">{r.queued !== undefined ? elapsed(r.queued) : '—'}</span>
            <span className="relative h-full">
              {ticks.map(i => <i key={i} className={`absolute inset-y-0 border-l border-ink-7/60 ${i > 0 && i < 5 ? 'max-sm:hidden' : ''}`} style={{ left: i * 20 + '%' }} />)}
              <span className="absolute top-2.5 h-3 min-w-[2px] rounded-r-sm bg-accent"
                style={{ left: (r.start - start) * 100 / width + '%', width: (r.end - r.start) * 100 / width + '%' }} />
              <span className="absolute top-1/2 -translate-y-1/2 px-1 font-semibold whitespace-nowrap text-accent-high"
                style={{ left: right + '%' }}>{elapsed(r.end - r.start)}</span>
            </span>
          </button>
        )
      })}
    </div>
  )
}
