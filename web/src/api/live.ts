import type { Query, QueryClient } from '@tanstack/react-query'

export const LIVE_REFETCH_MS = 10_000

// One deadline for the entire dashboard. A null deadline means auto-refresh
// is paused, even if the header is remounted during navigation.
let nextTickAt: number | null = null
let timer: ReturnType<typeof setTimeout> | undefined
const listeners = new Set<() => void>()

export function getNextLiveTickAt() {
  return nextTickAt
}

export function subscribeLivePolling(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

// React Query can independently refresh stale data on focus, reconnect or
// remount. Pausing still allows the initial load of a newly opened page.
export function shouldAutoRefetch(query: Query) {
  return query.meta?.live !== true || nextTickAt !== null
}

function schedule(client: QueryClient | null) {
  clearTimeout(timer)
  nextTickAt = client ? Date.now() + LIVE_REFETCH_MS : null
  if (client) timer = setTimeout(() => refreshLiveNow(client), LIVE_REFETCH_MS)
  listeners.forEach((listener) => listener())
}

export function startLivePolling(client: QueryClient) {
  if (nextTickAt === null) schedule(client)
}

export function pauseLivePolling() {
  schedule(null)
}

/** Only an explicit resume restarts a paused countdown. */
export function refreshLiveNow(client: QueryClient, { resume = false } = {}) {
  if (resume || nextTickAt !== null) schedule(client)
  void client.invalidateQueries({
    refetchType: 'active',
    predicate: (q) => q.meta?.live === true,
  })
}
