import assert from 'node:assert/strict'
import test from 'node:test'
import { barSteps, compactionTimeline, destination, elapsed, inputs, jobHistory, latestObservedMs, workerGroup, workerRuns } from '../src/lib/compactionTimeline.ts'

const job = (id, status, segment = 't00/') => ({
  id, status, active: !['failed', 'completed'].includes(status),
  segment: { utf8: segment, hex: Buffer.from(segment).toString('hex') },
})
const v = (id, at, ...compactions) => ({
  id, last_modified: at == null ? undefined : new Date(at).toISOString(), compactions,
})
const chart = (...versions) => {
  const rows = jobHistory(versions.reverse())
  return { ...compactionTimeline(rows, 30, 15_000), runs: workerRuns(rows) }
}

test('one job, one bar, first observed transition times, no duration from repeated completions', () => {
  const versions = ['submitted', 'scheduled', 'running', 'running', 'compacted', 'completed', 'completed']
    .map((s, i) => v(i, [0, 6, 1892, 1900, 1907, 2646, 9000][i], job('a', s)))
  const { lanes, runs, end } = chart(...versions)
  assert.equal(end, 15_000)
  const [bar] = lanes[0].bars
  assert.equal(lanes[0].bars.length, 1)
  assert.equal(bar.row.steps.length, 5)
  assert.equal(bar.row.created, 0)
  assert.equal(bar.end, 2646)
  assert.equal(bar.row.version, 6)
  assert.equal(bar.row.live, false)
  assert.deepEqual(bar.intervals.map(i => [i.phase, i.start, i.end]), [
    ['submitted', 0, 6], ['scheduled', 6, 1892], ['running', 1892, 1907], ['commit', 1907, 2646],
  ])
  assert.equal(runs[0].queued, 1892)
})

test('a same-millisecond handoff keeps both phases and the total wait for each attempt', () => {
  const { lanes, runs } = chart(
    v(1, 10, job('a', 'submitted')), v(2, 10, job('a', 'scheduled')),
    v(3, 20, job('a', 'scheduled')), v(4, 50, job('a', 'running')),
    v(5, 60, job('a', 'scheduled')), v(6, 63, job('a', 'running')),
  )
  const [bar] = lanes[0].bars
  assert.deepEqual(bar.intervals.map(i => [i.phase, i.version, i.start, i.end]), [
    ['submitted', 1, 10, 10], ['scheduled', 2, 10, 50], ['running', 4, 50, 60],
    ['scheduled', 5, 60, 63], ['running', 6, 63, 63],
  ])
  assert.equal(bar.intervals.at(-1).live, true)
  assert.deepEqual(runs.map(r => r.queued), [40, 3])
})

test('a gap drops the earlier wait and a clipped window preserves the observed queue time', () => {
  const rows = jobHistory([
    v(5, 12_000, job('a', 'running')), v(4, 4000, job('a', 'scheduled')),
    v(2, 3000, job('a', 'submitted')), v(1, 1000, job('a', 'submitted')),
  ])
  assert.equal(workerRuns(rows)[0].queued, 8000)
})

test('live jobs stop at their last observation without extrapolating to now', () => {
  const { runs, lanes, end } = chart(
    v(2, 100, job('a', 'running'), job('b', 'running')),
    v(3, 250, job('a', 'running'), job('b', 'compacted')),
    v(4, 600, job('c', 'running', 't01/'), job('d', 'scheduled')),
  )
  assert.equal(end, 15_000)
  assert.deepEqual(runs.map(r => [r.row.job.id, r.end, r.live]), [['a', 250, false], ['b', 250, false], ['c', 600, true]])
  assert.equal(lanes[0].bars[1].row.job.status, 'compacted')
  assert.equal(lanes[0].bars[2].end, 600)
  assert.equal(lanes[0].bars[2].intervals[0].live, true)
  assert.equal(lanes[0].tracks, 2)
  assert.equal(lanes[0].bars[2].track, 0)
  assert.equal(lanes[1].tracks, 1)
})

