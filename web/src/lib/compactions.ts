import type { VersionedCompactionsDto } from '../api/types'

export function parseCompactionVersion(raw: string | null): number | undefined {
  if (raw === null || !/^\d+$/.test(raw)) return undefined
  const version = Number(raw)
  return Number.isSafeInteger(version) ? version : undefined
}

// React Query reserves undefined for queries that have not resolved.
export function findCompactionVersion(list: VersionedCompactionsDto[], id: number) {
  return list.find((v) => v.id === id) ?? null
}
