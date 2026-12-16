import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import sharp from 'sharp'
import { W, H } from './art.mjs'
import { capture } from './capture.mjs'
import { encode } from './encode.mjs'
import { frames } from './film.mjs'

const docs = join(import.meta.dirname, '../../docs')
const animation = join(docs, 'demo.webp')
const poster = join(docs, 'demo-poster.webp')
const data = JSON.parse(gunzipSync(await readFile(new URL('./api.json.gz', import.meta.url))))
const scene = await capture(data)

// The renderer reuses the same canvas. Copy the cover while it's still on it.
let cover, elapsed = 0
function* render() {
  for (const frame of frames(scene)) {
    cover ??= Buffer.from(frame.rgba)
    elapsed += frame.ms
    yield frame
  }
}

console.log('Encoding the tour and its reduced-motion poster')
await encode(render(), W, H, animation)
const raw = { width: W, height: H, channels: 4 }
await writeFile(poster, await sharp(cover, { raw }).webp({ lossless: true }).toBuffer())
const mb = (await stat(animation)).size / 1e6
console.log(`Wrote docs/demo.webp (${elapsed / 1000}s, ${mb.toFixed(2)} MB) and docs/demo-poster.webp`)
