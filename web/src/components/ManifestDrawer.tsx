import { useState } from 'react'
import { Link } from 'react-router-dom'
import { useManifestDiff } from '../api/client'
import type { ManifestDiffDto, SstViewDto } from '../api/types'
import { dbLabel, useDbPath } from '../lib/dbroute'
import { formatBytes, formatTime } from '../lib/format'
import { metrics, signedChange, sizeMetrics, type HistoryRow } from '../lib/manifestHistory'
import { formatEffectiveRange, keyText } from '../lib/range'
import { Drawer } from './Details'
import { ChangeBadge } from './ManifestChanges'
import { NavIcon } from './NavIcon'

const date = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
const clock = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, timeZoneName: 'short',
})
const fields = {
  l0_count: 'L0 SSTs', sorted_run_count: 'Sorted runs', sst_count: 'SSTs',
  checkpoint_count: 'Checkpoints', writer_epoch: 'Writer epoch', compactor_epoch: 'Compactor epoch',
}
const link = 'inline-flex min-h-10 items-center justify-center gap-2 rounded-md border border-ink-7 bg-surface-1 px-2 py-1.5 text-[13px] font-medium text-ink-2 shadow-sm transition-colors hover:border-accent/50 hover:bg-accent-low/30 hover:text-accent-high focus-visible:outline-accent max-[360px]:gap-1.5 max-[360px]:text-xs sm:min-h-9'

function Delta({ value, bytes = false }: { value: number; bytes?: boolean }) {
  if (!value) return null
  return (
    <span className={`inline-flex rounded px-1.5 py-0.5 text-[11px] leading-4 font-semibold whitespace-nowrap ${
      value > 0 ? 'bg-emerald-50 text-emerald-800' : 'bg-rose-50 text-rose-800'
    }`}>{signedChange(value, bytes)}</span>
  )
}

function ManifestHeading({ row }: { row: HistoryRow }) {
  const { kind, version } = row
  return (
    <div className="flex min-h-8 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 max-[380px]:gap-x-2">
      <h3 className="font-sans! text-lg font-semibold tracking-tight max-[380px]:text-base">
        Manifest <span className="font-mono break-all text-accent-high">#{version.id}</span>
      </h3>
      {kind !== 'other' && <ChangeBadge kind={kind} labeled />}
    </div>
  )
}

export function ManifestDrawer({ row, onClose }: { row: HistoryRow; onClose: () => void }) {
  const dbPath = useDbPath()
  const { version, previous } = row
  const written = version.last_modified ? new Date(version.last_modified) : undefined
  return (
    <Drawer title="Manifest" id={`#${version.id}`} heading={<ManifestHeading row={row} />} onClose={onClose}>
      {written && (
        <time dateTime={version.last_modified} className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-ink-4 tabular-nums">
          <span>{date.format(written)}</span>
          <span className="text-ink-5" aria-hidden="true">·</span>
          <span>{clock.format(written)}</span>
        </time>
      )}
      <div className="mt-4 grid grid-cols-2 gap-2">
        <Link className={link} to={dbPath(`/manifests/${version.id}`)}>
          <NavIcon name="files" /> Full manifest
        </Link>
        <Link className={link} to={dbPath(`/lsm?manifest_id=${version.id}`)}>
          <NavIcon name="layers" /> LSM tree
        </Link>
      </div>
      <dl className="my-4 grid grid-cols-2 gap-x-3 gap-y-3 border-y border-ink-7 py-4 tabular-nums">
        {sizeMetrics.map(key => (
          <div key={key}>
            <dt className="text-xs text-ink-4">{metrics[key]}</dt>
            <dd className="mt-0.5">
              <div className="flex flex-wrap items-center gap-x-2 text-base font-semibold text-ink-1">
                {formatBytes(version[key])}
                {previous && <Delta value={version[key] - previous[key]} bytes />}
              </div>
              <span className="text-xs text-ink-4">{version[key].toLocaleString()} bytes</span>
            </dd>
          </div>
        ))}
        {(Object.keys(fields) as (keyof typeof fields)[]).map(key => (
          <div key={key}>
            <dt className="text-xs text-ink-4">{fields[key]}</dt>
            <dd className="mt-0.5 flex flex-wrap items-center gap-x-2 text-base font-semibold text-ink-1">
              {version[key].toLocaleString()}
              {previous && <Delta value={version[key] - previous[key]} />}
            </dd>
          </div>
        ))}
      </dl>
      {previous ? (
        <>
          <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
            <h4 className="text-sm font-semibold text-ink-1">
              Changes since <Link className="font-mono hover:underline" to={dbPath(`/manifests/${previous.id}`)}>#{previous.id}</Link>
            </h4>
            {version.id !== previous.id + 1 && <span className="text-xs text-ink-4">Previous retained version</span>}
          </div>
          {row.kind !== 'other' && <p className="mt-1 text-[13px] leading-5 wrap-anywhere text-ink-3">{row.title}</p>}
          <ManifestChangesSince from={previous.id} to={version.id} />
        </>
      ) : (
        <p className="text-sm text-ink-4">This is the oldest retained manifest.</p>
      )}
    </Drawer>
  )
}

