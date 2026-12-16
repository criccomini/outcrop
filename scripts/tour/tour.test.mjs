import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { W, H } from './art.mjs'

test('the README loops for one minute and the still cover matches its first frame', async () => {
  const docs = join(import.meta.dirname, '../../docs')
  const tour = sharp(join(docs, 'demo.webp'))
  const cover = sharp(join(docs, 'demo-poster.webp'))
  const { width, height, loop, delay } = await tour.metadata()
  assert.deepEqual([width, height], [W, H])
  assert.equal(loop, 0)
  assert.equal(delay.reduce((total, ms) => total + ms, 0), 60_000)
  const poster = await cover.metadata()
  assert.deepEqual([poster.width, poster.height, poster.pages ?? 1], [W, H, 1])
  const pixels = image => image.ensureAlpha().raw().toBuffer()
  assert.ok((await pixels(tour)).equals(await pixels(cover)), 'poster differs from the opening frame')
})
