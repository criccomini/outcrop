import { Fragment, useLayoutEffect, useRef } from 'react'
import { Link } from 'react-router-dom'
import { useWal } from '../api/client'
import type { WalDto, WalSstDto } from '../api/types'
import { useDbId, useDbPath } from '../lib/dbroute'
import { useEscape } from '../lib/escape'
import { formatBytes } from '../lib/format'
import { walAge, walPageStart } from '../lib/wal'

const pageSize = 50
const columns = 'grid grid-cols-[minmax(0,1.3fr)_minmax(5rem,1fr)_minmax(4rem,0.65fr)_1rem] items-center gap-x-1.5 sm:gap-x-4'
const pager = 'cursor-pointer rounded-md border border-ink-7 px-2 py-1.5 enabled:hover:bg-surface-2 disabled:cursor-default disabled:opacity-40 max-[360px]:px-1.5 sm:px-2.5'
const stamp = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  second: '2-digit', fractionalSecondDigits: 3, timeZoneName: 'short',
})

export interface WalPosition {
  anchor?: number
  open?: number
}

export function WalFiles({ wal, now, position, onChange }: {
  wal: WalDto
  now: number
  position: WalPosition
  onChange: (position: WalPosition) => void
}) {
  // The initial response handles most page changes locally. Fetch a new
  // slice only when an older page falls outside that bounded listing.
  const lastFullPage = wal.entries.at(-pageSize)
  const needsPage = wal.entries.length < wal.total_count && position.anchor !== undefined
    && (!lastFullPage || position.anchor < lastFullPage.id)
  const older = useWal(pageSize, { end: position.anchor, enabled: needsPage })
  const listing = needsPage && older.data?.entries.length ? older.data : wal
  const files = listing.entries
  const start = walPageStart(files, position.anchor, pageSize)
  const page = files.slice(start, start + pageSize)
  const offset = listing.offset + start
  const end = offset + page.length
  const selected = page.find((file) => file.id === position.open)
  const list = useRef<HTMLDivElement>(null)
  const expanded = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    expanded.current?.scrollIntoView({ block: 'nearest' })
  }, [selected?.id])
  const close = () => onChange({ anchor: offset ? page[0].id : undefined })
  useEscape(!!selected, close)

  function changePage(anchor?: number) {
    onChange({ anchor })
    list.current?.focus({ preventScroll: true })
    list.current?.scrollIntoView({ block: 'start' })
  }

  if (needsPage && older.isError) {
    return (
      <div className="p-4 text-sm text-ink-4">
        {older.error.message}{' '}
        <button className="cursor-pointer text-accent-high hover:underline" onClick={() => changePage()}>Show latest</button>
      </div>
    )
  }
  return (
    <>
      <div ref={list} tabIndex={-1} className="scroll-mt-14 px-3.5 pb-1 outline-none sm:px-5">
        <div className={`${columns} sticky top-14 z-10 min-h-10 border-b border-ink-7 bg-surface-1 text-xs font-medium text-ink-4`}>
          <span className="flex items-center gap-1.5">WAL ID <Arrow /></span>
          <span>Written</span>
          <span className="text-right">Size</span>
        </div>
        {page.map((file, i) => {
          const { id, last_modified, size_bytes } = file
          const pending = id > wal.replay_after_wal_id
          const split = !pending && i > 0 && page[i - 1].id > wal.replay_after_wal_id
          const open = id === selected?.id
          return (
            <Fragment key={id}>
              {split && (
                <div className="-mt-px flex items-center justify-center gap-3 bg-surface-1 py-1 text-[11px] font-medium text-ink-4">
                  <span className="h-px flex-1 bg-ink-7" />
                  <span className="inline-flex items-center gap-1 text-accent-high"><Arrow up />To replay</span>
                  <span className="h-2.5 w-px bg-ink-7" />
                  <span className="inline-flex items-center gap-1">In LSM<Arrow /></span>
                  <span className="h-px flex-1 bg-ink-7" />
                </div>
              )}
              <div ref={open ? expanded : undefined}
                className="-mx-2 scroll-mt-26 px-2 has-[button:hover]:bg-surface-0 has-[button[aria-expanded=true]]:bg-surface-0">
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => open ? close() : onChange({ anchor: page[0].id, open: id })}
                  className={`${columns} min-h-11 w-full cursor-pointer border-ink-7/60 text-left text-xs sm:min-h-10 sm:text-[13px] ${i < page.length - 1 && !open ? 'border-b' : ''}`}
                >
                  <span className="flex items-center gap-1.5 font-mono font-semibold break-all sm:gap-2">
                    <span className={`h-3.5 w-1 shrink-0 rounded-sm ${pending ? 'bg-accent' : 'bg-ink-5/85'}`} />
                    <span className="sr-only">{pending ? 'To replay' : 'In LSM'}</span>#{id}
                  </span>
                  <time className="text-ink-3" dateTime={last_modified}>{walAge(last_modified, now)}</time>
                  <span className="text-right">{formatBytes(size_bytes)}</span>
                  <svg className={`text-ink-4 ${open ? 'rotate-90' : ''}`} width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                    <path d="m6 3 5 5-5 5" />
                  </svg>
                </button>
                {open && <FileDetails file={file} wal={wal} />}
              </div>
            </Fragment>
          )
        })}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-1 border-t border-ink-7 px-3.5 py-2.5 text-xs text-ink-4 max-[360px]:text-[11px] sm:px-5">
        <span>
          {offset + 1}–{end} of {listing.total_count.toLocaleString()}
          <span className="max-[380px]:hidden">{listing.total_count === 1 ? ' file' : ' files'}</span>
        </span>
        <div className="flex gap-1.5">
          {offset > pageSize && (
            <button type="button" className="cursor-pointer px-1 font-medium text-accent-high hover:underline" onClick={() => changePage()}>Latest</button>
          )}
          <button type="button" className={pager} disabled={!offset}
            onClick={() => changePage(offset <= pageSize ? undefined : files[start - pageSize]?.id ?? listing.newer_id)}>Newer</button>
          <button type="button" className={pager} disabled={end >= listing.total_count}
            onClick={() => changePage(page[page.length - 1].id - 1)}>Older</button>
        </div>
      </div>
    </>
  )
}

