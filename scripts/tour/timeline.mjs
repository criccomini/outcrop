// All shots and cursor targets use CSS pixels. Convert them to the common
// window in the finished animation, accounting for each shot's crop.
export const panel = { x: 28, y: 98, width: 1224, height: 714 }
const crop = (x, y, width = 816, dpr = 1.5) => ({ x, y, width, dpr })
const wide = crop(0, 0, 1040)
const main = crop(224, 66)
const focus = crop(224, 58)
const top = crop(224, 0)
const jobs = crop(224, 0, 896)
// Leave vertical room for all ten levels of the largest historical tree.
export const tree = crop(224, 134, 1312, 1.25)

export const ease = t => t * t * (3 - 2 * t)
export const metricsStart = 210

// Plan the timing before drawing. The progress bar needs each chapter's
// total duration. Only the small frame descriptions live here, never pixels.
export function timeline(points) {
  const frames = []
  const durations = []
  let chapter = -1
  let cursor = null
  let name = 'cover'
  let view

  function position(target) {
    const point = typeof target === 'string' ? points[target] : target
    if (!point) throw new Error(`Missing cursor target: ${target}`)
    const scale = panel.width / view.width
    return [panel.x + (point[0] - view.x) * scale, panel.y + (point[1] - view.y) * scale]
  }

  function add(options = {}, ms = 40) {
    const offset = durations[chapter] ?? 0
    frames.push({ name, view, chapter, cursor, offset, ms, ...options })
    if (chapter >= 0) durations[chapter] = offset + ms
  }

  // Motion is 25 fps. Holds need fewer frames to update the progress bar.
  function hold(ms, options) {
    const n = Math.max(1, Math.round(ms / 100))
    for (let i = 1; i <= n; i++) {
      add(options, Math.round(i * ms / n) - Math.round((i - 1) * ms / n))
    }
  }

  function cut(shot, area) {
    name = shot
    view = area
    cursor = null
  }

  function transition(type, count, width) {
    for (let i = 1; i <= count; i++) {
      add({ transition: type, first: i === 1, t: ease(i / count), width })
    }
  }

  function start(shot, area, count = 7) {
    chapter++
    cut(shot, area)
    transition(chapter === 0 ? 'cover' : 'wipe', count)
  }

  function appear(target) {
    cursor = position(target)
    for (let i = 1; i <= 4; i++) add({ alpha: ease(i / 4) })
  }

  function hide() {
    for (let i = 1; i <= 4; i++) add({ alpha: 1 - ease(i / 4) })
    cursor = null
  }

  // Bend the path perpendicular to the direction of travel. For hover
  // interactions, show the new chart or tooltip as the cursor arrives.
  function move(target, count, bend, hover = false) {
    const [x, y] = cursor
    const [endX, endY] = position(target)
    const dx = endX - x
    const dy = endY - y
    for (let i = 1; i <= count; i++) {
      const t = ease(i / count)
      cursor = [x + dx * t + bend * dy * 4 * t * (1 - t), y + dy * t - bend * dx * 4 * t * (1 - t)]
      if (hover && i === count) name = target
      add()
    }
  }

  function click(shot) {
    for (let i = 1; i <= 6; i++) {
      if (i === 3 && shot) name = shot
      add({ pulse: i / 6 })
    }
  }

  function mark(target, count, ms) {
    const [x, y, w, h] = points[target]
    const scale = panel.width / view.width
    const box = [...position([x, y]), w * scale, h * scale]
    for (let i = 1; i <= count; i++) add({ box, opacity: ease(i / count) })
    hold(ms, { box, opacity: 1 })
    for (let i = 1; i <= 4; i++) add({ box, opacity: 1 - i / 4, fading: true })
  }

  for (let i = 1; i <= 48; i++) add({ glint: i / 48 })

  start('fleet', focus, 12)
  hold(900)
  appear([674, 403])
  move('fleet-on', 14, 0.16, true)
  hold(280)
  click()
  cut('overview', wide)
  cursor = position('fleet-on')
  hold(460)
  move([378, 215], 12, 0.16)
  hold(280)
  move('overview-on', 14, 0.1, true)
  hold(210)
  click()

  start('alerts', wide, 0)
  cursor = position('overview-on')
  hold(390)
  const [left, topEdge, , height] = points.walWarning
  move([left + 72, topEdge + height + 10], 13, 0.05)
  mark('walWarning', 8, 990)
  move('alerts-on', 14, -0.12, true)
  click()

  start('wal', main, 6)
  hold(490)
  appear([281, 341])
  move('wal0', 10, 0.05, true)
  hold(300)
  for (let i = 1; i <= 10; i++) move('wal' + i, 3, 0, true)
  hold(350)
  click()
  cut('wal-file', top)
  transition('drawer', 6, 666)
  hold(1400)

  start('activity', focus)
  hold(660)
  appear([602, 340])
  move('feedflush', 12, 0.07)
  click('feedflush')
  hold(470)
  move('feedboth', 9, 0.085)
  click('feedboth')
  hold(570)
  move([557, 328], 10, -0.08)
  hide()
  hold(310)

  start('history', main)
  hold(440)
  appear([666, 382])
  move('runs', 12, 0.085)
  click('runs')
  hold(360)
  move('from', 11, -0.12, true)
  click('selected')
  hold(440)
  move('toDiff', 13, 0.045, true)
  click()
  cut('diff', main)
  hold(1900)

  start('tree0', tree)
  hold(420)
  appear('tree0')
  hold(180)
  for (let i = 1; i <= 25; i++) {
    move('tree' + i, 3, 0, true)
    if ([4, 13, 21].includes(i)) hold(180)
  }
  hold(720)
  hide()

  start('seg', focus)
  hold(380)
  appear([423, 230])
  move('seg1', 8, 0.06)
  click('seg1')
  hold(180)
  move('seg2', 8, 0.07)
  click('seg2')
  move('bar0', 15, -0.14, true)
  hold(290)
  move('barfocus', 12, 0, true)
  hold(740)
  click()
  cut('bardetail', top)
  transition('drawer', 6, 665)
  hold(1260)
  appear([722, 75])
  move('closeFile', 14, -0.1)
  click()
  name = 'search'
  move('search', 15, 0.065)
  click()
  hold(140)
  name = 'result'
  hold(310)
  move('result', 16, -0.09)
  hold(1070)

  start('jobs', jobs)
  hold(450)
  appear([890, 364])
  move('job-on', 14, 0.09, true)
  hold(730)
  click()
  cut('job', jobs)
  transition('drawer', 7, 625)
  hold(400)
  appear([607, 342])
  move('job0', 10, 0.02, true)
  hold(180)
  for (let i = 1; i <= 35; i++) move('job' + i, 1, 0, true)
  hold(660)
  hide()

  start('checkpoints', wide)
  hold(1060)
  appear([577, 240])
  move('garbageNav', 16, 0.16)
  click()
  cut('gc', main)
  hold(560)
  mark('pinned', 7, 600)
  cut('gc', crop(224, 333))
  transition('wipe', 6)
  appear([752, 706])
  move('gclink', 16, 0.05, true)
  hold(480)
  click()
  cut('gcmanifest', focus)
  hold(1120)

  // The terminal shot suffix controls the number of typed characters.
  start('terminal0', main)
  for (let i = 4; i <= 120; i += 4) {
    name = 'terminal' + i
    add()
  }
  hold(1000)
  for (let i = 0; i <= 60; i += 3) {
    name = 'terminal' + (metricsStart + i)
    add()
  }
  hold(2890)

  chapter = -1
  cut('cover')
  for (let i = 1; i <= 11; i++) {
    add({ transition: 'cover', first: i === 1, t: ease(i / 11), glint: i / 11 * 0.03 })
  }
  return { frames, durations }
}
