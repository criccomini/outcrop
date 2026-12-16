import { fileURLToPath } from 'node:url'
import { createCanvas, GlobalFonts, Path2D } from '@napi-rs/canvas'

export const W = 1280
export const H = 840
export const bg = '#101e29'
export const peach = '#ffa473'
export const light = '#fff5df'

export const titles = [
  'Discover databases across stores',
  'Spot a WAL backlog',
  'Check what a restart will replay',
  'Follow flushes and compactions',
  'Compare manifest versions',
  'Watch the LSM tree grow',
  'Inspect key ranges and SSTs',
  'Track compaction output',
  'See what checkpoints retain',
  'Use the API and Prometheus',
]

// Keep the moving highlights and progress bar aligned with the base artwork.
export const sun = { x: 997, y: 276, radius: 135 }
export const stars = [
  [762, 188, 6], [682, 410, 4], [114, 95, 3], [1184, 90, 4],
  [899, 89, 3], [590, 145, 4], [409, 492, 5],
]
const pitch = (W - 2 * 28 + 8) / titles.length
export const progress = { x: 28, y: 824, pitch, width: pitch - 8, height: 4 }

for (const [alias, family, weight] of [
  ['Human', 'inter', 400],
  ['Medium', 'inter', 500],
  ['Mono', 'jetbrains-mono', 500],
  ['Marcellus', 'marcellus', 400],
]) {
  const file = `@fontsource/${family}/files/${family}-latin-${weight}-normal.woff2`
  const font = fileURLToPath(import.meta.resolve(file))
  if (!GlobalFonts.registerFromPath(font, alias)) throw new Error(`Cannot load font ${font}`)
}

export function surf(width = W, height = H) {
  const canvas = createCanvas(width, height)
  return [canvas, canvas.getContext('2d')]
}

export function rect(ctx, x, y, width, height, color, radius = 0) {
  ctx.fillStyle = color
  if (!radius) return ctx.fillRect(x, y, width, height)
  ctx.beginPath()
  ctx.roundRect(x, y, width, height, radius)
  ctx.fill()
}

export function path(ctx, shape, color, stroke = 0) {
  const outline = typeof shape === 'string' ? new Path2D(shape) : shape
  if (stroke) {
    ctx.lineWidth = stroke
    ctx.strokeStyle = color
    ctx.stroke(outline)
  } else {
    ctx.fillStyle = color
    ctx.fill(outline)
  }
}

export function circ(ctx, x, y, radius, color, stroke = 0) {
  ctx.beginPath()
  ctx.arc(x, y, radius, 0, 2 * Math.PI)
  if (stroke) {
    ctx.lineWidth = stroke
    ctx.strokeStyle = color
    ctx.stroke()
  } else {
    ctx.fillStyle = color
    ctx.fill()
  }
}

export function txt(ctx, text, x, y, size, font = 'Medium', color = light, tracking = 0, align = 'left') {
  ctx.save()
  ctx.textAlign = align
  ctx.fillStyle = color
  ctx.font = `${size}px ${font}`
  ctx.letterSpacing = `${tracking}px`
  ctx.fillText(text, x, y)
  const width = ctx.measureText(text).width
  ctx.restore()
  return width
}

// Use a separate repeatable sequence for each ridge and the night sky.
function random(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 2 ** 32
  }
}

function ridge(points, roughness, seed) {
  const noise = random(seed)
  const outline = [points[0]]
  function subdivide(x, y, x1, y1) {
    if (x1 - x <= 3) {
      outline.push([x1, y1])
      return
    }
    const midX = x + (x1 - x) * (0.46 + 0.08 * noise())
    const offset = (noise() - 0.5) * roughness * Math.sqrt(x1 - x)
    const midY = y + (y1 - y) * ((midX - x) / (x1 - x)) + offset
    subdivide(x, y, midX, midY)
    subdivide(midX, midY, x1, y1)
  }
  for (let i = 1; i < points.length; i++) subdivide(...points[i - 1], ...points[i])
  return outline
}

const line = points => 'M' + points.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join('L')
const below = points => line(points) + 'V850H-10Z'