function Arrow({ up }: { up?: boolean }) {
  return (
    <svg className={up ? 'rotate-180' : ''} width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 2v12M3 9l5 5 5-5" />
    </svg>
  )
}

function FileDetails({ file, wal }: { file: WalSstDto; wal: WalDto }) {
  const dbId = useDbId()
  const dbPath = useDbPath()
  const path = dbId.slice(dbId.indexOf(':') + 1)
  const location = `${path ? path + '/' : ''}wal/${String(file.id).padStart(20, '0')}.sst`
  const manifest = (
    <Link className="font-medium text-accent-high hover:underline" to={dbPath(`/manifests/${wal.manifest_id}`)}>
      #{wal.manifest_id}
    </Link>
  )
  return (
    <div className="space-y-1 pb-3 pl-3 text-xs leading-5 text-ink-3">
      <p className="text-ink-4">
        <time dateTime={file.last_modified}>{stamp.format(Date.parse(file.last_modified))}</time>
        {' · '}<span className="whitespace-nowrap">{file.size_bytes.toLocaleString()} bytes</span>
      </p>
      {file.id <= wal.replay_after_wal_id ? (
        <p>The LSM contains writes through #{wal.replay_after_wal_id}. A restart would skip this file.</p>
      ) : file.id >= wal.next_wal_sst_id ? (
        <p>This file is newer than manifest {manifest}. A restart would replay it.</p>
      ) : (
        <p>Manifest {manifest} records writes through #{wal.replay_after_wal_id} in the LSM. A restart would replay this file.</p>
      )}
      <p className="font-mono text-[11px] break-all text-ink-4 select-all">{location}</p>
    </div>
  )
}
