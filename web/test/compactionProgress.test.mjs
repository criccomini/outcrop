import assert from 'node:assert/strict'
import test from 'node:test'
import { jobOutputs, workerOutput } from '../src/lib/compactions.ts'
import { compactionTimeline, jobHistory, outputPath, runProgress } from '../src/lib/compactionTimeline.ts'

const file = (ulid, est_bytes) => ({ ulid, est_bytes })
const a = file('a', 30)
const b = file('b', 10)
const c = file('c', 40)
const job = (ranges, worker_id = 'w') => ({
  id: 'merge', status: 'running', active: true, worker: { worker_id },
  bytes_processed: 0, output_ssts: [],
  subcompactions: ranges.map((output_ssts, index) => ({ index, output_ssts })),
})
const snapshot = (id, ms, ...compactions) => ({
  id, last_modified: ms == null ? undefined : new Date(ms).toISOString(), compactions,
})

test('worker output counts physical files once and distinguishes an unchecked manifest from zero matches', () => {
  const running = job([[a, b], [], [a, c]])
  assert.deepEqual(jobOutputs(running), [a, b, c])
  assert.equal(workerOutput(running).manifest, undefined)
  running.publication = { manifest_id: 5, sst_ulids: [] }
  assert.equal(workerOutput(running).published, 0)
  assert.equal(workerOutput(running).manifest, 5)
  running.publication.sst_ulids = ['b', 'b', 'c']
  assert.deepEqual(workerOutput(running), {
    count: 3, bytes: 80, manifest: 5, published: 2,
    ranges: [
      { index: 0, count: 2, bytes: 40, published: 1 },
      { index: 1, count: 0, bytes: 0, published: 0 },
      { index: 2, count: 1, bytes: 40, published: 1 },
    ],
  })
  assert.deepEqual(jobOutputs({ ...running, output_ssts: [a, c] }), [a, c])
})

test('running snapshots are cumulative, survive finalization, and leave earlier snapshots unchanged', () => {
  const versions = [
    snapshot(4, 500, job([[a, b], [c]])),
    snapshot(3, 400, job([[a], [b]])),
    snapshot(2, 200, job([[a], [b]])),
    snapshot(1, 100, job([])),
  ]
  const [live] = jobHistory(versions)
  assert.equal(live.steps.length, 1)
  const samples = runProgress(live)
  assert.deepEqual(samples.map(s => [s.version, s.count, s.bytes]), [[1, 0, 0], [2, 2, 40], [3, 2, 40], [4, 3, 80]])
  const done = { ...job([]), output_ssts: [a, b, c, file('d', 20)] }
  const [finished] = jobHistory([
    snapshot(6, 650, { ...done, status: 'completed', active: false }),
    snapshot(5, 600, { ...done, status: 'compacted' }), ...versions,
  ])
  assert.equal(finished.live, false)
  assert.equal(live.live, true)
  assert.deepEqual(runProgress(finished), samples)
  assert.equal(jobOutputs(finished.job).length, 4)
  const [running, commit] = compactionTimeline([finished], 10, 650).lanes[0].bars[0].intervals
  assert.deepEqual(running.progress, samples)
  assert.deepEqual(commit.progress, [])
  assert.equal(outputPath(samples, running), 'M0 100H20V50H80V0H100')
  assert.equal(outputPath(samples, { start: 300, end: 550 }), 'M0 50H80V0H100')
})

test('worker handoffs, retries and missing versions keep their own progress in the Gantt and drawer', () => {
  const [row] = jobHistory([
    snapshot(7, 700, job([[c]], 'two')),
    snapshot(5, 500, job([[b]], 'two')),
    snapshot(4, 400, { ...job([]), status: 'scheduled' }),
    snapshot(3, 300, job([[a, b]], 'two')),
    snapshot(2, 300, job([[a]], 'one')),
    snapshot(1, 200, job([], 'one')),
  ])
  const runs = compactionTimeline([row], 10, 900, 'worker').lanes.flatMap(l => l.bars)
    .flatMap(bar => bar.intervals.filter(i => i.phase === 'running'))
  assert.deepEqual(runs.map(r => r.progress.map(p => p.version)), [[1, 2], [3], [5], [7]])
  for (const run of runs) assert.deepEqual(runProgress(row, run.version), run.progress)
  assert.equal(runProgress(row)[0].version, 7)
  assert.equal(outputPath(runs[1].progress, runs[1]), 'M0 0H100')
})

test('untimed or tied observations use version order, without inventing time or output', () => {
  for (const time of [undefined, 100]) {
    const [row] = jobHistory([snapshot(3, time, job([[a, b]])), snapshot(2, time, job([[b]])), snapshot(1, time, job([]))])
    assert.equal(outputPath(runProgress(row)), 'M0 100H50V75H100V0H100')
    assert.equal(outputPath(runProgress(row), { start: 100, end: 100 }), undefined)
  }
  const [empty] = jobHistory([snapshot(2, 110, job([[], []])), snapshot(1, 100, job([]))])
  assert.equal(outputPath(runProgress(empty)), undefined)
  const [drain] = jobHistory([snapshot(1, 100, { ...job([]), is_drain: true })])
  assert.deepEqual(runProgress(drain), [])
  assert.equal(outputPath([]), undefined)
})
