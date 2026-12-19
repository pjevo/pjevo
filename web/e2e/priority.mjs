// [BUNDLE=/path/to/build] node e2e/priority.mjs
// A synthetic preparation worker. Every HTTP response is local to this test.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53291'
const titles = { a: 'Amber', b: 'Breeze', c: 'Comet', d: 'Drift' }
const playQueue = ['d', 'a', 'b']
const before = ['a', 'b', 'c', 'd']
const after = ['a', 'd', 'b', 'c']
const failure = 'Could not change processing order. Please try again.'

// Keep the API list unsorted so the page must use processingPosition.
function requests(order) {
  const cost = { a: 20, b: 55, c: 60, d: 25 }
  return Object.keys(titles)
    .reverse()
    .map((id) => {
      const position = order.indexOf(id) + 1
      return {
        id,
        externalId: 'fixture000' + id,
        title: titles[id],
        artist: 'Fixture',
        duration: 180,
        cover: null,
        status: 'processing',
        stage: id === 'a' ? 'Separating vocals · 42%' : 'Queued',
        progress: id === 'a' ? 42 : 0,
        stageEtaSeconds: id === 'a' ? 10 : undefined,
        processingPosition: position,
        canPrioritize: position > 2,
        etaSeconds: order.slice(0, position).reduce((sum, key) => sum + cost[key], 0),
      }
    })
}

