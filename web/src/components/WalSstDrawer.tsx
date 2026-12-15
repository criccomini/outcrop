import { useDbId } from '../lib/dbroute'
import type { WalDto } from '../api/types'
import { Drawer, Row, SectionTitle } from './Details'
import { formatBytes, formatRelative, formatTime } from '../lib/format'

export function WalSstDrawer({
  entry,
  replayAfterWalId,
  onClose,
}: {
  entry: WalDto['entries'][number]
  replayAfterWalId: number
  onClose: () => void
}) {
  const dbId = useDbId()
  const dbPath = dbId.slice(dbId.indexOf(':') + 1)
  const location = `${dbPath ? dbPath + '/' : ''}wal/${String(entry.id).padStart(20, '0')}.sst`
  const unreplayed = entry.id > replayAfterWalId
  return (
    <Drawer title="WAL SST" id={`#${entry.id}`} onClose={onClose}>
      <div className="mt-2">
        <SectionTitle>File</SectionTitle>
        <Row label="Size">{formatBytes(entry.size_bytes)}</Row>
        <Row label="Written">
          {formatTime(entry.last_modified)} ({formatRelative(entry.last_modified)})
        </Row>
        <Row label="Location">
          <span className="font-mono text-xs">{location}</span>
        </Row>

        <SectionTitle>Status</SectionTitle>
        <Row label="Replay">
          {unreplayed ? (
            <span className="font-medium text-ink-1">
              un-replayed — re-read into memtables on writer restart
            </span>
          ) : (
            <span>replayed into L0; awaiting garbage collection</span>
          )}
        </Row>
        <Row label="Replay watermark">#{replayAfterWalId}</Row>

        <p className="mt-5 text-xs text-ink-5">
          WAL SSTs share the on-disk format with compacted SSTs, but
          slatedb's public SST reader only opens compacted files, so the
          block index and content stats aren't available here. Once this
          data is flushed to L0, drill into the resulting SST on the LSM
          Tree page.
        </p>
      </div>
    </Drawer>
  )
}