test('concurrent execution shows earlier and later overlaps, excluding back-to-back runs', () => {
  const { runs } = chart(
    v(1, 0, job('a', 'running')),
    v(2, 10, job('a', 'running'), job('b', 'running')),
    v(3, 30, job('a', 'compacted'), job('b', 'running'), job('c', 'running')),
    v(4, 40, job('b', 'completed'), job('c', 'completed')),
  )
  const peers = id => workerGroup(runs, id).group.map(r => r.row.job.id)
  assert.deepEqual(peers('a'), ['a', 'b'])
  assert.deepEqual(peers('b'), ['a', 'b', 'c'])
  assert.deepEqual(peers('c'), ['b', 'c'])
  const group = workerGroup(runs, 'b')
  assert.equal(group.start, 0)
  assert.equal(group.selected.start, 10)
  assert.equal(group.width, 40)
  assert.ok(workerGroup([{ ...runs[0], end: 60_000 }], 'a').width >= 60_000)
  assert.equal(workerGroup(runs, 'queued'), undefined)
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

test('the idle window advances between polls without lengthening completed jobs', () => {
  const rows = jobHistory([v(2, 4_500, job('a', 'completed')), v(1, 2000, job('a', 'running'))])
  const first = compactionTimeline(rows, 10, 11_500)
  const next = compactionTimeline(rows, 10, 12_500)
  assert.equal(next.end - first.end, 1000)
  assert.equal(next.start, 2500)
  assert.equal(next.lanes[0].bars[0].start, 2000)
  assert.equal(next.lanes[0].bars[0].end, 4500)
  const idle = compactionTimeline(rows, 10, 15_500)
  assert.equal(idle.end, 15_500)
  assert.equal(idle.hasHistory, true)
  assert.deepEqual(idle.lanes, [])
  assert.equal(workerGroup(workerRuns(rows), 'a').selected.start, 2000)
  assert.equal(compactionTimeline(rows, 30, 15_500).lanes.length, 1)
})

test('finishing a job and filtering out the active segment do not rewind the clock', () => {
  const running = v(1, 1000, job('a', 'running'))
  const active = jobHistory([running])
  const latest = v(2, 3500, job('a', 'completed'), job('b', 'running', 't01/'))
  const rows = jobHistory([latest, running])
  const idleSegment = rows.filter(row => row.segment === 't00/')
  assert.equal(compactionTimeline(active, 30, 5000).end, 5000)
  assert.equal(compactionTimeline(idleSegment, 30, 6000).end, 6000)
  assert.equal(compactionTimeline(rows, 30, 6000).end, 6000)
  assert.equal(workerRuns(idleSegment)[0].end, 3500)
})

test('mixed sources, drains and root or binary segments keep their identity', () => {
  assert.equal(inputs({ sources: [{ kind:'l0' }, { kind:'sorted_run' }, { kind:'sorted_run' }] }), '1 L0 SST + 2 runs')
  assert.equal(destination({ is_drain:true }), 'Drain')
  const { lanes } = chart(v(1, 100, { ...job('a', 'scheduled'), segment: undefined },
    { ...job('b', 'scheduled'), segment: { hex: 'ff' } }))
  assert.deepEqual(lanes.map(l => l.label), ['0xff', 'Root'])
})

test('a live run grows monotonically across heartbeats and never snaps back between polls', () => {
  const start = v(10, 0, job('a', 'scheduled'))
  const running = v(11, 1_234, job('a', 'running'))
  const heartbeat = v(12, 65_000, job('a', 'running'))
  const writing = v(13, 70_104, job('a', 'compacted'))
  const rows = jobHistory([heartbeat, running, start])
  const live = compactionTimeline(rows, 10, 70_001)
  assert.equal(live.end, 70_001)
  const [run] = workerRuns(rows)
  assert.equal(run.end, 65_000)
  assert.equal(run.start, 1_234)
  assert.equal(run.live, true)
  const updated = jobHistory([writing, heartbeat, running, start])
  const waiting = compactionTimeline(updated, 10, 70_456)
  assert.equal(workerRuns(updated)[0].end, 70_104)
  assert.equal(waiting.lanes[0].bars[0].intervals.at(-1).phase, 'commit')
  assert.equal(waiting.lanes[0].bars[0].end, 70_104)
})

test('a point-in-time snapshot can provide job details without any timing metadata', () => {
  const snapshots = [v(4, null, job('a', 'running')), v(3, null, job('a', 'running'))]
  const [row] = jobHistory(snapshots)
  assert.equal(row.steps.length, 1)
  assert.equal(row.live, true)
  assert.equal(row.version, 4)
  const timeline = compactionTimeline([row], 30, 100)
  assert.equal(timeline.hasHistory, false)
  assert.deepEqual(workerRuns([row]), [])
})

const claimed = (id, worker_id, segment, status = 'running') => ({
  ...job(id, status, segment), worker: { worker_id },
})

test('worker lanes keep waits and commits, stack simultaneous jobs and retain unassigned work', () => {
  const rows = jobHistory([
    v(3, 300, job('a', 'compacted'), claimed('b', 'one', 't01/'), claimed('c', 'two'), job('d', 'submitted')),
    v(2, 200, claimed('a', 'one'), claimed('b', 'one', 't01/'), claimed('c', 'two')),
    v(1, 100, job('a', 'scheduled')),
  ])
  const segments = compactionTimeline(rows, 30, 500)
  const workers = compactionTimeline(rows, 30, 500, 'worker')
  assert.equal(workers.start, segments.start)
  assert.equal(workers.end, segments.end)
  assert.deepEqual(segments.lanes.map(l => l.label), ['t00/', 't01/'])
  assert.deepEqual(workers.lanes.map(l => [l.label, l.tracks]), [['Unassigned', 1], ['one', 2], ['two', 1]])
  const shared = workers.lanes[1]
  assert.deepEqual(shared.bars.map(b => b.row.segment), ['t00/', 't01/'])
  assert.deepEqual(shared.bars[0].intervals.map(i => i.phase), ['scheduled', 'running', 'commit'])
  assert.equal(shared.bars[0].start, 100)
  assert.equal(shared.bars[0].end, 300)
  assert.deepEqual(Object.fromEntries(workerRuns(rows).map(r => [r.row.job.id, [r.end, r.live]])), {
    a: [300, false], b: [300, true], c: [300, true],
  })
})

test('worker view attributes retries to the worker of each attempt and keeps the drawer on the requested run', () => {
  const rows = jobHistory([
    v(5, 50, job('a', 'completed')), v(4, 40, claimed('a', 'two')),
    v(3, 30, job('a', 'scheduled')), v(2, 20, claimed('a', 'one')),
    v(1, 10, job('a', 'submitted')),
  ])
  const { lanes } = compactionTimeline(rows, 10, 100, 'worker')
  assert.deepEqual(lanes.map(l => [l.label, l.bars[0].start, l.bars[0].end]), [['one', 10, 30], ['two', 30, 50]])
  assert.equal(compactionTimeline(rows, 10, 100).lanes[0].bars.length, 1)
  const runs = workerRuns(rows)
  assert.equal(workerGroup(runs, 'a', 2).selected.workerId, 'one')
  assert.equal(workerGroup(runs, 'a').selected.workerId, 'two')
  assert.equal(workerGroup(runs, 'a', 2).group.length, 1)
  assert.deepEqual(runs.map(r => r.queued), [10, 10])
  // Tooltips only show steps belonging to that attempt (no cross-bar leakage).
  assert.deepEqual(barSteps(lanes[0].bars[0]).map(s => [s.step.version, s.step.status, s.hasNext]), [
    [1, 'submitted', true], [2, 'running', true],
  ])
  assert.deepEqual(barSteps(lanes[1].bars[0]).map(s => [s.step.version, s.step.status, s.hasNext]), [
    [3, 'scheduled', true], [4, 'running', true], [5, 'completed', false],
  ])
})

test('a running worker change splits the assignment even without an intervening status', () => {
  const rows = jobHistory([v(2, 20, claimed('a', 'two')), v(1, 10, claimed('a', 'one'))])
  const { lanes } = compactionTimeline(rows, 10, 100, 'worker')
  assert.deepEqual(lanes.map(l => [l.label, l.bars[0].start, l.bars[0].end]), [['one', 10, 20], ['two', 20, 20]])
})

test('rescheduling after compacted starts a new worker attempt and clock regressions keep bar steps isolated', () => {
  const retryRows = jobHistory([
    v(5, 500, job('a', 'completed')),
    v(4, 400, claimed('a', 'two')),
    v(3, 300, job('a', 'scheduled')),
    v(2, 200, claimed('a', 'one', 't00/', 'compacted')),
    v(1, 100, claimed('a', 'one')),
  ])
  const retry = compactionTimeline(retryRows, 30, 1000, 'worker')
  assert.deepEqual(retry.lanes.map(l => [l.label, l.bars[0].start, l.bars[0].end, l.bars[0].intervals.map(i => i.phase)]), [
    ['one', 100, 300, ['running', 'commit']],
    ['two', 300, 500, ['scheduled', 'running']],
  ])

  const regressed = jobHistory([
    v(3, 250, job('a', 'completed')),
    v(2, 150, job('a', 'running')),
    v(1, 200, job('a', 'running')),
  ])
  const { lanes } = compactionTimeline(regressed, 30, 1000)
  assert.equal(lanes[0].bars.length, 2)
  assert.deepEqual(barSteps(lanes[0].bars[0]).map(s => [s.step.version, s.step.status, s.hasNext]), [
    [2, 'running', true], [3, 'completed', false],
  ])
  assert.deepEqual(barSteps(lanes[0].bars[1]).map(s => [s.step.version, s.step.status, s.hasNext]), [
    [1, 'running', false],
  ])
})

test('elapsed rounds across minute boundaries and latestObservedMs ignores undated versions', () => {
  assert.equal(elapsed(999), '999 ms')
  assert.equal(elapsed(59_994), '59.99 s')
  assert.equal(elapsed(59_995), '1m 0s')
  assert.equal(elapsed(59_999), '1m 0s')
  assert.equal(elapsed(60_000), '1m 0s')
  assert.equal(latestObservedMs([v(3, null), v(2, 500), v(1, 900)]), 900)
  assert.equal(latestObservedMs([v(1, null)]), undefined)
})

test('short worker labels stack near the edge without extending the times of the jobs', () => {
  const rows = jobHistory([
    v(4, 99, job('b', 'completed')), v(3, 95, claimed('b', 'one')),
    v(2, 90, job('a', 'completed')), v(1, 80, claimed('a', 'one')),
  ])
  const [lane] = compactionTimeline(rows, 10, 100, 'worker', 35).lanes
  assert.equal(lane.tracks, 2)
  assert.deepEqual(lane.bars.map(b => [b.start, b.end]), [[80, 90], [95, 99]])
  assert.equal(compactionTimeline(rows, 10, 100, 'worker').lanes[0].tracks, 1)
})
