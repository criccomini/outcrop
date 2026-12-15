import assert from 'node:assert/strict'
import test from 'node:test'
import { walAge, walLayout, walPageStart } from '../src/lib/wal.ts'

const end = Date.parse('2026-12-15T04:21:12.053Z')
const file = (id, age, size = 43581) => ({
  id, size_bytes: size, last_modified: new Date(end - 1000 * age).toISOString(),
})

test('the WAL chart uses the listing time and the file IDs for replay status', () => {
  const files = [
    file(9754, 5), file(9753, 6, 43835), file(9752, 7), file(9751, 30), file(9750, 40),
  ]
  const chart = walLayout(files, 9752, end, 30, 600)
  assert.deepEqual(chart.bars.map(b => b.file.id), [9752, 9753, 9754])
  assert.deepEqual(chart.bars.map(b => b.pending), [false, true, true])
  assert.ok(chart.bars[0].x < chart.marker && chart.marker < chart.bars[1].x)
  assert.equal(chart.nearest(chart.bars[2].x), 9754)
  assert.equal(chart.nearest(10), undefined)
  assert.equal(chart.unit, 'KiB')
  assert.ok(chart.top > 43835)
  assert.equal(walLayout(files, 9752, end, 60, 600).bars.length, 5)
  assert.equal(files[0].id, 9754)
})

test('out-of-order uploads retain their status without a false time boundary', () => {
  const files = [file(5, 2), file(4, 5), file(3, 3), file(2, 1)]
  const chart = walLayout(files, 3, end, 30, 600)
  assert.deepEqual(chart.bars.map(b => b.file.id), [4, 3, 5, 2])
  assert.deepEqual(chart.bars.map(b => b.pending), [true, false, true, false])
  assert.equal(chart.marker, undefined)
})

test('equal timestamps share space, and a quiet WAL has a finite empty chart', () => {
  const files = [file(5, 0, 0), file(4, 0, 0), file(3, 0, 0)]
  const chart = walLayout(files, 4, end, 180, 275)
  assert.deepEqual(chart.bars.map(({ x }) => chart.nearest(x)), [3, 4, 5])
  assert.ok(chart.bars[1].x < chart.marker && chart.marker < chart.bars[2].x)
  assert.ok(chart.ticks.every((t) => Number.isFinite(t.value)))
  const empty = walLayout(files, 5, end + 180000, 180, 275)
  assert.equal(empty.bars.length, 0)
  assert.equal(empty.marker, undefined)
  assert.equal(empty.nearest(0), undefined)
})

test('file pages follow new writes only at the top, and handle GC gaps', () => {
  const files = [12, 10, 8, 6, 3, 1].map(id => file(id, 12 - id))
  assert.equal(walPageStart(files, undefined, 3), 0)
  assert.equal(walPageStart(files, 8, 3), 2)
  assert.equal(walPageStart([file(13, 0), ...files], 8, 3), 3)
  assert.equal(walPageStart(files, 7, 3), 3)
  assert.equal(walPageStart(files.slice(0, 4), 1, 3), 1)
  assert.equal(walPageStart([], 1, 3), 0)
})

test('relative write times include seconds for recent files and tolerate clock skew', () => {
  for (const [age, text] of [[-1, '0s ago'], [5, '5s ago'], [60, '1m ago'], [73, '1m 13s ago'], [3600, '1h ago'], [86400, '1d ago']]) {
    assert.equal(walAge(file(1, age).last_modified, end), text)
  }
})

test('All keeps both endpoints, breaks up long retention gaps and keeps old files selectable', () => {
  const files = [file(50, 1), file(46, 2), file(40, 300), file(9, 8000), file(1, 12000, 975000)]
  for (const width of [210, 1040]) {
    const chart = walLayout(files, 46, end, 'All', width)
    assert.deepEqual(chart.bars.map(b => b.file.id), [1, 9, 40, 46, 50])
    assert.deepEqual(chart.bars.map(b => chart.nearest(b.x)), [1, 9, 40, 46, 50])
    assert.equal(chart.gaps.length, 2)
    for (const gap of chart.gaps) {
      assert.equal(chart.nearest(gap.x + gap.width / 2), undefined)
    }
    assert.ok(chart.marker > chart.bars[3].x && chart.marker < chart.bars[4].x)
    assert.equal(chart.log, true)
    assert.equal(chart.fraction(0), 0)
    assert.equal(chart.fraction(chart.top), 1)
    assert.ok(chart.fraction(43581) > 43581 / chart.top)
    assert.ok(chart.labels.every(l => l.x >= 0 && l.x <= width))
  }
  assert.equal(walLayout(files, 46, end, 180, 600).log, false)
})

test('All handles a single old timestamp and no retained files', () => {
  for (const files of [[], [file(1, 10000)], [file(2, 10000), file(1, 10000)]]) {
    const chart = walLayout(files, 1, end, 'All', 260)
    assert.equal(chart.bars.length, files.length)
    assert.ok(chart.bars.every(b => Number.isFinite(b.x) && chart.nearest(b.x) === b.file.id))
    assert.equal(chart.gaps.length, 0)
  }
})
