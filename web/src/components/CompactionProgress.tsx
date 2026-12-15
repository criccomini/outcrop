import { useState } from 'react'
import { Link } from 'react-router-dom'
import { outputPath, preciseClock, runProgress, type JobHistory, type OutputSample } from '../lib/compactionTimeline'
import { useDbPath } from '../lib/dbroute'
import { formatBytes } from '../lib/format'

function files(count: number) {
  return `${count} SST${count === 1 ? '' : 's'}`
}

function sampleLabel(sample: OutputSample) {
  const time = sample.at === undefined ? '' : ` · ${preciseClock.format(sample.at)}`
  return `v${sample.version}${time} · ${files(sample.count)} · ${formatBytes(sample.bytes)}`
}

export function OutputSparkline({ samples, window }: {
  samples: OutputSample[]
  window?: { start: number; end: number }
}) {
  const path = outputPath(samples, window)
  if (!path) return null
  const label = `Incremental output at ${sampleLabel(samples[samples.length - 1])}`
  return (
    <svg role="img" aria-label={label} viewBox="0 -12 100 124" preserveAspectRatio="none"
      className="block size-full overflow-visible">
      {!window && <title>{label}</title>}
      <path d={path + 'V112H0Z'} fill="currentColor" opacity={window ? 0.2 : 0.12} />
      <path d={path} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

function SubcompactionBars({ output }: { output: OutputSample }) {
  const max = output.ranges.reduce((max, range) => Math.max(max, range.count), 1)
  return (
    <div className="mt-3 text-xs tabular-nums">
      <div className="mb-1 font-medium text-ink-3">Subcompactions</div>
      {output.manifest !== undefined && (
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1.5 text-[11px] text-ink-4">
          <span className="inline-flex items-center gap-1.5">
            <i className="size-2 rounded-xs bg-accent" />Worker only
          </span>
          <span className="inline-flex items-center gap-1.5" title="Output files referenced by the destination run, including partially visible SSTs">
            <i className="size-2 rounded-xs bg-teal-700" />
            {output.published} of {files(output.count)} in manifest #{output.manifest}
          </span>
        </div>
      )}
      {output.ranges.map(range => (
        <div key={range.index} className="flex items-center gap-2 py-0.5"
          title={output.manifest === undefined ? undefined : `${range.published} of ${files(range.count)} in the destination run`}>
          <span className="min-w-5 font-mono text-[11px] text-ink-4"><span className="sr-only">Subcompaction </span>#{range.index}</span>
          <span className="flex h-2 flex-1 overflow-hidden rounded-xs bg-surface-2" aria-hidden="true">
            <span className="bg-teal-700" style={{ width: 100 * range.published / max + '%' }} />
            <span className="bg-accent" style={{ width: 100 * (range.count - range.published) / max + '%' }} />
          </span>
          <span className="min-w-14 whitespace-nowrap text-right">{files(range.count)}</span>
          <span className="min-w-16 whitespace-nowrap text-right text-ink-4">{formatBytes(range.bytes)}</span>
        </div>
      ))}
    </div>
  )
}

export function ProgressHistory({ row, runVersion }: { row: JobHistory; runVersion?: number }) {
  const dbPath = useDbPath()
  const [version, setVersion] = useState<number>()
  const samples = runProgress(row, runVersion)
  const last = samples.at(-1)
  const hasOutput = samples.some(s => s.count)
  if (!last || (!hasOutput && last.version !== row.version)) return null
  const selected = samples.find(s => s.version === version) ?? last
  const index = samples.indexOf(selected)
  return (
    <section aria-label="Incremental output" className="mt-4"
      onPointerLeave={e => { if (e.pointerType === 'mouse') setVersion(undefined) }}
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setVersion(undefined) }}>
      <div className="flex flex-wrap items-baseline justify-between gap-1">
        <h4 className="text-sm font-semibold">Incremental output</h4>
        <Link className="text-[11px] text-ink-4 hover:text-accent-high" to={dbPath(`/compactions/job/${row.job.id}?version=${selected.version}`)}>
          {selected.at !== undefined && preciseClock.format(selected.at)} <span className="font-mono">v{selected.version}</span>
        </Link>
      </div>
      {hasOutput ? (
        <>
          <div className="mt-1 flex justify-between gap-2 text-xs text-ink-4">
            <span>{selected === last && last.version !== row.version ? 'Last running snapshot' : 'Worker output'}</span>
            <span className="font-medium text-ink-2">{files(selected.count)} · {formatBytes(selected.bytes)}</span>
          </div>
          {samples.length > 1 && <>
            <div className="relative mt-1 h-14 border-b border-ink-7 text-accent has-[:focus-visible]:outline-2">
              <OutputSparkline samples={samples} />
              {selected !== last && <i className="absolute inset-y-0 border-l border-ink-3" style={{ left: 100 * index / (samples.length - 1) + '%' }} />}
              <input type="range" min={0} max={samples.length - 1} value={index}
                aria-label="Inspect incremental output by version" aria-valuetext={sampleLabel(selected)}
                className="absolute inset-0 size-full cursor-crosshair opacity-0"
                onChange={e => {
                  const next = e.target.valueAsNumber
                  setVersion(next >= samples.length - 1 ? undefined : samples[next]?.version)
                }}
                onPointerMove={e => {
                  if (e.pointerType !== 'mouse' || e.buttons) return
                  const rect = e.currentTarget.getBoundingClientRect()
                  if (!rect.width) return
                  const next = Math.max(0, Math.min(samples.length - 1, Math.round((e.clientX - rect.left) / rect.width * (samples.length - 1))))
                  setVersion(next >= samples.length - 1 ? undefined : samples[next].version)
                }} />
            </div>
            <div className="mt-0.5 flex justify-between font-mono text-[10px] text-ink-4">
              <span>v{samples[0].version}</span><span>v{last.version}</span>
            </div>
          </>}
          {!!selected.ranges.length && <SubcompactionBars output={selected} />}
        </>
      ) : <p className="mt-1 text-xs text-ink-4">No worker output reported yet.</p>}
    </section>
  )
}
