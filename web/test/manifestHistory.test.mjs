import assert from 'node:assert/strict'
import test from 'node:test'
import {
  comparePair, historyLayout, historyLimit, manifestHistory, manifestPage, metrics, signedChange,
} from '../src/lib/manifestHistory.ts'

const versions = [5916, 5915, 5914, 5913].map((id, i) => ({
  id, last_modified: '2026-12-15T05:03:45.000Z',
  l0_count: [10, 18, 18, 14][i], sorted_run_count: i === 0 ? 27 : 25,
  sst_count: i < 3 ? 118 : 114, checkpoint_count: i < 2 ? 104 : 103,
  est_total_bytes: [106320301, 106321038, 106321038, 106194935][i],
}))
const empty = {
  l0_added: { count: 0, bytes: 0 }, l0_removed: { count: 0, bytes: 0 },
  runs_added: [], runs_removed: [], runs_changed: [],
  checkpoints_added: [], checkpoints_removed: [], checkpoints_changed: 0,
  external_dbs_added: 0, external_dbs_removed: 0, segments_added: 0, segments_removed: 0, scalars: [],
}
const transition = (b, changes) => ({ a: b - 1, b, diff: { ...empty, ...changes } })
const compaction = transition(5916, {
  l0_removed: { count: 8, bytes: 257211 },
  runs_added: [{ id: 2367, sst_count: 4, est_bytes: 125513 }, { id: 2368, sst_count: 4, est_bytes: 130961 }],
})

test('identical SST counts can hide a compaction, checkpoint or flush', () => {
  const rows = manifestHistory(versions, [
    transition(5914, { l0_added: { count: 4, bytes: 126103 } }),
    compaction,
    transition(5915, { checkpoints_added: [{ id: '865c92dc-1234' }] }),
  ])
  assert.deepEqual(rows.map(row => row.kind), ['compaction', 'checkpoint', 'flush', 'other'])
  assert.equal(rows[0].title, '8 L0 SSTs → 2 sorted runs')
  assert.equal(rows[0].detail, 'SR 2367 (4 SSTs) · SR 2368 (4 SSTs)')
  assert.equal(signedChange(rows[0].version.est_total_bytes - rows[0].previous.est_total_bytes, true), '−737 B')
  assert.equal(rows[1].tag, '865c92dc')
  assert.equal(rows[2].title, '4 SSTs flushed to L0')
  assert.equal(rows[3].previous, undefined)
})

test('mixed compactions, incremental rewrites and checkpoint removals retain the details', () => {
  const updated = { id: 7, added: { count: 1, bytes: 10 }, removed: { count: 1, bytes: 12 } }
  const rows = manifestHistory(versions, [
    transition(5916, { ...compaction.diff, runs_removed: [{ id: 3, est_bytes: 10 }], runs_changed: [updated] }),
    transition(5915, { runs_changed: [updated] }),
    transition(5914, { checkpoints_removed: [{ name: 'reader' }, { name: 'backup' }] }),
  ])
  assert.equal(rows[0].title, '8 L0 SSTs + 1 run → 3 sorted runs')
  assert.match(rows[0].detail, /SR 2367, SR 2368, SR 7/)
  assert.equal(rows[1].title, 'SR 7 updated')
  assert.equal(rows[2].title, '2 checkpoints removed')
  assert.equal(rows[2].detail, 'reader · backup')
  const [mixed] = manifestHistory(versions, [
    transition(5916, { ...compaction.diff, checkpoints_added: [{ name: 'reader' }] }),
  ])
  assert.match(mixed.title, /SR 2367/)
  assert.match(mixed.title, /reader/)
})