function ManifestChangesSince({ from, to }: { from: number; to: number }) {
  const query = useManifestDiff(from, to)
  if (query.isPending) return <p className="mt-3 text-sm text-ink-4">Loading changes…</p>
  if (query.isError) {
    return <p className="mt-3 text-sm text-ink-4">
      {query.error.status === 404 ? 'One of these versions is no longer available.' : query.error.message}
    </p>
  }
  const d = query.data
  const added = items(d, 'added')
  const removed = items(d, 'removed')
  const updates = d.checkpoints_changed.flatMap(c => {
    const [a, b] = c.manifest_id
    const [before, after] = c.expire_time
    return [
      ...(a === b ? [] : [{ field: `Checkpoint ${c.id}`, a: `#${a}`, b: `#${b}` }]),
      ...(before === after ? [] : [{
        field: `Expiry of ${c.id}`, a: before ? formatTime(before) : 'None', b: after ? formatTime(after) : 'None',
      }]),
    ]
  }).concat(d.scalars)
  return (
    <div className="mt-3 space-y-3">
      {added.length > 0 && <ChangeList added entries={added} />}
      {removed.length > 0 && <ChangeList added={false} entries={removed} />}
      {updates.length > 0 && (
        <div>
          <h4 className="mb-1 text-xs font-semibold text-ink-3">Updated fields</h4>
          {updates.map(({ field, a, b }) => (
            <div key={field} className="border-t border-ink-7/60 py-2 font-mono text-xs leading-5 wrap-anywhere">
              <div className="text-ink-4">{field}</div>
              <span className="text-rose-800">{a}</span>
              <span className="mx-2 text-ink-4">→</span>
              <span className="text-emerald-800">{b}</span>
            </div>
          ))}
        </div>
      )}
      {!added.length && !removed.length && !updates.length && <p className="text-sm text-ink-4">No visible changes.</p>}
    </div>
  )
}

interface ChangeItem {
  name: string
  value?: string
  note?: string
  sst?: SstViewDto
}

function sstItem(level: string, sst: SstViewDto): ChangeItem {
  return { name: level, value: formatBytes(sst.est_bytes), sst }
}

// A changed run can add and remove files simultaneously, even if its
// total count stays fixed. Use the structural diff for both lists.
function items(d: ManifestDiffDto, direction: 'added' | 'removed'): ChangeItem[] {
  return [
    ...d[`l0_${direction}`].map(s => sstItem('L0', s)),
    ...d[`runs_${direction}`].map(r => ({
      name: `SR ${r.id}`, value: `${r.sst_count} SST${r.sst_count === 1 ? '' : 's'} · ${formatBytes(r.est_bytes)}`,
    })),
    ...d.runs_changed.flatMap(r => r[`ssts_${direction}`].map(s => sstItem(`SR ${r.id}`, s))),
    ...d[`checkpoints_${direction}`].map(c => ({
      name: c.name || 'Checkpoint', value: `Manifest #${c.manifest_id}`, note: c.id,
    })),
    ...d[`segments_${direction}`].map(s => ({ name: `Segment ${keyText(s)}` })),
    ...d[`external_dbs_${direction}`].map(db => ({
      name: `Clone parent ${dbLabel(db.path)}`, note: db.source_checkpoint_id,
    })),
  ]
}

function ChangeList({ added, entries }: { added: boolean; entries: ChangeItem[] }) {
  const [expanded, setExpanded] = useState(false)
  const limit = 5
  return (
    <section className={`rounded-lg border px-3 py-2.5 ${
      added ? 'border-emerald-200 bg-emerald-50/70 text-emerald-800' : 'border-rose-200 bg-rose-50/70 text-rose-800'
    }`}>
      <h4 className="flex items-center gap-1.5 text-xs font-semibold">
        <span aria-hidden="true" className="text-base leading-none">{added ? '+' : '−'}</span>
        {added ? 'Added' : 'Removed'} · {entries.length.toLocaleString()}
      </h4>
      <ul className="mt-1 divide-y divide-current/10">
        {(expanded ? entries : entries.slice(0, limit)).map(({ name, value, note, sst }, i) => (
          <li key={i} className="py-1.5 text-xs leading-4 wrap-anywhere last:pb-0">
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
              <span className="font-mono font-semibold">
                {name}{sst && <> · <span className="select-all">{sst.ulid}</span></>}
              </span>
              <span className="tabular-nums">{value}</span>
            </div>
            {(sst || note) && (
              <div className="mt-1 font-mono text-[11px] text-ink-3">
                {sst ? formatEffectiveRange(sst) : note}
                {sst && sst.view_id !== sst.ulid && <div>View <span className="select-all">{sst.view_id}</span></div>}
              </div>
            )}
          </li>
        ))}
      </ul>
      {entries.length > limit && (
        <button className="mt-2 cursor-pointer text-xs font-semibold hover:underline" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Show fewer' : `Show ${entries.length - limit} more`}
        </button>
      )}
    </section>
  )
}
