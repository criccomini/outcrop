import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadImage } from '@napi-rs/canvas'
import { chromium } from 'playwright-core'
import { tree } from './timeline.mjs'

const dist = join(import.meta.dirname, '../../web/dist')
const origin = 'http://outcrop.test'
const sessions = '/db/us-east/sessions'
const warehouse = '/db/us-west/warehouse'

// Supply the dashboard's web fonts locally so the UI never depends on Google Fonts.
const fonts = [
  ['Inter', '@fontsource-variable/inter/files/inter-latin-wght-normal.woff2'],
  ['JetBrains Mono', '@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2'],
  ['Marcellus', '@fontsource/marcellus/files/marcellus-latin-400-normal.woff2'],
].map(([name, file]) => {
  const data = readFileSync(new URL(import.meta.resolve(file)), 'base64')
  const weight = name === 'Marcellus' ? '400' : '100 900'
  return `@font-face{font-family:"${name}";font-weight:${weight};src:url(data:font/woff2;base64,${data})}`
}).join('\n')

// Playwright serves all requests in memory. Missing fixtures must break the
// build so an API change can't silently turn a scene into an error message.
async function serve(route, data) {
  const request = route.request()
  const url = new URL(request.url())
  if (url.hostname === 'fonts.googleapis.com') {
    return route.fulfill({ contentType: 'text/css', body: fonts })
  }
  if (url.origin !== origin) throw new Error(`Unexpected request to ${url}`)
  if (url.pathname.startsWith('/api/')) {
    const key = decodeURIComponent(url.pathname) + url.search
    if (!Object.hasOwn(data, key)) throw new Error(`Missing tour fixture for ${key}`)
    return route.fulfill({ json: data[key] })
  }
  const asset = request.resourceType() === 'document' ? 'index.html' : url.pathname
  return route.fulfill({ path: join(dist, asset) })
}

async function box(locator, pad = 0) {
  await locator.waitFor()
  const { x, y, width, height } = await locator.boundingBox()
  return [x - pad, y - pad, width + 2 * pad, height + 2 * pad]
}

async function point(locator, fx = 0.5, fy = 0.5) {
  const [x, y, w, h] = await box(locator)
  return [Math.round(x + w * fx), Math.round(y + h * fy)]
}

