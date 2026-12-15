import assert from 'node:assert/strict'
import test from 'node:test'
import { matchRoutes } from 'react-router-dom'
import { findCompactionVersion, parseCompactionVersion } from '../src/lib/compactions.ts'
import { dbLabel, dbSplat, dbUrl, parseDbRoute } from '../src/lib/dbroute.ts'
import { classify, isFlushOrBookkeeping } from '../src/lib/feed.ts'
import { manifestTotals, summarizeDiff } from '../src/lib/manifest.ts'

const shared = { ulid: 'A', view_id: 'left', est_bytes: 100 }
const split = { ...shared, view_id: 'right' }
const other = { ulid: 'B', view_id: 'B', est_bytes: 20 }

test('manifest totals count views across root and segments but charge each file once', () => {
  const segments = [
    { tree: { l0: [shared], runs: [] } },
    { tree: { l0: [], runs: [{ ssts: [split, other] }] } },
  ]
  const tree = { l0: [], runs: [] }
  assert.deepEqual(manifestTotals({ tree, segments }), {
    l0Count: 1, runCount: 1, count: 3, bytes: 120,
  })
  tree.l0.push({ ...other, view_id: 'root' })
  assert.deepEqual(manifestTotals({ tree, segments }), {
    l0Count: 2, runCount: 1, count: 4, bytes: 120,
  })
  assert.deepEqual(manifestTotals({ tree: { ...tree, total_bytes: 20 }, segments: [] }), {
    l0Count: 1, runCount: 0, count: 1, bytes: 20,
  })
})

test('manifest diff uses the activity summary for shared SSTs, segments and clones', () => {
  const summary = summarizeDiff({
    l0_added: [], l0_removed: [], runs_added: [], runs_removed: [],
    runs_changed: [{ id: 2, ssts_added: [shared, split], ssts_removed: [other] }],
    segments_added: [{ hex: '61' }], segments_removed: [],
    checkpoints_added: [], checkpoints_changed: [], checkpoints_removed: [],
    external_dbs_added: [], external_dbs_removed: [{ path: 'old' }], scalars: [],
  })
  assert.deepEqual(summary.runs_changed, [{
    id: 2, added: { count: 2, bytes: 100 }, removed: { count: 1, bytes: 20 },
  }])
  assert.equal(isFlushOrBookkeeping(summary), false)
  const { kind, text } = classify(summary)
  assert.equal(kind, 'compaction')
  assert.match(text, /1 segment added/)
  assert.match(text, /1 clone parent unlinked/)
})

test('database switches preserve nested paths and drop DB-specific detail pages', () => {
  const job = '01ARYZ6S41TSV4RRFFQ69G5FAV'
  for (const [page, target] of [
    ['manifests/12', '/manifests'], ['manifests/diff', '/manifests'],
    ['compactions/23', '/compactions'], ['compactions/diff', '/compactions'],
    [`compactions/job/${job}`, '/compactions'], ['activity', '/activity'], ['', ''],
  ]) {
    const route = parseDbRoute('prod', `team/a:b #1/${page}`)
    assert.equal(route.dbId, 'prod:team/a:b #1')
    assert.equal(route.switchPath, target)
    assert.equal(dbUrl('test:other/db', route.switchPath), `/db/test/other/db${target}`)
  }
  assert.equal(parseDbRoute('prod', `db/compactions/job/${job}`).arg, job)
  assert.equal(parseDbRoute('prod').dbId, null)
  assert.equal(dbUrl('prod:team/a:b #1'), '/db/prod/team/a%3Ab%20%231')
})

function routeFor(url) {
  const [{ params }] = matchRoutes([{ path: '/db/:store/*' }], url)
  const { pathname, searchParams } = new URL(url, 'http://localhost')
  return parseDbRoute(params.store, dbSplat(pathname), searchParams)
}

test('literal percent escapes in a DB name are decoded exactly once', () => {
  assert.equal(dbUrl('prod:a%2Fwal'), '/db/prod/a%252Fwal')
  assert.equal(routeFor('/db/prod/a%252Fwal').dbId, 'prod:a%2Fwal')
  assert.equal(routeFor('/db/prod/a%2Fwal').page, 'wal')
  assert.equal(dbSplat('/db/prod/unfinished%'), 'unfinished%')
})

test('store listings, root databases and database names ending in page names are distinct', () => {
  const job = '01ARYZ6S41TSV4RRFFQ69G5FAV'
  assert.equal(routeFor('/db/prod').dbId, null)
  assert.equal(routeFor('/db/prod/').dbId, null)
  assert.equal(dbLabel(''), '(root)')
  assert.equal(dbUrl('prod:'), '/db/prod?overview')
  assert.equal(dbUrl('prod:', '/lsm'), '/db/prod/lsm')
  assert.equal(dbUrl('prod:team/wal'), '/db/prod/team/wal?overview')
  assert.equal(routeFor('/db/prod/team/wal').dbId, 'prod:team')
  for (const path of [
    '', 'wal', 'team/wal', 'team/lsm', 'team/alerts', 'team/activity', 'team/manifests',
    'team/compactions', 'team/checkpoints', 'team/garbage', 'team/manifests/12',
    'team/compactions/diff', `team/compactions/job/${job}`, 'a:b #1?overview/lsm',
    'a%2Fwal', 'a%2fwal', 'a%252Fwal', 'b%2Fc/wal', '100%',
  ]) {
    const id = `prod:${path}`
    for (const [suffix, page] of [
      ['', ''], ['?filter=abc', ''], ['/wal', 'wal'], ['/lsm?sst=ABC', 'lsm'],
      ['/manifests/12', 'manifests/id'], ['/compactions/diff?a=1&b=2', 'compactions/diff'],
      [`/compactions/job/${job}?version=3`, 'compactions/job'],
    ]) {
      const url = dbUrl(id, suffix)
      const route = routeFor(url)
      assert.equal(route.dbId, id, url)
      assert.equal(route.page, page, url)
      assert.equal(url.endsWith(suffix.replace(/^\?/, '')), true)
    }
  }
})

test('compaction versions require a valid decimal integer, including both sides of a diff', () => {
  for (const raw of [null, '', ' ', '-1', '1.2', '2e3', '0x10', 'abc', '9007199254740992']) {
    assert.equal(parseCompactionVersion(raw), undefined)
  }
  assert.equal(parseCompactionVersion('0'), 0)
  assert.equal(parseCompactionVersion('042'), 42)
})

test('a missing compactions version returns null for React Query', () => {
  const version = { id: 10, compactions: [] }
  assert.equal(findCompactionVersion([version], 10), version)
  assert.equal(findCompactionVersion([version], 9), null)
  assert.equal(findCompactionVersion([], 9), null)
})