test('the oldest displayed change uses an extra baseline and stale or missing pairs never supply a label', () => {
  const many = Array.from({ length: 52 }, (_, i) => ({ id: 5916 - i }))
  const rows = manifestHistory(many, [{ ...compaction, a: 5900 }])
  assert.equal(rows.length, historyLimit)
  assert.equal(rows.at(-1).previous, many[50])
  assert.equal(rows[0].kind, 'other')
  assert.equal(rows[1].kind, 'other')
  const [gap] = manifestHistory([versions[0], versions[3]], [{ ...compaction, a: 5913 }])
  assert.equal(gap.kind, 'other')
  assert.match(gap.title, /#5913/)
  assert.deepEqual(manifestHistory([], []), [])
  assert.equal(manifestHistory([versions[0]], [compaction])[0].previous, undefined)
})

test('crossing comparison endpoints follows the next retained ID', () => {
  const vs = [{ id: 15 }, { id: 10 }, { id: 5 }, { id: 2 }]
  assert.deepEqual(comparePair(vs, 5, 15, 'from'), { from: vs[2], to: vs[0] })
  assert.deepEqual(comparePair(vs, 10, 10, 'from'), { from: vs[1], to: vs[0] })
  assert.deepEqual(comparePair(vs, 10, 5, 'to'), { from: vs[3], to: vs[2] })
})

test('pages of 50 follow retained IDs without skipping the baseline or showing it twice', () => {
  const ids = Array.from({ length: 101 }, (_, i) => ({ id: 5 * i + 1 }))
  const desc = [...ids].reverse()
  const first = desc.slice(0, 51)
  const second = desc.slice(50, 101)
  const last = desc.slice(100)
  assert.deepEqual(manifestPage(first, ids), { range: '1–50 of 101', newer: undefined, older: 251 })
  assert.deepEqual(manifestPage(second, ids, 251), { range: '51–100 of 101', newer: undefined, older: 1 })
  assert.deepEqual(manifestPage(last, ids, 1), { range: '101–101 of 101', newer: 251, older: undefined })
  const all = [first, second, last].flatMap(page => manifestHistory(page, []).map(row => row.version))
  assert.deepEqual(all, desc)
  assert.equal(manifestHistory(first, []).at(-1).previous, second[0])
  assert.equal(manifestHistory(last, [])[0].previous, undefined)
})

test('older pages stay anchored through writes and missing or pruned listing entries', () => {
  const ids = Array.from({ length: 120 }, (_, i) => ({ id: i + 1 }))
  const page = [...ids].reverse().slice(50, 101)
  const anchor = page[0].id
  const newer = ids.concat({ id: 121 }, { id: 122 })
  assert.deepEqual(manifestPage(page, newer, anchor), { range: '53–102 of 122', newer: 120, older: 20 })
  assert.deepEqual(manifestPage(page, [], anchor), { range: '50', newer: undefined, older: 20 })
  assert.equal(manifestPage(page.slice(1), ids.filter(v => v.id !== anchor), anchor).range, '51–100 of 119')
})

test('equal write times and missing IDs each have their own selectable version slot', () => {
  const data = [...versions, { ...versions[0], id: 12 }]
  for (const width of [260, 1040]) {
    const { points, nearest, slot, labels } = historyLayout(data, 'l0_count', width)
    for (const [i, p] of points.entries()) {
      assert.equal(nearest(p.x - slot * 0.49).version, data[i])
      assert.equal(nearest(p.x + slot * 0.49).version, data[i])
    }
    assert.equal(nearest(-10), points.at(-1))
    assert.equal(nearest(width + 1), points[0])
    assert.equal(labels[0], points[0])
    assert.equal(labels.at(-1), points.at(-1))
  }
})

test('each metric uses proportional bars from zero, with precise sizes in the tooltip', () => {
  for (const metric of Object.keys(metrics)) {
    const { ticks, points } = historyLayout(versions, metric, 1000)
    assert.deepEqual(ticks[0], { label: '0', fraction: 0 })
    assert.equal(ticks.at(-1).fraction, 1)
    const scale = points[0].fraction / versions[0][metric]
    assert.ok(scale > 0)
    for (const p of points) {
      assert.ok(p.fraction <= 1)
      assert.ok(Math.abs(p.fraction - p.version[metric] * scale) < 1e-12)
    }
  }
  const sizes = historyLayout(versions.slice(0, 2), 'est_total_bytes', 340)
  assert.equal(sizes.unit, 'MiB')
  assert.notEqual(sizes.points[0].value, sizes.points[1].value)
})

test('a compaction that empties L0 keeps a selectable slot on a full phone chart', () => {
  const data = Array.from({ length: historyLimit }, (_, i) => ({ id: 100 - i, l0_count: i === 24 ? 0 : 28 }))
  const { points, nearest, slot, ticks } = historyLayout(data, 'l0_count', 260)
  assert.equal(points[24].fraction, 0)
  assert.equal(points[24].value, '0')
  assert.equal(nearest(points[24].x + slot * 0.49).version, data[24])
  assert.equal(nearest(points[24].x - slot * 0.49).version, data[24])
  assert.deepEqual(ticks.map(t => t.label), ['0', '8', '16', '24', '32'])
})

test('empty, zero and flat series have finite scales and distinct tick labels', () => {
  for (const n of [0, 1, 12, 1023, 1024, 2 ** 41]) {
    const chart = historyLayout([{ est_total_bytes: n }], 'est_total_bytes', 320)
    assert.ok(chart.points[0].fraction >= 0 && chart.points[0].fraction <= 1)
    assert.equal(new Set(chart.ticks.map(t => t.label)).size, chart.ticks.length)
    assert.ok(chart.ticks.length >= 2 && chart.ticks.length <= 5)
  }
  assert.equal(historyLayout([], 'sst_count', 320).nearest(0), undefined)
})