async function ready(page) {
  await page.locator('[aria-label="Refresh now"][aria-busy=false]').waitFor()
  await page.getByText('Loading…', { exact: true }).first().waitFor({ state: 'hidden' })
  // Let React commit and the chart ResizeObservers run before measuring
  // controls or capturing the effect of a pointer event.
  await page.evaluate(async () => {
    await document.fonts.ready
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
}

export async function capture(data) {
  const browser = await chromium.launch({ args: ['--font-render-hinting=none', '--disable-lcd-text'] })
  const shots = {}
  const points = {}
  const now = Date.parse(data['/api/dbs/us-east:sessions/wal?limit=2000'].observed_at)
  const jobs = data['/api/dbs/us-west:warehouse/compactions?limit=200&progress=true']
  const jobTime = Date.parse(jobs[0].last_modified) + 200
  let page, failure

  // Each viewport is paired with a crop in the timeline. Start with a fresh
  // context so React Query, scroll positions and hover state can't leak across scenes.
  async function open(path, width = 1040, height = 860, scale = 1.5, time = now) {
    await page?.close()
    page = await browser.newPage({
      viewport: { width, height }, deviceScaleFactor: scale,
      timezoneId: 'America/Los_Angeles', locale: 'en-US', reducedMotion: 'reduce',
    })
    page.setDefaultTimeout(8000)
    page.on('pageerror', error => { failure ??= error })
    await page.route('**/*', route => serve(route, data).catch(error => {
      failure ??= error
      return route.abort()
    }))
    await page.clock.setFixedTime(new Date(time))
    await page.goto(origin + path)
    await ready(page)
    if (failure) throw failure
  }

  async function shot(name) {
    if (failure) throw failure
    await ready(page)
    shots[name] = await loadImage(await page.screenshot({ animations: 'disabled', caret: 'hide' }))
  }

  // Keep the animated pointer aligned with the real controls as the UI changes.
  async function hit(name, locator, action = 'move', fx, fy) {
    const target = await point(locator, fx, fy)
    points[name] = target
    await page.mouse[action](...target)
    await shot(name)
  }

  const button = name => page.getByRole('button', { name, exact: true })
  const nav = path => page.locator(`nav a[href$="/${path}"]`)

  try {
    console.log('Capturing the fleet, overview and alerts')
    await open('/')
    await shot('fleet')
    await hit('fleet-on', page.getByRole('link', { name: 'sessions', exact: true }), 'move', 0.65, 0.7)
    await open(sessions)
    await shot('overview')
    await hit('overview-on', nav('alerts'), 'move', 0.8)
    await open(sessions + '/alerts')
    points.walWarning = await box(page.locator('li').filter({ hasText: 'un-replayed WAL' }), 3)
    await shot('alerts')
    await hit('alerts-on', nav('wal'))

    console.log('Capturing WAL inspection and activity filters')
    await open(sessions + '/wal', 1040, 890)
    const chart = page.locator('main [role="slider"]')
    await shot('wal')
    for (let i = 0; i <= 10; i++) await hit('wal' + i, chart, 'move', 0.15 + i * 0.06, 0.76)
    await page.mouse.click(...points.wal10)
    await page.getByRole('dialog').waitFor()
    await shot('wal-file')
    await open(sessions + '/activity')
    await shot('activity')
    await hit('feedflush', page.locator('main button').filter({ hasText: /^flush/ }), 'click')
    await hit('feedboth', page.locator('main button').filter({ hasText: /^compaction/ }), 'click')

    console.log('Capturing manifest comparison and LSM history')
    await open(sessions + '/manifests')
    await shot('history')
    await hit('runs', button('Runs'), 'click')
    const select = page.getByLabel('Starting manifest')
    await hit('from', select)
    await select.selectOption({ index: 38 })
    await shot('selected')
    await hit('toDiff', page.getByRole('link', { name: /View diff/ }))
    await page.mouse.click(...points.toDiff)
    await page.getByRole('heading', { name: /^Diff/ }).waitFor()
    await shot('diff')

    await open(warehouse + '/lsm', tree.x + tree.width, 990, tree.dpr, jobTime)
    await button('All').click()
    await button('Size').click()
    const rail = page.getByLabel('Manifest version', { exact: true })
    const [x, y, width] = await box(rail)
    for (let i = 0; i <= 25; i++) {
      const fraction = 0.024 + 0.976 * i / 25
      const pos = [Math.round(x + 8 + (width - 16) * fraction), Math.round(y + 36)]
      points['tree' + i] = pos
      const previous = await rail.getAttribute('aria-valuenow')
      await page.mouse.click(...pos)
      await rail.and(page.locator(`:not([aria-valuenow="${previous}"])`)).waitFor()
      await page.locator('#lsm-tree-panel[aria-busy=false]').waitFor()
      await shot('tree' + i)
    }

    console.log('Capturing segments, SST details and search')
    await open('/db/us-east/catalog/lsm', 1040, 535)
    await page.getByLabel('Tree summary').evaluate(el => scrollTo(0, el.getBoundingClientRect().top - 72))
    await shot('seg')
    for (const index of [1, 2]) await hit('seg' + index, page.getByRole('tab').nth(index), 'click')
    const bars = page.locator('button.lsm-bar:not(.lsm-l0)')
    await hit('bar0', bars.first())
    await hit('barfocus', bars.nth(1))
    const [, id] = (await bars.nth(1).getAttribute('aria-label')).match(/SST ([0-9A-Z]{26})/)
    await page.mouse.click(...points.barfocus)
    await page.mouse.move(0, 0)
    await page.getByRole('dialog').getByText('Layout', { exact: true }).waitFor()
    points.closeFile = await point(button('Close'))
    await shot('bardetail')
    await open('/db/us-east/catalog/lsm?segment=2', 1040, 880)
    const search = page.getByPlaceholder('Search full or partial IDs…')
    await hit('search', search, 'click', 0.45)
    await search.fill(id)
    const result = page.locator('header a[href*="/compactions/job/"]').first()
    points.result = await point(result, 0.3)
    await shot('result')

    console.log('Capturing the compaction timeline and incremental output')
    await open(warehouse + '/compactions', 1120, 876, 1.5, jobTime)
    const job = page.getByLabel('Compaction timeline').getByRole('button', { name: /4 runs to SR 0 / }).first()
    await job.waitFor()
    await shot('jobs')
    points['job-on'] = await point(job)
    await page.mouse.move(...points['job-on'])
    await page.getByRole('tooltip').locator('[title^="Input SSTs in manifest"]').waitFor()
    await shot('job-on')
    await page.mouse.click(...points['job-on'])
    const output = page.getByLabel('Inspect incremental output by version')
    await output.waitFor()
    await shot('job')
    for (let i = 0; i <= 35; i++) await hit('job' + i, output, 'move', 0.003 + 0.994 * i / 35, 0.68)

    console.log('Capturing checkpoints and garbage collection')
    await open(sessions + '/checkpoints')
    points.garbageNav = await point(nav('garbage'))
    await shot('checkpoints')
    await open(sessions + '/garbage')
    points.pinned = await box(page.getByText('Pinned by checkpoints', { exact: true }).locator('..'), 7)
    await shot('gc')
    await hit('gclink', page.locator('main a[href*="/manifests/"]').first())
    await page.mouse.click(...points.gclink)
    await page.getByText(/^Manifest size /).first().waitFor()
    await shot('gcmanifest')
    if (failure) throw failure
    return { shots, points, overview: data['/api/dbs/us-east:sessions/overview'], metrics: data['/metrics'] }
  } catch (error) {
    throw failure ?? error
  } finally {
    await browser.close()
  }
}
