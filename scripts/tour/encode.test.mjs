import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { encode } from './encode.mjs'

test('lossless playback preserves odd offsets, reused buffers and duplicate holds', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'outcrop-encode-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const output = join(dir, 'tour.webp')
  const expected = []
  async function* frames() {
    const rgba = Buffer.alloc(5 * 3 * 4, 255)
    expected.push(Buffer.from(rgba))
    yield { rgba, ms: 40 }
    rgba.writeUInt32BE(0x123456ff, 4 * (5 + 3)) // x=3, y=1
    expected.push(Buffer.from(rgba))
    yield { rgba, ms: 50 }
    yield { rgba, ms: 60 }
    rgba.writeUInt32BE(0xaabbccff, 0)
    rgba.writeUInt32BE(0xff8800ff, rgba.length - 4)
    expected.push(Buffer.from(rgba))
    yield { rgba, ms: 70 }
  }

  await encode(frames(), 5, 3, output)
  const animation = sharp(output, { animated: true })
  const { delay, loop } = await animation.metadata()
  assert.deepEqual(delay, [40, 110, 70])
  assert.equal(loop, 0)
  assert.deepEqual(await animation.ensureAlpha().raw().toBuffer(), Buffer.concat(expected))
})
