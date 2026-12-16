import { W, H, circ, hero, light, path, peach, progress, rect, shell, stars, sun, surf, txt } from './art.mjs'
import { ease, metricsStart, panel, timeline } from './timeline.mjs'

const { x, y, width, height } = panel
const overviewCommand = 'curl -s localhost:8333/api/dbs/us-east:sessions/overview |'
const fields = ['db_path', 'manifest_id', 'sst_count', 'checkpoint_count']
const jq = `  jq '{${fields.join(', ')}}'`
const metricsCommand = "curl -s localhost:8333/metrics | grep '^slatedb_up{'"

function terminal(ctx, typed, overview, metrics) {
  const white = '#e7eef0'
  const muted = '#a0b2ba'
  const blue = '#9cd4e5'
  const green = '#99dcc0'
  const code = (s, x, y, color = white) => txt(ctx, s, x, y, 25, 'Mono', color)
  const label = (s, y) => txt(ctx, s, 40, y, 25, 'Medium', peach, -0.5)

  function prompt(command, y, count, continuation = false) {
    if (!continuation) code('$', 37, y, peach)
    const text = command.slice(0, count)
    const quote = text.indexOf("'")
    // The fractional offset preserves the caret's antialiasing on the second line.
    let x = continuation ? 76.01 : 76
    if (quote < 0) {
      x += code(text, x, y)
    } else {
      x += code(text.slice(0, quote), x, y)
      x += code(text.slice(quote), x, y, green)
    }
    if (count <= command.length) rect(ctx, x + 3, y - 22, 12, 26, peach)
  }

  rect(ctx, 0, 0, width, height, '#172935')
  rect(ctx, 0, 0, width, 2, '#344551')
  rect(ctx, 0, height - 2, width, 2, '#344551')
  label('Read the overview as JSON', 47)
  txt(ctx, 'OpenAPI 3.1', width - 40, 47, 19, 'Mono', muted, 0, 'right')
  prompt(overviewCommand, 94, typed)
  if (typed > overviewCommand.length) prompt(jq, 126, typed - overviewCommand.length, true)
  if (typed > overviewCommand.length + jq.length) {
    code('{', 76, 166, muted)
    fields.forEach((key, i) => {
      const value = overview[key]
      const y = 197 + 31 * i
      let x = 106
      x += code(JSON.stringify(key), x, y, blue)
      x += code(': ', x, y, muted)
      x += code(JSON.stringify(value), x, y, typeof value === 'string' ? green : peach)
      if (i < fields.length - 1) code(',', x, y, muted)
    })
    code('}', 76, 321, muted)
  }

  rect(ctx, 40, 352, width - 80, 1.5, '#41535d')
  label('Scrape Prometheus metrics', 403)
  if (typed >= metricsStart) prompt(metricsCommand, 448, typed - metricsStart)
  if (typed > metricsStart + metricsCommand.length) {
    metrics.trim().split('\n').forEach((line, i) => {
      const [, db, up] = line.match(/^slatedb_up\{db=(.+)\} ([01])$/)
      const y = 494 + i * 32
      let x = 76
      x += code('slatedb_up', x, y, blue)
      x += code('{db=', x, y, muted)
      x += code(db, x, y, green)
      x += code('} ', x, y, muted)
      code(up, x, y, peach)
    })
  }
}

function content(ctx, { name, view }, shots, overview, metrics) {
  if (name.startsWith('terminal')) {
    terminal(ctx, Number(name.slice('terminal'.length)), overview, metrics)
    return
  }

  const image = shots[name]
  if (!image) throw new Error(`Missing tour screenshot: ${name}`)
  const { dpr } = view
  ctx.imageSmoothingQuality = 'high'
  if (name === 'wal-file' || name === 'bardetail') {
    // File drawers start at the top of the page. Keep the chart underneath
    // aligned with its previous crop while sliding in the right-hand panel.
    const chart = name === 'wal-file' ? shots.wal : image
    const top = name === 'wal-file' ? 66 : 58
    const split = 600
    ctx.drawImage(chart, view.x * dpr, top * dpr, split, height, 0, 0, split, height)
    ctx.drawImage(image, view.x * dpr + split, 0, width - split, height, split, 0, width - split, height)
    const shadow = ctx.createLinearGradient(split - 33, 0, split, 0)
    shadow.addColorStop(0, '#17253600')
    shadow.addColorStop(1, '#17253612')
    rect(ctx, split - 33, 0, 33, height, shadow)
  } else {
    const w = view.width * dpr
    ctx.drawImage(image, view.x * dpr, view.y * dpr, w, w * height / width, 0, 0, width, height)
  }
}

const arrow = 'M0 0 L8 34 L15.8 24.5 L24.2 39.6 L31 35.7 L22.3 21.3 L34.6 19Z'

function pointer(ctx, { cursor, alpha = 1, pulse = 0 }) {
  if (!cursor) return
  ctx.save()
  ctx.translate(Math.round(cursor[0]), Math.round(cursor[1]))
  ctx.globalAlpha = alpha
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'
  if (pulse) {
    circ(ctx, 0, 0, 9 + pulse * 32, `rgba(213,89,28,${(1 - pulse) * 0.28})`)
    circ(ctx, 0, 0, 7 + pulse * 40, `rgba(224,94,30,${1 - pulse})`, 4)
  }
  const scale = (1 - 0.22 * Math.sin(pulse * Math.PI)) * 0.95
  ctx.scale(scale, scale)
  ctx.shadowOffsetY = 2.5
  ctx.shadowColor = '#09162155'
  ctx.shadowBlur = 4
  path(ctx, arrow, '#ffffff', 6.3)
  ctx.shadowColor = 'transparent'
  path(ctx, arrow, '#101b26', 1.3)
  path(ctx, arrow, '#101b26')
  ctx.restore()
}

