import assert from 'node:assert/strict'
import test from 'node:test'
import { walLayout } from '../src/lib/wal.ts'
import {
  comparePair, historyLayout, historyLimit, historyWindow, isSizeMetric, manifestHistory, manifestPage,
  metrics, signedChange, sizeMetrics,
} from '../src/lib/manifestHistory.ts'

const versions = [5916, 5915, 5914, 5913].map((id, i) => ({
  id, last_modified: '2026-12-15T05:03:45.000Z',
  l0_count: [10, 18, 18, 14][i], sorted_run_count: i === 0 ? 27 : 25,
  sst_count: i < 3 ? 118 : 114, checkpoint_count: i < 2 ? 104 : 103,
  est_total_bytes: [106320301, 106321038, 106321038, 106194935][i],
  manifest_size_bytes: [36738, 36610, 36512, 36600][i],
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

const start = Date.parse('2026-12-15T17:45:00.000Z')
const sequence = (n, interval = 1000) => Array.from({ length: n }, (_, i) => ({
  ...versions[0], id: i + 1, last_modified: new Date(start + i * interval).toISOString(),
}))

test('the same writes get the same clock ticks and bar geometry on Manifests and WAL', () => {
  const ids = sequence(180).reverse()
  const rows = manifestHistory(ids, [], ids.length)
  const files = ids.map(v => ({ ...v, size_bytes: 1024 }))
  const geometry = layout => layout.bars.map(({ id, x, width }) => [id, x, width])
  for (const width of [260, 1040]) {
    for (const range of [30, 60, 180, 'All']) {
      const history = historyLayout(rows, 'l0_count', range, width)
      const wal = walLayout(files, 178, Date.parse(ids[0].last_modified), range, width)
      assert.deepEqual(history.labels, wal.labels)
      assert.deepEqual(geometry(history), geometry(wal))
    }
  }
})

test('chart windows follow the newest timestamp on each page independently of 50-row pagination', () => {
  const ids = sequence(350)
  for (const end of [undefined, 233, 33]) {
    for (const range of [30, 60, 180, 'All']) {
      const { limit, clipped } = historyWindow(ids, end, range)
      assert.equal(clipped, false)
      const page = ids.slice(0, end).reverse().slice(0, limit + 1)
      const rows = manifestHistory(page, [], limit)
      const chart = historyLayout(rows, 'l0_count', range, 1040)
      const newest = end ?? ids.length
      const count = range === 'All' ? newest : Math.min(newest, range)
      assert.equal(chart.bars.length, count)
      assert.equal(chart.bars.at(-1).id, newest)
      assert.equal(chart.bars[0].id, newest - count + 1)
      assert.equal(chart.bars[0].row.previous?.id, newest > count ? newest - count : undefined)
      assert.equal(manifestPage(page, ids, end).older, newest > historyLimit ? newest - historyLimit : undefined)
      assert.ok(chart.labels.every(l => l.text.includes(':') && !l.text.includes('#')))
    }
  }
})

test('chart reads are bounded at 500 summaries including a predecessor', () => {
  const ids = sequence(1000, 10)
  assert.deepEqual(historyWindow(ids, undefined, 'All'), { limit: 499, clipped: true })
  assert.deepEqual(historyWindow(ids, undefined, 180), { limit: 499, clipped: true })
  assert.deepEqual(historyWindow(ids, 0, 180), { limit: 50, clipped: false })
  assert.deepEqual(historyWindow([], undefined, 'All'), { limit: 50, clipped: false })
})

test('equal and near-simultaneous writes stay selectable in chronological order across retention gaps', () => {
  const data = [...versions, { ...versions[0], id: 12, last_modified: '2026-12-14T01:15:00Z' }]
  data[0] = { ...data[0], last_modified: '2026-12-15T05:03:45.002Z' }
  for (const width of [260, 1040]) {
    const { bars, nearest, gaps } = historyLayout(manifestHistory(data, []), 'l0_count', 'All', width)
    assert.deepEqual(bars.map(b => b.id), [12, 5913, 5914, 5915, 5916])
    assert.equal(gaps.length, 1)
    assert.equal(nearest(gaps[0].x + gaps[0].width / 2), undefined)
    for (const bar of bars) {
      assert.equal(nearest(bar.x), bar.id)
      assert.ok(bar.width > 0 && bar.x >= 0 && bar.x <= width)
    }
  }
})

test('each metric uses proportional bars from zero, with precise sizes in the tooltip', () => {
  for (const metric of Object.keys(metrics)) {
    const { ticks, bars } = historyLayout(manifestHistory(versions, []), metric, 180, 1000)
    assert.deepEqual(ticks[0], { value: '0', fraction: 0 })
    const scale = bars[0].fraction / bars[0].row.version[metric]
    assert.ok(scale > 0)
    for (const bar of bars) {
      assert.ok(bar.fraction <= 1)
      assert.ok(Math.abs(bar.fraction - bar.row.version[metric] * scale) < 1e-12)
    }
  }
  const sizes = historyLayout(manifestHistory(versions.slice(0, 2), []), 'est_total_bytes', 180, 340)
  assert.equal(sizes.unit, 'MiB')
  assert.notEqual(sizes.bars[0].value, sizes.bars[1].value)
})

test('manifest bytes can change while the LSM stays the same', () => {
  const rows = manifestHistory(versions.slice(1, 3), [])
  assert.deepEqual(Object.keys(metrics).filter(isSizeMetric), [...sizeMetrics])
  assert.deepEqual(sizeMetrics.map(key => metrics[key]), ['LSM size', 'Manifest size'])
  const tree = historyLayout(rows, 'est_total_bytes', 180, 1040)
  const file = historyLayout(rows, 'manifest_size_bytes', 180, 1040)
  assert.equal(tree.unit, 'MiB')
  assert.equal(file.unit, 'KiB')
  assert.equal(tree.bars[0].fraction, tree.bars[1].fraction)
  assert.ok(file.bars[0].fraction < file.bars[1].fraction)
  const { version, previous } = rows[0]
  const changes = sizeMetrics.map(k => signedChange(version[k] - previous[k], true))
  assert.deepEqual(changes, ['—', '+98 B'])
})

test('a compaction that empties L0 keeps a selectable bar on a phone', () => {
  const data = sequence(80).reverse()
  data[24].l0_count = 0
  const { bars, nearest } = historyLayout(manifestHistory(data, [], 80), 'l0_count', 180, 260)
  const bar = bars.find(b => b.id === data[24].id)
  assert.equal(bar.fraction, 0)
  assert.equal(bar.value, '0')
  assert.equal(nearest(bar.x + bar.width / 2), bar.id)
  assert.equal(nearest(bar.x - bar.width / 2), bar.id)
  assert.equal(nearest(5), undefined)
})

test('empty, undated, zero and flat series have finite scales and distinct tick labels', () => {
  for (const n of [0, 1, 12, 1023, 1024, 2 ** 41]) {
    const rows = manifestHistory([{ ...versions[0], est_total_bytes: n }], [])
    const chart = historyLayout(rows, 'est_total_bytes', 180, 320)
    assert.ok(chart.bars[0].fraction >= 0 && chart.bars[0].fraction <= 1)
    assert.equal(new Set(chart.ticks.map(t => t.value)).size, chart.ticks.length)
    assert.ok(chart.ticks.length >= 2 && chart.ticks.length <= 5)
  }
  const large = manifestHistory([{ ...versions[0], sst_count: 2000 }], [])
  const { ticks } = historyLayout(large, 'sst_count', 180, 320)
  assert.equal(new Set(ticks.map(t => t.value)).size, ticks.length)
  for (const rows of [[], manifestHistory([{ id: 17 }], [])]) {
    const chart = historyLayout(rows, 'sst_count', 'All', 320)
    assert.equal(chart.nearest(0), undefined)
    assert.equal(chart.bars.length, 0)
  }
})
