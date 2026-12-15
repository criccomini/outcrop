import { keepPreviousData, useQueries, useQuery } from '@tanstack/react-query'
import type { QueryClient } from '@tanstack/react-query'
import { findCompactionVersion } from '../lib/compactions'
import { useDbId } from '../lib/dbroute'
import type {
  ActivityDto,
  CheckpointStatusDto,
  CompactionDto,
  CompactionInputDto,
  CompactorStateDto,
  DbsDto,
  ExternalDbDto,
  GarbageDto,
  GcEventsDto,
  LevelSliceDto,
  LsmSummaryDto,
  ManifestDiffDto,
  ManifestDto,
  ManifestIdDto,
  ManifestSummaryDto,
  OverviewDto,
  SearchDto,
  SstDetailDto,
  VersionedCompactionsDto,
  WalDto,
} from './types'

declare global {
  interface Window {
    /** Injected into index.html by `serve --ui-only --api-url …`. */
    OUTCROP_API_BASE?: string
  }
}

/** Remote API origin in ui-only deployments; same-origin ('') otherwise. */
const API_BASE = window.OUTCROP_API_BASE ?? ''

export class ApiRequestError extends Error {
  status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(API_BASE + url)
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`
    try {
      const body = await res.json()
      if (body.error) message = body.error
    } catch {
      // not JSON; keep the status line
    }
    throw new ApiRequestError(res.status, message)
  }
  return res.json()
}

function api(db: string): string {
  return `/api/dbs/${encodeURIComponent(db)}`
}

export function useDbs() {
  return useQuery<DbsDto, ApiRequestError>({
    queryKey: ['dbs'],
    queryFn: () => fetchJson('/api/dbs'),
    meta: { live: true },
  })
}

/** Search the snapshot already on screen, even if a newer manifest exists. */
export function fetchSearch(client: QueryClient, db: string, q: string): Promise<SearchDto> {
  const qs = new URLSearchParams({ q })
  const summary = client.getQueriesData<LsmSummaryDto>({
    queryKey: [db, 'lsm-summary'],
    type: 'active',
  })[0]?.[1]
  if (summary) {
    qs.set('manifest_id', String(summary.manifest_id))
    if (summary.segment !== undefined) qs.set('segment', String(summary.segment))
  }
  return fetchJson(`${api(db)}/search?${qs}`)
}

/** Request a discovery rescan and use the server's shared result. */
export async function rescanDbs(queryClient: QueryClient): Promise<void> {
  const fresh = await fetchJson<DbsDto>('/api/dbs?rescan=1')
  queryClient.setQueryData(['dbs'], fresh)
}

export function useOverview(dbId?: string) {
  const db = useDbId(dbId)
  return useQuery<OverviewDto, ApiRequestError>({
    queryKey: [db, 'overview'],
    queryFn: () => fetchJson(`${api(db)}/overview`),
    meta: { live: true },
    enabled: db !== '',
  })
}

/**
 * Summary-first LSM view as of `manifestId` (live latest when undefined),
 * scoped to one segment (undefined = root, or the server's auto-pick for
 * segmented DBs with an empty root). Per-level aggregates plus a coverage
 * histogram; per-SST detail rides along only for small levels, so the
 * payload stays bounded for huge trees. Historical manifests are immutable,
 * so polling is off for them; keepPreviousData stops the scrubber and the
 * segment tabs flashing a loading state on every step.
 */
export function useLsmSummary(manifestId?: number, segment?: number) {
  const db = useDbId()
  const qs = new URLSearchParams()
  if (manifestId !== undefined) qs.set('manifest_id', String(manifestId))
  if (segment !== undefined) qs.set('segment', String(segment))
  const suffix = qs.size > 0 ? `?${qs}` : ''
  return useQuery<LsmSummaryDto, ApiRequestError>({
    queryKey: [db, 'lsm-summary', manifestId ?? 'latest', segment ?? 'auto'],
    queryFn: () => fetchJson(`${api(db)}/lsm/summary${suffix}`),
    meta: manifestId === undefined ? { live: true } : undefined,
    staleTime: manifestId === undefined ? undefined : Infinity,
    placeholderData: keepPreviousData,
  })
}

/**
 * Per-SST drill-down for one level (L0 when `run` is undefined) within a
 * key range — how histogram-only levels reach individual SSTs. Fetched on
 * demand (bucket click), not polled; manifests are immutable so the
 * result never goes stale.
 */
export function useLevelSlice(
  params: {
    manifestId: number
    segment?: number
    run?: number
    start?: string
    end?: string
  } | null,
) {
  const db = useDbId()
  const qs = new URLSearchParams()
  if (params) {
    qs.set('manifest_id', String(params.manifestId))
    if (params.segment !== undefined) qs.set('segment', String(params.segment))
    if (params.run !== undefined) qs.set('run', String(params.run))
    if (params.start !== undefined) qs.set('start', params.start)
    if (params.end !== undefined) qs.set('end', params.end)
  }
  return useQuery<LevelSliceDto, ApiRequestError>({
    queryKey: [db, 'lsm-level', qs.toString()],
    queryFn: () => fetchJson(`${api(db)}/lsm/level?${qs}`),
    enabled: params !== null,
    staleTime: Infinity, // immutable once written
  })
}

export function useManifestIds() {
  const db = useDbId()
  return useQuery<ManifestIdDto[], ApiRequestError>({
    queryKey: [db, 'manifest-ids'],
    queryFn: () => fetchJson(`${api(db)}/manifests/ids`),
    meta: { live: true },
  })
}

function activityQuery(db: string, limit: number, end?: number) {
  return {
    queryKey: [db, 'activity', limit, end],
    queryFn: () => fetchJson<ActivityDto[]>(`${api(db)}/activity?limit=${limit}${end === undefined ? '' : `&end=${end}`}`),
    meta: { live: true },
  }
}

export function useActivity(limit = 20, end?: number) {
  return useQuery<ActivityDto[], ApiRequestError>(activityQuery(useDbId(), limit, end))
}

// Activity caps each request at 200 transitions. Continue at the next
// retained version ID, since garbage collection can leave gaps in the IDs.
export function useHistoryActivity(versions: ManifestSummaryDto[], limit: number, end?: number) {
  const db = useDbId()
  const queries = []
  for (let i = 0; i < limit && versions[i + 1]; i += 200) {
    queries.push(activityQuery(db, Math.min(200, limit - i), i ? versions[i].id : end))
  }
  return useQueries({
    queries,
    combine: results => ({
      data: results.flatMap(r => r.data ?? []),
      isError: results.some(r => r.isError),
    }),
  })
}

export function useManifests(limit = 50, end?: number, enabled = true) {
  const db = useDbId()
  return useQuery<ManifestSummaryDto[], ApiRequestError>({
    queryKey: [db, 'manifests', limit, end],
    enabled,
    queryFn: () => fetchJson(`${api(db)}/manifests?limit=${limit}${end === undefined ? '' : `&end=${end}`}`),
    placeholderData: (previous, query) =>
      query?.queryKey[0] === db && query.queryKey[3] === end ? previous : undefined,
    meta: { live: true },
  })
}

export function useManifest(id: string) {
  const db = useDbId()
  return useQuery<ManifestDto, ApiRequestError>({
    queryKey: [db, 'manifest', id],
    queryFn: () => fetchJson(`${api(db)}/manifests/${id}`),
    staleTime: Infinity, // immutable once written
  })
}

// The object size is immutable and usually already in the history page.
// A direct link may precede the listing, so request only the exact version.
export function useManifestSize(id?: number) {
  const db = useDbId()
  return useQuery<number | null, ApiRequestError>({
    queryKey: [db, 'manifest-size', id],
    enabled: id !== undefined,
    staleTime: Infinity,
    queryFn: async ({ client }) => {
      const pages = client.getQueriesData<ManifestSummaryDto[]>({ queryKey: [db, 'manifests'] })
      for (const [, page] of pages) {
        const match = page?.find(m => m.id === id)
        if (match) return match.manifest_size_bytes
      }
      const [summary] = await fetchJson<ManifestSummaryDto[]>(`${api(db)}/manifests?start=${id}&end=${id}&limit=1`)
      return summary?.manifest_size_bytes ?? null
    },
  })
}

export function useManifestDiff(a: number, b: number) {
  const db = useDbId()
  return useQuery<ManifestDiffDto, ApiRequestError>({
    queryKey: [db, 'manifest-diff', a, b],
    queryFn: () => fetchJson(`${api(db)}/manifests/diff?a=${a}&b=${b}`),
    staleTime: Infinity, // immutable once written
  })
}

export function useSst(ulid: string) {
  const db = useDbId()
  return useQuery<SstDetailDto, ApiRequestError>({
    queryKey: [db, 'sst', ulid],
    queryFn: () => fetchJson(`${api(db)}/ssts/${ulid}?block_limit=200`),
    staleTime: Infinity, // immutable once written
  })
}

export function useWal(limit = 200, { end, history = false, enabled = true }: {
  end?: number
  history?: boolean
  enabled?: boolean
} = {}) {
  const db = useDbId()
  const params = new URLSearchParams({ limit: String(limit) })
  if (end !== undefined) params.set('end', String(end))
  if (history) params.set('history', 'true')
  return useQuery<WalDto, ApiRequestError>({
    queryKey: [db, 'wal', params.toString()],
    queryFn: () => fetchJson(`${api(db)}/wal?${params}`),
    enabled,
    meta: { live: true },
    placeholderData: keepPreviousData,
  })
}

/** Live jobs can load while the first history request warms the cache. */
export function useCompactorState() {
  const db = useDbId()
  return useQuery<CompactorStateDto, ApiRequestError>({
    queryKey: [db, 'compactor-state'],
    queryFn: () => fetchJson(`${api(db)}/compactor/state`),
    meta: { live: true },
  })
}

export function useCompactions(limit = 20, { progress = false } = {}) {
  const db = useDbId()
  return useQuery<VersionedCompactionsDto[], ApiRequestError>({
    queryKey: [db, 'compactions', limit, progress],
    queryFn: () => fetchJson(`${api(db)}/compactions?limit=${limit}${progress ? '&progress=true' : ''}`),
    meta: { live: true },
  })
}

/** Resolve original source files only when inspecting one job. */
export function useCompactionInput(ulid: string, version: number) {
  const db = useDbId()
  return useQuery<CompactionInputDto, ApiRequestError>({
    queryKey: [db, 'compaction-input', ulid, version],
    queryFn: () => fetchJson(`${api(db)}/compactions/${ulid}/input?version=${version}`),
    staleTime: Infinity,
    retry: false,
  })
}

/** Poll the live job unless the link points at an immutable file version. */
export function useCompactionJob(ulid: string, version?: number) {
  const db = useDbId()
  const suffix = version === undefined ? '' : `?version=${version}`
  return useQuery<CompactionDto, ApiRequestError>({
    queryKey: [db, 'compaction-job', ulid, version ?? 'latest'],
    queryFn: () => fetchJson(`${api(db)}/compactions/${ulid}${suffix}`),
    meta: version === undefined ? { live: true } : undefined,
    staleTime: version === undefined ? undefined : Infinity,
    // The next finished job can evict this one from the live file.
    enabled: (query) => ulid !== '' && query.state.data?.active !== false,
  })
}

/** One immutable `.compactions` version, via the ranged list endpoint. */
export function useCompactionsVersion(id: number) {
  const db = useDbId()
  return useQuery<VersionedCompactionsDto | null, ApiRequestError>({
    queryKey: [db, 'compactions-version', id],
    queryFn: async () => {
      const list = await fetchJson<VersionedCompactionsDto[]>(
        `${api(db)}/compactions?start=${id}&limit=1`,
      )
      return findCompactionVersion(list, id)
    },
    // Immutable once present, but do not cache a miss forever.
    staleTime: (query) => (query.state.data ? Infinity : 0),
  })
}

export function useCheckpoints() {
  const db = useDbId()
  return useQuery<CheckpointStatusDto[], ApiRequestError>({
    queryKey: [db, 'checkpoints'],
    queryFn: () => fetchJson(`${api(db)}/checkpoints`),
    meta: { live: true },
  })
}

export function useClones() {
  const db = useDbId()
  return useQuery<ExternalDbDto[], ApiRequestError>({
    queryKey: [db, 'clones'],
    queryFn: () => fetchJson(`${api(db)}/clones`),
  })
}

export function useGcEvents() {
  const db = useDbId()
  return useQuery<GcEventsDto, ApiRequestError>({
    queryKey: [db, 'gc-events'],
    queryFn: () => fetchJson(`${api(db)}/garbage/events`),
    meta: { live: true },
  })
}

export function useGarbage() {
  const db = useDbId()
  return useQuery<GarbageDto, ApiRequestError>({
    queryKey: [db, 'garbage'],
    queryFn: () => fetchJson(`${api(db)}/garbage`),
    meta: { live: true },
    enabled: db !== '',
  })
}
