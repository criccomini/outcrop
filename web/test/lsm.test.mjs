import assert from 'node:assert/strict'
import test from 'node:test'
import { layoutLevels } from '../src/lib/lsm.ts'
import { formatEffectiveRange, sharedKeyPrefix } from '../src/lib/range.ts'

const key = (hex) => ({ hex })
const edges = ['00', '20', '40', '60', '80'].map(key)

test('key span highlights differences without splitting a character or hex byte', () => {
  const text = (utf8) => ({ utf8, hex: Buffer.from(utf8).toString('hex') })
  assert.equal(sharedKeyPrefix(text('t00/user:00000000'), text('t00/user:67087624')), 't00/user:')
  assert.equal(sharedKeyPrefix(text('a/🐬'), text('a/🐵')), 'a/')
  assert.equal(sharedKeyPrefix(key('ff11'), key('ff12')), '0xff')
  assert.equal(sharedKeyPrefix(text('0xff'), key('ff12')), '')
  assert.equal(sharedKeyPrefix(key(''), key('ff')), '')
  assert.equal(sharedKeyPrefix(text('one'), text('one')), '')
})

function sst(id, start, end) {
  return { ulid: id, view_id: id, est_bytes: 100, first_key: key(start), last_key: key(end) }
}

function layout(ssts, keys = edges) {
  return layoutLevels([{ label: 'L0', is_l0: true, ssts }], keys)[0]
}

test('overlaps split in manifest order and disjoint SSTs can share a row', () => {
  const { rows, files } = layout([
    sst('right', '60', '80'),
    sst('wide', '00', '80'),
    sst('left', '00', '20'),
    sst('touches', '20', '60'),
  ])
  assert.deepEqual(rows.map(row => row.map(b => b.sst.ulid)), [
    ['right', 'left'], ['wide'], ['touches'],
  ])
  assert.equal(files[2], rows[0][1])
  assert.deepEqual(files.map(b => [b.left, b.right]), [[75, 100], [0, 100], [0, 25], [25, 75]])
})

test('the split accounts for both real overlap and collisions after rank scaling', () => {
  // The first end and the next start both round to the 40 edge.
  assert.equal(layout([sst('a', '00', '55'), sst('b', '50', '80')]).rows.length, 2)
  const { rows } = layout([sst('a', '01', '02'), sst('b', '03', '04')])
  assert.equal(rows.length, 2)
  assert.ok(rows[0][0].right > rows[0][0].left)
})

test('projection boundaries determine the rows and each view keeps its own identity', () => {
  const file = sst('shared', '00', '80')
  const left = { ...file, view_id: 'a', visible_range: { end: { key: key('40'), inclusive: false } } }
  const right = { ...file, view_id: 'b', visible_range: { start: { key: key('40'), inclusive: true } } }
  const { files, rows } = layout([left, right, sst('other', '00', '80')])
  assert.deepEqual(rows[0].map(b => b.sst.view_id), ['a', 'b'])
  assert.deepEqual(files.map(b => b.sizeWeight), [50, 50, 100])
  assert.equal(formatEffectiveRange(left), '[0x00 … 0x40)')
  left.visible_range.end.inclusive = true
  assert.equal(layout([left, right]).rows.length, 2)
})

test('repeated edges anchor at their first occurrence and single keys fit at the right edge', () => {
  const keys = ['00', '20', '20', '20', '40'].map(key)
  const { files } = layout([sst('a', '20', '40'), sst('b', '40', '40')], keys)
  assert.equal(files[0].left, 25)
  assert.ok(files[1].left < files[1].right)
  assert.equal(files[1].right, 100)
})

test('missing or empty ranges keep size bars, and histogram-only levels stay aggregated', () => {
  const missing = { ...sst('missing', '00', '40'), first_key: undefined }
  const empty = { ...sst('empty', '00', '40'), visible_range: { start: { key: key('40'), inclusive: false } } }
  const { files, rows } = layout([missing, empty], [])
  assert.equal(files.length, 2)
  assert.equal(rows.length, 0)
  assert.equal(formatEffectiveRange(missing), 'unknown range')
  assert.equal(formatEffectiveRange(empty), 'empty range')
  assert.equal(layout(undefined).files, undefined)
  assert.deepEqual(layout([]).files, [])
})
