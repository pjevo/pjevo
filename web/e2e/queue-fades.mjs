// [BUNDLE=/path/to/build] node e2e/queue-fades.mjs
// No server or library access. Silent WAV and fully intercepted requests.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'https://queue.test'
const songs = Array.from({ length: 42 }, (_, i) => ({
  id: 'song' + i,
  title: 'Track ' + i,
  artist: 'Fixture',
  duration: 30,
  cover: null,
  status: 'ready',
  stage: 'Ready',
}))
const clip = Buffer.concat([
  Buffer.from(
    '524946460000000057415645666d74201000000001000100401f0000401f0000010008006461746100000000',
    'hex',
  ),
  Buffer.alloc(8000 * 30, 128),
])
clip.writeUInt32LE(clip.length - 8, 4)
clip.writeUInt32LE(clip.length - 44, 40)

async function run(browser, stage, mobile) {
  const size = mobile ? { width: 390, height: 820 } : { width: 1280, height: 842 }
  const page = await browser.newPage({
    viewport: size,
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  })
  page.setDefaultTimeout(4500)
  const errors = []
  const pending = Promise.withResolvers()
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', async (route) => {
    const req = route.request()
    const { origin: host, pathname: p } = new URL(req.url())
    const reply = (json) => route.fulfill({ json })
    if (host === origin && req.method() === 'GET') {
      if (req.isNavigationRequest())
        return route.fulfill({ path: path.join(root, 'index.html') })
      if (p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
        return route.fulfill({ path: path.join(root, p.slice(1)) })
      if (p === '/api/health') return reply({ offline: true })
      if (p === '/api/songs') return reply(songs)
      if (p === '/api/repairs') return reply([])
      if (p === '/api/suggestions') {
        await pending.promise
        return reply({
          items: songs.slice(22).map((s) => ({ ...s, source: 'library' })),
          nextCursor: null,
        })
      }
      const song = songs.find((s) => p === '/api/songs/' + s.id)
      if (song) return reply({ ...song, audio: { original: '/clip.wav' }, lyrics: [] })
      if (p === '/clip.wav') return route.fulfill({ contentType: 'audio/wav', body: clip })
    }
    if (
      host === origin &&
      req.method() === 'POST' &&
      (p === '/api/queue/events' || /^\/api\/songs\/song\d+\/(played|listening)$/.test(p))
    )
      return reply({ ok: true })
    errors.push(req.method() + ' ' + p)
    return route.abort()
  })
  await page.addInitScript(
    (ids) => {
      localStorage.setItem('pjevo.current', JSON.stringify(ids[0]))
      localStorage.setItem('pjevo.history', JSON.stringify(ids.slice(1, 8)))
      localStorage.setItem('pjevo.queue', JSON.stringify(ids.slice(8, 21)))
      localStorage.setItem('pjevo.volume', '0')
      Object.defineProperty(navigator, 'mediaSession', { value: undefined })
    },
    songs.map((s) => s.id),
  )
  const list = page.locator('.sq-items')
  const search = page.locator('.sq-search-pane')
  const tab = (i) => page.locator('.sq-tabs button').nth(i).click()
  async function check(pane, top, bottom, scroll) {
    if (scroll != null) await pane.evaluate((el, n) => (el.scrollTop = n), scroll)
    await page.waitForFunction(
      ([selector, up, down]) => {
        const el = document.querySelector(selector)
        const css = getComputedStyle(el)
        const read = (prop) => parseFloat(css.getPropertyValue('--sq-' + prop))
        return (
          (css.maskImage !== 'none') === (up || down) &&
          read('top') > 0 === up &&
          read('bottom') > 0 === down &&
          el.scrollTop > 1 === up &&
          el.scrollHeight - el.clientHeight - el.scrollTop > 1 === down
        )
      },
      [pane === list ? '.sq-items' : '.sq-search-pane', top, bottom],
    )
  }
  try {
    await page.goto(origin + (stage ? '/sing/song0' : '/') + '?queue=up')
    await page.locator('.sq-now').waitFor()
    await check(list, true, true)
    await check(list, true, false, 1e6)
    await check(list, false, true, 0)
    await check(list, true, true, 125)
    await tab(1)
    await check(list, false, false)
    pending.resolve()
    await check(list, false, true)
    await check(list, true, false, 1e6)
    await check(list, true, true, 85)
    await tab(2)
    await check(search, false, true)
    await check(search, true, false, 1e6)
    await check(search, true, true, 145)
    await tab(0)
    await check(list, true, true)
    assert.equal(await list.evaluate((el) => el.scrollTop), 125)
    await tab(1)
    await check(list, true, true)
    assert.equal(await list.evaluate((el) => el.scrollTop), 85)
    await tab(2)
    await check(search, true, true)
    assert.equal(await search.evaluate((el) => el.scrollTop), 145)
    assert.ok(
      await search.evaluate((el) => {
        const head = el.querySelector('.sq-search-head')
        return (
          Math.abs(
            head.getBoundingClientRect().bottom -
              el.getBoundingClientRect().top -
              parseFloat(getComputedStyle(el).getPropertyValue('--sq-inset')),
          ) < 1
        )
      }),
    )
    await page.getByLabel('Search songs for queue').fill('Track 33')
    await check(search, false, false)
    await page.getByLabel('Clear queue search').click()
    await check(search, false, true)
    await tab(0)
    const header = page.locator('.songQueue header')
    for (const width of mobile ? [320, 360, 375, 390, 430] : [1024, 1280, 1560, 1920]) {
      await page.setViewportSize({ width, height: size.height })
      const metrics = await header.evaluate((el) => ({
        overflow: el.scrollWidth - el.clientWidth,
        line: getComputedStyle(el).borderBottomWidth,
        icons: Array.from(el.querySelectorAll('.sq-tabs svg')).filter(
          (svg) => svg.getClientRects().length,
        ).length,
        active: el.querySelectorAll('.sq-tabs [aria-pressed=true]').length,
      }))
      assert.ok(metrics.overflow <= 1, JSON.stringify({ width, stage, metrics }))
      assert.equal(metrics.line, '0px')
      assert.equal(metrics.active, 1)
      if (width >= 360) assert.equal(metrics.icons, 3)
    }
    await page.setViewportSize(size)
    await check(list, true, true)
    const grip = page.locator('.sq-grip').first()
    await grip.press('ArrowDown')
    await page.getByLabel('Reorder Track 8, position 2 of 13').waitFor()
    if (!mobile) {
      const box = await grip.boundingBox()
      await page.mouse.move(box.x + 10, box.y + 10)
      await page.mouse.down()
      await page.mouse.move(box.x + 10, box.y + 68, { steps: 6 })
      await page.locator('.sq-lifted').waitFor()
      assert.equal(await list.evaluate((el) => getComputedStyle(el).maskImage), 'none')
      await page.mouse.up()
      await check(list, true, true)
    }
    // Both discovery tabs can switch to a ready song without appending it.
    const snapshot = () => page.evaluate(() => JSON.parse(localStorage['pjevo.queue']))
    const order = await snapshot()
    await tab(1)
    await list.getByLabel('Play now Track 32', { exact: true }).click()
    await page.waitForFunction(() => JSON.parse(localStorage['pjevo.current']) === 'song32')
    await tab(2)
    await search.getByLabel('Play now Track 33', { exact: true }).click()
    await page.waitForFunction(() => JSON.parse(localStorage['pjevo.current']) === 'song33')
    assert.deepEqual(await snapshot(), order)
    await search.getByLabel('Add to queue Track 34', { exact: true }).click()
    await page.waitForFunction(() => JSON.parse(localStorage['pjevo.queue']).at(-1) === 'song34')
    assert.deepEqual(await snapshot(), [...order, 'song34'])
    assert.equal(await page.evaluate(() => JSON.parse(localStorage['pjevo.current'])), 'song33')
    assert.deepEqual(errors, [])
    console.log(
      JSON.stringify({ engine: browser.browserType().name(), stage, mobile, pass: true }),
    )
  } finally {
    pending.resolve()
    await page.close()
  }
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true })
  try {
    await Promise.all(
      [true, false].flatMap((stage) =>
        [false, true].map((mobile) => run(browser, stage, mobile)),
      ),
    )
  } finally {
    await browser.close()
  }
}
