import { Link } from 'react-router-dom'
import type { WalDto, WalSstDto } from '../api/types'
import { useDbId, useDbPath } from '../lib/dbroute'
import { formatBytes } from '../lib/format'
import { walAge } from '../lib/wal'
import { Drawer, Row, SectionTitle } from './Details'

const stamp = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  second: '2-digit', fractionalSecondDigits: 3, timeZoneName: 'short',
})

export function WalSstDrawer({ entry, wal, now, onClose }: {
  entry: WalSstDto
  wal: WalDto
  now: number
  onClose: () => void
}) {
  const dbId = useDbId()
  const dbPath = useDbPath()
  const path = dbId.slice(dbId.indexOf(':') + 1)
  const directory = `${path ? path + '/' : ''}wal/`
  const pending = entry.id > wal.replay_after_wal_id
  return (
    <Drawer title="WAL SST" id={`#${entry.id}`} onClose={onClose}>
      <SectionTitle>File</SectionTitle>
      <Row label="Size">
        {formatBytes(entry.size_bytes)}
        {entry.size_bytes >= 1024 && (
          <span className="ml-1.5 inline-block text-xs text-ink-4">({entry.size_bytes.toLocaleString()} bytes)</span>
        )}
      </Row>
      <Row label="Written">
        <time dateTime={entry.last_modified} className="block break-normal">
          {stamp.format(Date.parse(entry.last_modified))}
        </time>
        <span className="block text-xs text-ink-4">{walAge(entry.last_modified, now)}</span>
      </Row>
      <Row label="Location">
        <span className="block font-mono text-xs break-normal wrap-anywhere select-all">
          {directory}<wbr />{String(entry.id).padStart(20, '0')}.sst
        </span>
      </Row>

      <SectionTitle>Status</SectionTitle>
      <Row label="Replay">
        <span className={`inline-block rounded-md px-2 py-0.5 text-xs font-semibold ${
          pending ? 'bg-accent-low text-accent-high' : 'bg-surface-2 text-ink-3'
        }`}>{pending ? 'To replay' : 'In LSM'}</span>
      </Row>
      <Row label="Replay watermark">
        <span className="font-mono">#{wal.replay_after_wal_id}</span>
      </Row>
      <Row label="Manifest">
        <Link className="font-mono text-accent-high hover:underline" to={dbPath(`/manifests/${wal.manifest_id}`)}>
          #{wal.manifest_id}
        </Link>
      </Row>
      <p className="mt-2 text-sm leading-5 text-ink-3">
        {pending ? (
          <>
            {entry.id >= wal.next_wal_sst_id && 'This file is newer than the manifest. '}
            On restart, the writer would replay this file into memory because its ID is above the watermark.
          </>
        ) : (
          <>The LSM already contains these writes. The writer would skip this file on restart. A checkpoint may still need it.</>
        )}
      </p>

      <p className="mt-5 border-t border-ink-7 pt-4 text-xs leading-5 text-ink-4">
        SlateDB’s SST reader exposes block indexes and content statistics only for compacted SSTs.
        After a flush, inspect those files in the{' '}
        <Link className="font-medium text-accent-high hover:underline" to={dbPath('/lsm')}>LSM Tree</Link>.
      </p>
    </Drawer>
  )
}