function sky(ctx) {
  rect(ctx, 0, 0, W, H, bg)
  for (let i = 0; i < 27; i++) {
    const k = i * 13.5
    path(ctx, `M ${484 + k} -45 Q ${528 + k} ${46 + i} ${700 + k} ${37 + i * 2.5}
      C ${898 + k} ${26 + i * 2.5} ${755 + k} ${119 + i * 3} ${883 + k} ${169 + i * 4}
      S ${825 + k} ${372 + i * 2} ${1422 + k} ${402 + i * 2}`, '#223541', 1.2)
  }

  const noise = random(5555)
  for (let i = 0; i < 100; i++) {
    const x = noise() * 1300
    const y = noise() * 535
    if (x < 730 && y > 120 && y < 470) continue // Leave space for the title.
    circ(ctx, x, y, 0.5 + noise() * 0.95, i % 5 === 0 ? '#92a9aa' : '#48606a')
  }
  for (const [x, y, size] of stars) {
    path(ctx, `M${x - size} ${y}h${2 * size}M${x} ${y - size}v${2 * size}`, '#e7c5a0', 1.4)
  }

  const { x, y, radius } = sun
  circ(ctx, x, y, radius + 21, '#b17450', 1.2)
  circ(ctx, x, y, radius + 31, '#604740', 0.85)
  circ(ctx, x, y, radius, '#ffac70')
  ctx.save()
  ctx.clip()
  for (let i = 0; i < 24; i++) {
    rect(ctx, x - radius - 2, y - 41 + i * 8.5, radius * 2 + 4, 0.8 + i * 0.3, bg)
  }
  ctx.restore()
}

function peaks(ctx) {
  const back = ridge([
    [-5, 578], [100, 548], [160, 539], [218, 551], [330, 516], [431, 555], [566, 494], [645, 458],
    [696, 431], [753, 416], [787, 374], [808, 379], [866, 318], [902, 337], [929, 363], [1055, 386],
    [1123, 316], [1267, 256], [1290, 257],
  ], 1.99, 222)
  path(ctx, below(back), '#446371')
  path(ctx, line(back), '#77939b', 1.5)

  const front = ridge([
    [-4, 624], [99, 585], [171, 594], [239, 559], [314, 579], [407, 544], [449, 552], [583, 506],
    [644, 516], [683, 476], [760, 455], [808, 429], [862, 412], [910, 357], [949, 337], [980, 301],
    [1004, 294], [1043, 239], [1107, 281], [1171, 316], [1285, 296],
  ], 2.4, 33)
  path(ctx, below(front), '#243e4c')
  path(ctx, line(front), '#f9915b', 2)
  ctx.save()
  ctx.clip(new Path2D(below(front)))
  for (let k = 1; k < 35; k++) {
    const depth = k * 5
    const contour = front.map(([x, y]) => [
      x + (x > 1040 ? 0.46 : -0.6) * depth,
      y + depth + Math.sin(k * 0.126) * Math.sin(x / 37) * 4,
    ])
    path(ctx, line(contour), '#415e68', 1.3)
  }
  ctx.restore()
}

