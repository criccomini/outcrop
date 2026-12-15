import { useEffect, useState, useSyncExternalStore } from 'react'
import { useIsFetching, useQueryClient } from '@tanstack/react-query'
import {
  getNextLiveTickAt,
  LIVE_REFETCH_MS,
  pauseLivePolling,
  refreshLiveNow,
  subscribeLivePolling,
} from '../api/live'

// Remount only the countdown on each new deadline. The bar runs in CSS,
// and React wakes up when the next whole second changes.
function Countdown({ deadline }: { deadline: number }) {
  const [start] = useState(Date.now)
  const [now, setNow] = useState(start)
  const remaining = Math.max(0, deadline - now)
  useEffect(() => {
    if (!remaining) return
    const timer = setTimeout(() => setNow(Date.now()), remaining % 1000 || 1000)
    return () => clearTimeout(timer)
  }, [remaining])

  return (
    <>
      <span className="hidden w-6 font-mono text-ink-4 min-[360px]:inline">
        {Math.ceil(remaining / 1000)}s
      </span>
      <span
        aria-hidden
        className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 origin-left rounded-r-full bg-accent motion-reduce:hidden"
        style={{ animation: `countdown ${LIVE_REFETCH_MS}ms linear ${deadline - start - LIVE_REFETCH_MS}ms forwards` }}
      />
    </>
  )
}

const buttonStyle =
  'inline-flex cursor-pointer items-center justify-center gap-2 transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent active:bg-accent-low'

export function RefreshTimer() {
  const queryClient = useQueryClient()
  const deadline = useSyncExternalStore(subscribeLivePolling, getNextLiveTickAt)
  const refreshing = useIsFetching({
    type: 'active',
    predicate: (q) => q.meta?.live === true,
  }) > 0
  const paused = deadline === null
  const toggleLabel = paused ? 'Resume auto-refresh' : 'Pause auto-refresh'

  return (
    <div
      role="group"
      aria-label="Live data"
      className="relative inline-flex h-9 shrink-0 overflow-hidden rounded-md border border-ink-7 bg-surface-1 shadow-sm sm:h-8"
    >
      <button
        type="button"
        onClick={() => refreshLiveNow(queryClient)}
        className={`${buttonStyle} group w-9 rounded-l-md text-[13px] font-medium text-ink-2 hover:bg-surface-0 aria-busy:bg-accent-low/40 min-[52rem]:w-auto min-[52rem]:px-3`}
        title="Refresh now"
        aria-label="Refresh now"
        aria-busy={refreshing}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 20 20"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="text-accent motion-safe:group-aria-busy:animate-spin"
          aria-hidden
        >
          <path d="M3.2 8.5A7 7 0 0 1 15 5l2 2M17 2.5V7h-4.5M16.8 11.5A7 7 0 0 1 5 15l-2-2M3 17.5V13h4.5" />
        </svg>
        <span className="hidden min-[52rem]:inline">Refresh</span>
      </button>
      <button
        type="button"
        onClick={() => paused ? refreshLiveNow(queryClient, { resume: true }) : pauseLivePolling()}
        title={toggleLabel}
        aria-label={toggleLabel}
        className={`${buttonStyle} w-9 rounded-r-md border-l border-ink-7 text-xs font-medium min-[360px]:w-20 sm:w-22 ${
          paused
            ? 'bg-accent-low/60 text-accent-high hover:bg-accent-low'
            : 'bg-surface-0 text-ink-3 hover:bg-surface-2'
        }`}
      >
        {paused ? (
          <span className="hidden min-[360px]:inline">Resume</span>
        ) : (
          <Countdown key={deadline} deadline={deadline} />
        )}
        <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
          {paused ? (
            <path d="M4 2.8a1 1 0 0 1 1.5-.9L14 7.1a1 1 0 0 1 0 1.8l-8.5 5.2a1 1 0 0 1-1.5-.9z" />
          ) : (
            <>
              <rect x="3" y="2" width="3.5" height="12" rx="1" />
              <rect x="9.5" y="2" width="3.5" height="12" rx="1" />
            </>
          )}
        </svg>
      </button>
    </div>
  )
}
