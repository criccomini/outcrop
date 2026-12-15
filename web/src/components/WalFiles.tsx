import { Fragment, useRef, useState } from 'react'
import { useWal } from '../api/client'
import type { WalDto, WalSstDto } from '../api/types'
import { formatBytes } from '../lib/format'
import { walAge, walPageStart } from '../lib/wal'

const pageSize = 50
const columns = 'grid grid-cols-[minmax(0,1.3fr)_minmax(5rem,1fr)_minmax(4rem,0.65fr)_1rem] items-center gap-x-1.5 sm:gap-x-4'
const pager = 'cursor-pointer rounded-md border border-ink-7 px-2 py-1.5 enabled:hover:bg-surface-2 disabled:cursor-default disabled:opacity-40 max-[360px]:px-1.5 sm:px-2.5'

export function WalFiles({ wal, now, selectedId, onSelect }: {
  wal: WalDto
  now: number
  selectedId?: number
  onSelect: (file?: WalSstDto) => void
}) {
  const [anchor, setAnchor] = useState<number>()
  // The initial response handles most page changes locally. Fetch a new
  // slice only when an older page falls outside that bounded listing.
  const lastFullPage = wal.entries.at(-pageSize)
  const needsPage = wal.entries.length < wal.total_count && anchor !== undefined
    && (!lastFullPage || anchor < lastFullPage.id)
  const older = useWal(pageSize, { end: anchor, enabled: needsPage })
  const listing = needsPage && older.data?.entries.length ? older.data : wal
  const files = listing.entries
  const start = walPageStart(files, anchor, pageSize)
  const page = files.slice(start, start + pageSize)
  const offset = listing.offset + start
  const end = offset + page.length
  const list = useRef<HTMLDivElement>(null)

  function changePage(id?: number) {
    setAnchor(id)
    onSelect()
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
          const open = id === selectedId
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
              <div className={`-mx-2 px-2 ${open ? 'bg-accent-low/60' : 'hover:bg-surface-0'}`}>
                <button
                  type="button"
                  aria-haspopup="dialog"
                  aria-expanded={open}
                  onClick={() => onSelect(open ? undefined : file)}
                  className={`${columns} min-h-11 w-full cursor-pointer border-ink-7/60 text-left text-xs sm:min-h-10 sm:text-[13px] ${i < page.length - 1 ? 'border-b' : ''}`}
                >
                  <span className="flex items-center gap-1.5 font-mono font-semibold break-all sm:gap-2">
                    <span className={`h-3.5 w-1 shrink-0 rounded-sm ${pending ? 'bg-accent' : 'bg-ink-5/85'}`} />
                    <span className="sr-only">{pending ? 'To replay' : 'In LSM'}</span>#{id}
                  </span>
                  <time className="text-ink-3" dateTime={last_modified}>{walAge(last_modified, now)}</time>
                  <span className="text-right">{formatBytes(size_bytes)}</span>
                  <svg className={open ? 'text-accent-high' : 'text-ink-4'} width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                    <path d="m6 3 5 5-5 5" />
                  </svg>
                </button>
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