// Each stratum covers the previous one down to the bottom of the canvas.
function strata(ctx) {
  function layer(curve, fill, color, count = 0, spacing = 5, thickness = 1) {
    const shape = new Path2D(curve + 'V900H-10Z')
    path(ctx, shape, fill)
    ctx.save()
    ctx.clip(shape)
    for (let i = 0; i < count; i++) {
      ctx.translate(0, spacing)
      path(ctx, curve, color, thickness)
    }
    ctx.restore()
  }

  const rock = ridge([
    [-5, 583], [120, 616], [221, 617], [385, 578], [455, 596], [596, 565], [665, 512], [735, 497],
    [786, 465], [827, 461], [874, 431], [907, 432], [966, 386], [1012, 368], [1107, 375],
    [1138, 359], [1172, 300], [1188, 286], [1223, 209], [1258, 211], [1286, 181],
  ], 1.52, 87)
  path(ctx, below(rock), '#cf7051')
  path(ctx, line(rock), '#ffcc97', 2)
  layer('M-5 599 C199 647 382 581 474 602 S644 540 713 534 Q790 521 854 472 T1013 397 L1134 390 Q1173 390 1196 328 L1286 232',
    '#964933', '#c96945', 10, 5, 1.2)
  layer('M-5 620 C182 648 297 593 499 626 C640 649 701 503 820 541 C975 590 978 410 1115 415 C1189 418 1202 320 1286 316',
    '#ffb778')
  layer('M-5 626 C182 662 297 603 496 649 C660 679 693 520 818 555 C967 600 1003 437 1113 441 C1204 444 1218 346 1286 341',
    '#703a30', '#ab5640', 6, 6, 1.4)

  const foreground = ridge([
    [-4, 600], [70, 621], [163, 641], [359, 665], [457, 703], [573, 718], [719, 666], [869, 617],
    [961, 573], [1047, 525], [1095, 532], [1169, 501], [1225, 437], [1290, 380],
  ], 1.7, 432)
  path(ctx, below(foreground), '#112632')
  layer('M-5 583 C109 604 160 659 302 629 S477 587 596 625 S725 697 851 634 S996 538 1089 562 S1191 430 1286 412',
    '#1d3743', '#41606a', 18, 6, 1.5)
  layer('M-5 688 C174 684 264 721 415 680 S703 769 830 695 S1023 586 1122 643 S1240 530 1286 538',
    '#0d1923', '#25414a', 25, 7, 1.35)
  layer('M-5 793 C216 683 298 830 486 773 S727 825 870 743 S1106 823 1286 615',
    '#a3523d', '#d87a4b', 9, 4, 1.4)
  layer('M-5 810 C216 703 298 871 486 801 S707 864 884 802 S1096 861 1286 663',
    '#eb8e60', '#ac5d45', 3)
  layer('M-5 836 C216 720 298 905 500 820 S707 889 890 837 S1096 904 1286 718',
    '#0d1923', '#334a53', 15, 7, 1.4)
}

function landscape() {
  const [canvas, ctx] = surf()
  sky(ctx)
  peaks(ctx)
  strata(ctx)
  return canvas
}

export function hero() {
  const canvas = landscape()
  const ctx = canvas.getContext('2d')
  txt(ctx, 'Outcrop', 71, 354, 154, 'Marcellus', light, -5.8)
  txt(ctx, 'Explore SlateDB, layer by layer.', 80, 434, 36, 'Human', '#d7e0e1', -1.25)
  return canvas
}

function landscapeDetail() {
  const [canvas, ctx] = surf(276, 98)
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(landscape(), 423, 40, 857, 760, 0, -15, 276, 225)
  const fade = ctx.createLinearGradient(0, 0, canvas.width, 0)
  fade.addColorStop(0, bg)
  fade.addColorStop(0.23, '#101e2985')
  fade.addColorStop(0.42, '#101e2900')
  fade.addColorStop(0.73, '#101e2900')
  fade.addColorStop(1, bg)
  rect(ctx, 0, 0, canvas.width, canvas.height, fade)
  return canvas
}

const headerArtwork = landscapeDetail()

export function shell(index) {
  const [canvas, ctx] = surf()
  rect(ctx, 0, 0, W, H, bg)
  txt(ctx, 'Outcrop', 91, 61, 39, 'Marcellus', light, -1.2)
  rect(ctx, 271, 29, 1.5, 39, '#43525a')
  txt(ctx, titles[index], 302, 60, 33, 'Medium', '#f5f7f8', -1)
  ctx.drawImage(headerArtwork, 839, 0)
  txt(ctx, String(index + 1).padStart(2, '0'), 1151, 59, 25, 'Mono', peach, -0.6, 'center')
  txt(ctx, '/', 1192, 58, 21, 'Mono', '#7e9096', 0, 'center')
  txt(ctx, String(titles.length).padStart(2, '0'), 1230, 59, 25, 'Mono', '#b9c4c9', -0.6, 'center')
  const { x, y, width, height } = progress
  for (let i = 0; i < titles.length; i++) {
    rect(ctx, x + i * pitch, y, width, height, i < index ? '#d28158' : '#354551', 2)
  }
  return canvas
}
