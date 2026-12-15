import assert from 'node:assert/strict'
import test from 'node:test'
import {
  getNextLiveTickAt,
  LIVE_REFETCH_MS,
  pauseLivePolling,
  refreshLiveNow,
  shouldAutoRefetch,
  startLivePolling,
  subscribeLivePolling,
} from '../src/api/live.ts'

test('pause stops the clock, a one-off refresh stays paused, and resume refreshes immediately', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const client = { invalidateQueries: t.mock.fn() }
  const deadlines = []
  const unsubscribe = subscribeLivePolling(() => deadlines.push(getNextLiveTickAt()))
  t.after(() => {
    unsubscribe()
    pauseLivePolling()
  })

  startLivePolling(client)
  t.mock.timers.tick(3000)
  pauseLivePolling()
  t.mock.timers.tick(LIVE_REFETCH_MS)
  assert.equal(client.invalidateQueries.mock.callCount(), 0)

  refreshLiveNow(client)
  t.mock.timers.tick(LIVE_REFETCH_MS)
  assert.equal(client.invalidateQueries.mock.callCount(), 1)
  assert.deepEqual(deadlines, [LIVE_REFETCH_MS, null])

  const resumeTime = Date.now()
  refreshLiveNow(client, { resume: true })
  assert.equal(client.invalidateQueries.mock.callCount(), 2)
  assert.equal(getNextLiveTickAt(), resumeTime + LIVE_REFETCH_MS)
  t.mock.timers.tick(LIVE_REFETCH_MS)
  assert.equal(client.invalidateQueries.mock.callCount(), 3)
  assert.equal(getNextLiveTickAt(), resumeTime + 2 * LIVE_REFETCH_MS)
})

test('a manual refresh replaces the running timer and only targets live data', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  t.after(pauseLivePolling)
  const live = { meta: { live: true } }
  const historical = {}
  const client = { invalidateQueries: t.mock.fn() }
  startLivePolling(client)
  assert.equal(shouldAutoRefetch(live), true)
  t.mock.timers.tick(4000)
  refreshLiveNow(client)
  const [filters] = client.invalidateQueries.mock.calls[0].arguments
  assert.equal(filters.refetchType, 'active')
  assert.equal(filters.predicate(live), true)
  assert.equal(filters.predicate(historical), false)
  t.mock.timers.tick(LIVE_REFETCH_MS - 1)
  assert.equal(client.invalidateQueries.mock.callCount(), 1)
  t.mock.timers.tick(1)
  assert.equal(client.invalidateQueries.mock.callCount(), 2)

  pauseLivePolling()
  assert.equal(shouldAutoRefetch(live), false)
  assert.equal(shouldAutoRefetch(historical), true)
})