function glints(ctx, t) {
  stars.forEach(([x, y, size], i) => {
    const phase = (t + 0.28 * i) % 1
    if (phase > 0.55) return
    ctx.save()
    ctx.globalAlpha = Math.sin(Math.PI * phase / 0.55)
    ctx.translate(x, y)
    const r = size * (1 + ctx.globalAlpha * 1.2)
    path(ctx, `M0 -${r} L1.5 -1.5 L${r} 0 L1.5 1.5 L0 ${r} L-1.5 1.5 L-${r} 0 L-1.5 -1.5Z`, light)
    ctx.restore()
  })

  const phase = (t - 0.05) / 0.83
  if (phase <= 0 || phase >= 1) return
  const theta = 2.76 + 3.68 * ease(phase)
  const r = sun.radius + 21
  ctx.save()
  ctx.lineCap = 'round'
  ctx.beginPath()
  ctx.arc(sun.x, sun.y, r, Math.max(2.76, theta - 0.28), theta)
  ctx.strokeStyle = peach
  ctx.lineWidth = 2.5
  ctx.stroke()
  circ(ctx, sun.x + r * Math.cos(theta), sun.y + r * Math.sin(theta), 4, light)
  ctx.restore()
}

function highlight(ctx, { box, opacity, fading }) {
  const [x, y, w, h] = box
  ctx.save()
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, 8)
  ctx.fillStyle = '#cf62310e'
  ctx.globalAlpha = opacity
  ctx.fill()
  ctx.strokeStyle = '#cf6231'
  ctx.lineWidth = 3
  ctx.lineCap = 'round'
  const perimeter = 2 * (w + h) - 10
  if (!fading) ctx.setLineDash([perimeter * opacity, perimeter * 1.1])
  ctx.stroke()
  ctx.restore()
}

function drawPanel(ctx, image, reveal = width) {
  ctx.save()
  ctx.beginPath()
  ctx.roundRect(x, y, width, height, 14)
  ctx.clip()
  if (reveal < width) {
    ctx.beginPath()
    ctx.rect(x + width - reveal, y, reveal, height)
    ctx.clip()
  }
  ctx.drawImage(image, x, y)
  ctx.restore()
}

function scene(ctx, frame, backdrop, image, duration) {
  ctx.drawImage(backdrop, 0, 0)
  if (frame.chapter < 0) return glints(ctx, frame.glint)
  const fraction = (frame.offset + frame.ms / 2) / duration
  const filled = Math.max(2, Math.round(fraction * progress.width))
  rect(ctx, progress.x + frame.chapter * progress.pitch, progress.y, filled, progress.height, peach, 2)
  drawPanel(ctx, image)
  if (frame.box) highlight(ctx, frame)
  pointer(ctx, frame)
}

function wipe(ctx, { t, transition }, draw) {
  const cover = transition === 'cover'
  const slant = cover ? 310 : 90
  const stroke = cover ? 46 : 8
  const x = (W + slant + stroke) * t - stroke
  ctx.save()
  ctx.beginPath()
  ctx.moveTo(0, 0)
  ctx.lineTo(x, 0)
  ctx.lineTo(x - slant, H)
  ctx.lineTo(0, H)
  ctx.closePath()
  ctx.clip()
  draw()
  ctx.restore()
  if (cover) {
    const stripes = ['#e8905e', '#ad5437', '#653a34']
    stripes.forEach((color, i) => {
      path(ctx, `M${x + i * 15} 0h16L${x - slant + i * 15 + 16} ${H}h-16Z`, color)
    })
  } else {
    path(ctx, `M${x} 0L${x - slant} ${H}`, peach, stroke)
  }
}

// Keep a single cropped shot and chapter background. A transition also
// needs the last fully rendered frame of the outgoing scene.
export function* frames({ shots, points, overview, metrics }) {
  const { frames: plan, durations } = timeline(points)
  const [canvas, ctx] = surf()
  const [outgoing, snapshot] = surf()
  const [image, crop] = surf(width, height)
  const cover = hero()
  let backdrop, previous
  for (const frame of plan) {
    const { chapter, name, ms } = frame
    if (frame.first) snapshot.drawImage(canvas, 0, 0)
    if (chapter !== previous?.chapter) backdrop = chapter < 0 ? cover : shell(chapter)
    if (chapter >= 0 && (name !== previous?.name || frame.view !== previous.view)) {
      content(crop, frame, shots, overview, metrics)
    }

    const draw = () => scene(ctx, frame, backdrop, image, durations[chapter])
    if (frame.transition && frame.t < 1) {
      ctx.drawImage(outgoing, 0, 0)
      if (frame.transition === 'drawer') drawPanel(ctx, image, Math.round(frame.width * frame.t))
      else wipe(ctx, frame, draw)
    } else {
      draw()
    }
    previous = frame
    yield { rgba: canvas.data(), ms, name, chapter }
  }
}
