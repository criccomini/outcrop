import { randomUUID } from 'node:crypto'
import { open, rename, rm } from 'node:fs/promises'
import sharp from 'sharp'

const maxDuration = 0xffffff // WebP stores frame durations in 24 bits.

// All payloads below have even lengths, including the padding Sharp supplies
// on each standalone VP8L chunk.
function chunk(name, size) {
  const bytes = Buffer.alloc(8 + size)
  bytes.write(name)
  bytes.writeUInt32LE(size, 4)
  return bytes
}

function header(width, height) {
  const extended = chunk('VP8X', 10)
  extended[8] = 0x02 // animation
  extended.writeUIntLE(width - 1, 12, 3)
  extended.writeUIntLE(height - 1, 15, 3)
  const animation = chunk('ANIM', 6)
  animation.fill(255, 8, 12) // white background, loop count zero (forever)
  return Buffer.concat([Buffer.from('RIFF....WEBP'), extended, animation])
}

// Each input is opaque, so the all-zero previous buffer forces a full first
// frame. Later frames overlay only changed pixels, leaving holes transparent.
async function delta(current, previous, width, height) {
  const rgba = new Uint8Array(current.buffer)
  let left = width, top = height, right = -1, bottom = -1, changed = 0
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      if (rgba[i * 4 + 3] !== 255) throw new Error('Expected opaque RGBA frames')
      if (current[i] === previous[i]) continue
      left = Math.min(left, x)
      right = Math.max(right, x)
      top = Math.min(top, y)
      bottom = y
      changed++
    }
  }
  if (!changed) return

  // WebP stores offsets in units of two pixels. Round out to include odd edges.
  left &= ~1
  top &= ~1
  const w = right - left + 1, h = bottom - top + 1
  const pixels = new Uint32Array(w * h)
  for (let y = 0; y < h; y++) {
    const start = (top + y) * width + left
    for (let x = 0; x < w; x++) {
      const i = start + x
      if (current[i] !== previous[i]) pixels[y * w + x] = current[i]
    }
  }

  const raw = { width: w, height: h, channels: 4 }
  const image = await sharp(Buffer.from(pixels.buffer), { raw }).webp({ lossless: true }).toBuffer()
  // Keep the VP8L chunk, including its size and padding. Drop RIFF/WEBP.
  const payload = image.subarray(12)
  if (payload.toString('ascii', 0, 4) !== 'VP8L') throw new Error('Expected lossless WebP')
  const blend = changed < pixels.length
  const frame = chunk('ANMF', 16 + payload.length)
  frame.writeUIntLE(left / 2, 8, 3)
  frame.writeUIntLE(top / 2, 11, 3)
  frame.writeUIntLE(w - 1, 14, 3)
  frame.writeUIntLE(h - 1, 17, 3)
  frame[23] = blend ? 0 : 2 // overlay transparent patches, replace opaque ones
  payload.copy(frame, 24)
  return { frame, blend }
}

async function writeAnimation(file, frames, width, height) {
  let current = new Uint32Array(width * height)
  let previous = new Uint32Array(width * height)
  const prefix = header(width, height)
  await file.writeFile(prefix)
  let size = prefix.length, pending, duration = 0

  // Hold just the last encoded patch so identical frames can extend its duration.
  for await (const { rgba, ms } of frames) {
    if (!Buffer.isBuffer(rgba) || rgba.length !== current.byteLength) {
      throw new Error(`Expected an RGBA buffer of ${current.byteLength} bytes`)
    }
    if (!Number.isInteger(ms) || ms < 1 || ms > maxDuration) {
      throw new RangeError('Expected a positive 24-bit frame duration in milliseconds')
    }
    new Uint8Array(current.buffer).set(rgba)
    const patch = await delta(current, previous, width, height)
    if (patch || duration + ms > maxDuration) {
      if (pending) await file.writeFile(pending)
      // When a hold exceeds 24 bits, replay the same patch for the extra time.
      if (patch) pending = patch.frame
      if (patch?.blend) prefix[20] |= 0x10 // VP8X alpha flag
      size += pending.length
      duration = 0
    }
    duration += ms
    pending.writeUIntLE(duration, 20, 3)
    ;[current, previous] = [previous, current]
  }
  if (!pending) throw new Error('Cannot encode an empty animation')
  await file.writeFile(pending)
  prefix.writeUInt32LE(size - 8, 4)
  const { bytesWritten } = await file.write(prefix, 0, prefix.length, 0)
  if (bytesWritten !== prefix.length) throw new Error('Incomplete WebP header')
}

// Accept a sync or async iterable of { rgba: Buffer, ms: number }. The renderer
// may reuse its buffer between yields. Keep any previous tour intact on error.
export async function encode(frames, width, height, outputPath) {
  if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 16383)) {
    throw new RangeError('WebP dimensions must be integers from 1 to 16383')
  }
  const temp = `${outputPath}.${randomUUID()}.tmp`
  const file = await open(temp, 'wx')
  try {
    await writeAnimation(file, frames, width, height).finally(() => file.close())
    await rename(temp, outputPath)
  } finally {
    await rm(temp, { force: true })
  }
}
