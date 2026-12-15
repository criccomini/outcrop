import assert from 'node:assert/strict'
import test from 'node:test'
import { compactionTimeline, destination, inputs, jobHistory, workerGroup } from '../src/lib/compactionTimeline.ts'

const job = (id, status, segment = 't00/') => ({
  id, status, active: !['failed', 'completed'].includes(status),
  segment: { utf8: segment, hex: Buffer.from(segment).toString('hex') },
})
const v = (id, at, ...compactions) => ({
  id, last_modified: at == null ? undefined : new Date(at).toISOString(), compactions,
})
const chart = (...versions) => compactionTimeline(jobHistory(versions.reverse()), 30, 15_000)

test('one job, one bar, first observed transition times, no duration from repeated completions', () => {
  const versions = ['submitted', 'scheduled', 'running', 'running', 'compacted', 'completed', 'completed']
    .map((s, i) => v(i, [0, 6, 1892, 1900, 1907, 2646, 9000][i], job('a', s)))
  const { lanes, runs, end } = chart(...versions)
  assert.equal(end, 3000)
  const [bar] = lanes[0].bars
  assert.equal(lanes[0].bars.length, 1)
  assert.equal(bar.row.steps.length, 5)
  assert.equal(bar.row.created, 0)
  assert.equal(bar.end, 2646)
  assert.equal(bar.row.version, 6)
  assert.equal(bar.row.live, false)
  assert.deepEqual(bar.intervals.map(i => [i.phase, i.start, i.end]), [
    ['queued', 0, 1892], ['running', 1892, 1907], ['commit', 1907, 2646],
  ])
  assert.equal(runs[0].queued, 1892)
})

test('live jobs reach now, disappeared workers stop at last observation with no inferred completion', () => {
  const { runs, lanes, end } = chart(
    v(2, 100, job('a', 'running'), job('b', 'running')),
    v(3, 250, job('a', 'running'), job('b', 'compacted')),
    v(4, 600, job('c', 'running', 't01/'), job('d', 'scheduled')),
  )
  assert.equal(end, 15_000)
  assert.deepEqual(runs.map(r => [r.row.job.id, r.end, r.live]), [['a', 250, false], ['b', 250, false], ['c', 15_000, true]])
  assert.equal(lanes[0].bars[1].row.job.status, 'compacted')
  assert.equal(lanes[0].bars[2].end, 15_000)
  assert.equal(lanes[0].tracks, 2)
  assert.equal(lanes[0].bars[2].track, 0)
  assert.equal(lanes[1].tracks, 1)
})

test('concurrent workers align by wall time and the axis adapts to longer runs', () => {
  const { runs, times } = chart(
    v(1, 0, job('a', 'running')),
    v(2, 10, job('a', 'running'), job('b', 'running')),
    v(3, 30, job('a', 'compacted'), job('b', 'running')),
    v(4, 40, job('b', 'completed')),
  )
  assert.deepEqual(times, [0, 10])
  const group = workerGroup(runs, 10)
  assert.equal(group.start, 0)
  assert.equal(group.group.length, 2)
  assert.equal(group.width, 50)
  assert.equal(workerGroup(runs, 0).group.length, 1)
  assert.ok(workerGroup([{ start: 0, end: 60_000 }], 0).width > 60_000)
})

test('a released claim gets a separate queue and worker span on retry', () => {
  const { runs, lanes } = chart(...['submitted', 'running', 'scheduled', 'running', 'failed']
    .map((s, i) => v(i, [1, 10, 35, 100, 140][i], job('a', s))))
  assert.deepEqual(runs.map(r => [r.start, r.end, r.queued]), [[10, 35, 9], [100, 140, 65]])
  assert.equal(lanes[0].bars[0].intervals.at(-1).phase, 'failed')
})

test('missing versions, missing clocks and clock regression do not create fictional spans', () => {
  const { runs } = chart(
    v(1, 100, job('a', 'running')), v(5, 1000, job('a', 'running')),
    v(6, 900, job('a', 'running')), v(7, null, job('a', 'compacted')),
    v(8, 1200, job('a', 'completed')),
  )
  assert.deepEqual(runs.map(r => [r.start, r.end]), [[100, 100], [900, 900], [1000, 1000]])
  assert.deepEqual(chart(v(1, null, job('a', 'running'))).lanes, [])
  assert.deepEqual(chart().lanes, [])
})

test('an idle window anchors on work, keeps jobs crossing the edge and skips older jobs', () => {
  const { start, lanes, times } = chart(
    v(1, 100, job('a', 'running')), v(2, 200, job('a', 'completed')),
    v(3, 300, job('b', 'running')), v(4, 50_000, job('b', 'compacted')),
  )
  assert.equal(start, 20_000)
  assert.equal(lanes[0].bars.length, 1)
  assert.deepEqual(times, [300])
})

test('mixed sources, drains and root or binary segments keep their identity', () => {
  assert.equal(inputs({ sources: [{ kind:'l0' }, { kind:'sorted_run' }, { kind:'sorted_run' }] }), '1 L0 SST + 2 runs')
  assert.equal(destination({ is_drain:true }), 'Drain')
  const { lanes } = chart(v(1, 100, { ...job('a', 'scheduled'), segment: undefined },
    { ...job('b', 'scheduled'), segment: { hex: 'ff' } }))
  assert.deepEqual(lanes.map(l => l.label), ['0xff', 'Root'])
})

test('a live run can cross the full window, then stops when the outputs arrive', () => {
  const start = v(10, 0, job('a', 'scheduled'))
  const running = v(11, 1_234, job('a', 'running'))
  const writing = v(12, 70_104, job('a', 'compacted'))
  const live = compactionTimeline(jobHistory([running, start]), 10, 70_001)
  assert.equal(live.end, 70_001)
  assert.equal(live.runs[0].end, 70_001)
  assert.equal(live.runs[0].start, 1_234)
  const waiting = compactionTimeline(jobHistory([writing, running, start]), 10, 70_456)
  assert.equal(waiting.runs[0].end, 70_104)
  assert.equal(waiting.lanes[0].bars[0].intervals.at(-1).phase, 'commit')
  assert.equal(waiting.lanes[0].bars[0].end, 70_456)
})

test('a point-in-time snapshot can provide job details without any timing metadata', () => {
  const snapshots = [v(4, null, job('a', 'running')), v(3, null, job('a', 'running'))]
  const [row] = jobHistory(snapshots)
  assert.equal(row.steps.length, 1)
  assert.equal(row.live, true)
  assert.equal(row.version, 4)
  assert.deepEqual(compactionTimeline([row], 30, 100).runs, [])
})
