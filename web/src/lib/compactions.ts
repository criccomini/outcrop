import type { CompactionDto, OutputSstDto, VersionedCompactionsDto } from '../api/types'

function uniqueFiles(seen: Set<string>, files: OutputSstDto[]) {
  return files.filter(file => {
    if (seen.has(file.ulid)) return false
    seen.add(file.ulid)
    return true
  })
}

export function jobOutputs(job: CompactionDto) {
  const seen = new Set<string>()
  return job.output_ssts.length
    ? uniqueFiles(seen, job.output_ssts)
    : job.subcompactions?.flatMap(s => uniqueFiles(seen, s.output_ssts)) ?? []
}

// Each heartbeat replaces the previous cumulative output. File sizes are
// estimates of physical output, never a fraction of the input processed.
export function workerOutput(job: CompactionDto) {
  const seen = new Set<string>()
  const published = new Set(job.publication?.sst_ulids)
  const ranges = (job.subcompactions ?? []).map(sub => {
    const files = uniqueFiles(seen, sub.output_ssts)
    return {
      index: sub.index,
      count: files.length,
      bytes: files.reduce((n, file) => n + file.est_bytes, 0),
      published: files.filter(file => published.has(file.ulid)).length,
    }
  })
  return {
    ranges,
    count: seen.size,
    bytes: ranges.reduce((n, range) => n + range.bytes, 0),
    manifest: job.publication?.manifest_id,
    published: ranges.reduce((n, range) => n + range.published, 0),
  }
}

export function parseCompactionVersion(raw: string | null): number | undefined {
  if (raw === null || !/^\d+$/.test(raw)) return undefined
  const version = Number(raw)
  return Number.isSafeInteger(version) ? version : undefined
}

// React Query reserves undefined for queries that have not resolved.
export function findCompactionVersion(list: VersionedCompactionsDto[], id: number) {
  return list.find((v) => v.id === id) ?? null
}
