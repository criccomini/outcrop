import assert from 'node:assert/strict'
import test from 'node:test'
import { layoutTimeline, manifestTimes, timelineWindow } from '../src/lib/timeline.ts'

const min = 60_000
const points = (times) => times.map((time, id) => ({ id, time }))

test('wall-clock order is independent of manifest order and skips unavailable times', () => {
  const ids = [
    { id: 12, last_modified: '2026-12-14T18:06:00-08:00' },
    { id: 22, last_modified: '2026-12-15T02:05:41.215394920Z' },
    { id: 24, last_modified: '2026-12-15T02:06:00Z' },
    { id: 30, last_modified: 'unavailable' },
  ]
  const times = manifestTimes(ids)
  assert.deepEqual(times.map((p) => p.id), [22, 12, 24])
  assert.equal(times[1].time - times[0].time, 18_785)
  assert.equal(ids[0].id, 12)
})

test('recent windows follow the listing while the marker follows the displayed tree', () => {
  const series = points([0, 41 * min, 43 * min, 45 * min])
  assert.deepEqual(timelineWindow(series, 'All'), { start: 0, end: 45 * min })
  const { start, end } = timelineWindow(series, 15, 43 * min)
  assert.deepEqual([start, end], [30 * min, 45 * min])
  const { position, ticks } = layoutTimeline(series, start, end, 900)
  assert.deepEqual(ticks.map((t) => t.x), [660, 780, 900])
  assert.equal(position(43 * min), 780)
})

test('a historical window stays put through refresh and recenters for older versions', () => {
  const series = points([0, 3 * min, 28 * min, 41 * min, 43 * min, 50 * min])
  const held = timelineWindow(series, 5, 41 * min, 43 * min)
  assert.deepEqual(held, { start: 38 * min, end: 43 * min })
  assert.deepEqual(timelineWindow(series, 5, 28 * min, held.end), {
    start: 25.5 * min, end: 30.5 * min,
  })
  assert.deepEqual(timelineWindow(series, 5, 0), { start: 0, end: 5 * min })
})

test('only retained points in the visible window are targets, including both sides of a gap', () => {
  const series = points([-1, min, 13 * min, 16 * min])
  const { gaps, nearest } = layoutTimeline(series, 0, 15 * min, 900)
  assert.deepEqual(gaps, [{ x: 420, ms: 12 * min }])
  assert.equal(nearest(-50).point.id, 1)
  assert.equal(nearest(419).point.id, 1)
  assert.equal(nearest(421).point.id, 2)
  assert.equal(nearest(920).point.id, 2)
})

test('clustering bounds drawing work without losing subpixel timestamp precision', () => {
  const series = points([0, 100, 101, 103, 400, 1000])
  const { ticks, nearest } = layoutTimeline(series, 0, 1000, 500)
  assert.deepEqual(ticks.map((t) => t.count), [1, 3, 1, 1])
  assert.deepEqual(nearest(50.5), { point: series[2], index: 1, count: 3 })
  const dense = points(Array.from({ length: 100_000 }, (_, i) => i))
  assert.ok(layoutTimeline(dense, 0, 100_000, 320).ticks.length <= 81)
})

test('empty and equal-timestamp listings have a finite scale and deterministic hit testing', () => {
  for (const series of [[], points([1000]), points([1000, 1000])]) {
    const { start, end } = timelineWindow(series, 'All')
    assert.ok(start < end)
    const { nearest, ticks } = layoutTimeline(series, start, end, 300)
    assert.ok(ticks.every((t) => Number.isFinite(t.x)))
    assert.equal(nearest(300)?.point.id, series.at(-1)?.id)
  }
})