async function run(browser, width) {
  const page = await browser.newPage({
    viewport: { width, height: 820 },
    isMobile: width < 500,
    hasTouch: width < 500,
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  })
  page.setDefaultTimeout(5000)
  const errors = [],
    writes = []
  let order = before
  let parallel = {}
  let release
  const pending = new Promise((resolve) => (release = resolve))
  page.on('pageerror', (error) => errors.push(error.message))
  await page.addInitScript(
    (ids) => localStorage.setItem('pjevo.queue', JSON.stringify(ids)),
    playQueue,
  )
  await page.route('**/*', (route) => {
    const req = route.request()
    const { origin: host, pathname: p } = new URL(req.url())
    if (host !== origin) return route.abort()
    const reply = (json, status = 200) => route.fulfill({ json, status })
    if (req.method() === 'GET') {
      if (req.isNavigationRequest())
        return route.fulfill({ path: path.join(root, 'index.html') })
      if (p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
        return route.fulfill({ path: path.join(root, p.slice(1)) })
      if (p === '/api/health') return reply({ offline: true, prioritize: true })
      if (p === '/api/repairs') return reply([])
      if (p === '/api/songs')
        return reply(requests(order).map((s) => ({ ...s, ...parallel[s.id] })))
    }
    const match = /^\/api\/songs\/([cd])\/prioritize$/.exec(p)
    if (req.method() === 'POST' && match) {
      writes.push([match[1], req.postDataJSON()])
      if (match[1] === 'c') return reply({ error: failure }, 409)
      return pending.then(() => {
        order = after
        return reply({ ok: true })
      })
    }
    errors.push(req.method() + ' ' + p)
    return route.abort()
  })
  const rows = page.locator('.requestEntry.preparing')
  const row = (id) => rows.filter({ hasText: titles[id] })
  const action = (id) => row(id).getByRole('button', { name: /^Process next/ })
  const check = async (expected) => {
    await action('c').and(page.locator(':enabled')).waitFor()
    assert.equal(new URL(page.url()).pathname, '/requests')
    assert.deepEqual(
      await rows.locator('.info strong').allTextContents(),
      expected.map((id) => titles[id]),
    )
    const total = Number(await row('a').getByRole('progressbar').getAttribute('aria-valuenow'))
    assert.ok(total >= 42 && total <= 45)
    for (const [index, id] of expected.entries()) {
      if (index < 2) assert.equal(await action(id).count(), 0)
      else assert.ok(await action(id).isEnabled())
      const position = playQueue.indexOf(id) + 1
      const label = position ? 'No. ' + position + ' in play queue' : 'Add to queue'
      const queueAction = row(id).getByRole('button', { name: label })
      assert.ok(await queueAction.isVisible())
      if (index >= 2) {
        const queue = await queueAction.boundingBox()
        const next = await action(id).boundingBox()
        assert.equal(await action(id).innerText(), 'Process next')
        assert.equal(await action(id).getAttribute('title'), 'Process next')
        assert.ok(Math.abs(queue.y - next.y) < 1 && queue.height === next.height)
        const gap = next.x - queue.x - queue.width
        assert.ok(gap > 0 && gap <= 20 && next.width <= 105)
      }
    }
    assert.deepEqual(
      await page.evaluate(() => JSON.parse(localStorage.getItem('pjevo.queue'))),
      playQueue,
    )
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
  }
  try {
    await page.goto(origin + '/requests')
    await action('d').waitFor()
    await check(before)
    // Both percentages and the fractional bar move while the API still reports 42.
    const active = row('a')
    const bar = active.getByRole('progressbar')
    const widthOfBar = () => bar.locator('div').evaluate((el) => parseFloat(el.style.width))
    await active
      .locator('.prepLine strong')
      .filter({ hasText: /4[345]%/ })
      .waitFor()
    assert.ok((await widthOfBar()) > 42)
    assert.ok(parseInt(await active.locator('.working small').innerText()) > 42)
    assert.equal(await row('d').getByRole('progressbar').getAttribute('aria-valuenow'), '0')
    assert.match(await row('d').innerText(), /About 2m 40s left/)
    assert.match(await row('b').innerText(), /About 1m 15s left/)
    await action('d').click()
    assert.equal(await action('d').getAttribute('aria-busy'), 'true')
    assert.ok(await action('d').isDisabled())
    assert.ok(await action('c').isDisabled())
    release()
    await row('d').getByText('About 45s left').waitFor()
    await check(after)
    assert.match(await row('b').innerText(), /About 1m 40s left/)
    await action('c').click()
    await page.locator('.toast').filter({ hasText: failure }).waitFor()
    await check(after)

    // The CPU job stays active while later jobs can fetch and decode together.
    const step = (id, label) =>
      row(id).locator('.prepSteps li').filter({ hasText: label }).locator('small')
    parallel = {
      d: { stage: 'Reading audio', hasSource: true },
      b: { stage: 'Retrieving audio', downloadProgress: 37 },
      c: { stage: 'Retrieving audio' },
    }
    await step('b', 'Download').filter({ hasText: '37%' }).waitFor()
    assert.equal(await step('c', 'Download').innerText(), 'Fetching')
    assert.equal(await step('d', 'Decode').innerText(), 'Reading')
    assert.equal(await step('b', 'Decode').innerText(), 'Waiting')
    parallel = {
      d: { hasSource: true, hasDecoded: true },
      b: { stage: 'Reading audio', hasSource: true },
      c: { stage: 'Retrieving audio', downloadProgress: 0 },
    }
    await step('d', 'Decode').filter({ hasText: 'Done' }).waitFor()
    assert.match(await row('d').innerText(), /Waiting · 1 ahead/)
    assert.equal(await step('d', 'Download').innerText(), 'Done')
    assert.equal(await step('b', 'Decode').innerText(), 'Reading')
    assert.equal(await step('c', 'Download').innerText(), '0%')
    await check(after)
    parallel.a = { stage: 'Isolating harmonies · 28%', progress: 64, stageEtaSeconds: 12 }
    await step('a', 'Harmonies')
      .filter({ hasText: /(?:29|3\d)%/ })
      .waitFor()
    await step('a', 'Lead vocals').filter({ hasText: 'Done' }).waitFor()
    for (const [mixStage, state] of Object.entries({
      saving: 'Saving',
      parts: 'Analyzing parts',
      done: 'Done',
    })) {
      parallel.a = {
        stage: 'Transcribing vocals locally',
        lyricsStage: 'transcribing',
        mixStage,
      }
      await step('a', 'Save mix').filter({ hasText: state }).waitFor()
      assert.equal(await step('a', 'Timed lyrics').innerText(), 'Transcribing')
      await step('a', 'Harmonies').filter({ hasText: 'Done' }).waitFor()
    }
    // Priority repairs pause imports. Ignore the old ETA and keep decoded work visible.
    const waiting = { stage: 'Waiting for repairs' }
    parallel = { a: { ...waiting, hasDecoded: true }, d: waiting, b: waiting, c: waiting }
    await row('a').getByText('After repairs', { exact: true }).waitFor()
    assert.equal(await row('a').locator('.prepHeader strong').innerText(), 'Queued')
    assert.equal(await step('a', 'Decode').innerText(), 'Done')
    assert.equal(await step('d', 'Decode').innerText(), 'Waiting')
    assert.equal(await row('d').locator('.prepHeader strong').innerText(), 'Waiting · 1 ahead')
    for (const header of await rows.locator('.prepHeader').allTextContents()) {
      assert.equal(header.match(/repairs/gi)?.length, 1)
      assert.doesNotMatch(header, /left|Estimating|Almost ready/)
    }
    assert.deepEqual(writes, [
      ['d', {}],
      ['c', {}],
    ])
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ engine: browser.browserType().name(), width, pass: true }))
  } finally {
    await page.close()
  }
}
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true })
  try {
    await Promise.all([1280, 390].map((width) => run(browser, width)))
  } finally {
    await browser.close()
  }
}
