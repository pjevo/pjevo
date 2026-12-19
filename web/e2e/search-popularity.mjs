// [BUNDLE=/path/to/build] node e2e/search-popularity.mjs
// All HTTP is mocked. Only a silent WAV exercises the real playback clock.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53290'
const track = (id, title, viewCount) => ({
  externalId: 'fixture000' + id,
  title,
  artist: 'Daleka Obala',
  duration: 40,
  cover: null,
  viewCount,
})

// North and Winner both display 6.9M. A matching title can be a different video.
const catalog = [
  track('u', 'Zulu'),
  track('a', 'North', 6900001),
  track('s', 'Brief'),
  track('z', 'Alpha'),
  track('b', 'Winner', 6900002),
  track('n', 'South'),
  track('c', 'Echo', 990000),
]
const saved = (id, title, listenedMs) => ({
  ...track(id, title),
  id,
  listenedMs,
  plays: id === 's' ? 100 : 0,
  album: '',
  status: 'ready',
  stage: 'Ready',
})
const library = [
  saved('k', 'Winner', 0),
  saved('s', 'Brief', 12000),
  saved('a', 'North', 0),
  saved('n', 'Zulu', 4000000),
  saved('c', 'Echo', 0),
  saved('b', 'Renamed', 0),
]
const remoteOrder = ['Winner', 'North', 'Echo', 'South', 'Brief', 'Zulu', 'Alpha']
const localOrder = ['Renamed', 'North', 'Echo', 'Zulu', 'Brief', 'Winner']
const relevance = catalog.map((s) => s.title)

// Unsigned 8-bit mono PCM, 8 kHz.
const clip = Buffer.alloc(44 + 40 * 8000, 128)
clip.write('RIFF', 0)
clip.writeUInt32LE(clip.length - 8, 4)
clip.write('WAVEfmt ', 8)
clip.writeUInt32LE(16, 16)
clip.writeUInt16LE(1, 20)
clip.writeUInt16LE(1, 22)
clip.writeUInt32LE(8000, 24)
clip.writeUInt32LE(8000, 28)
clip.writeUInt16LE(1, 32)
clip.writeUInt16LE(8, 34)
clip.write('data', 36)
clip.writeUInt32LE(clip.length - 44, 40)

async function run(browser, mobile) {
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 820 } : { width: 1280, height: 840 },
    isMobile: mobile,
    hasTouch: mobile,
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  })
  const errors = [],
    reports = []
  page.setDefaultTimeout(6000)
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', (route) => {
    const req = route.request()
    const { origin: host, pathname: p, protocol, searchParams } = new URL(req.url())
    if (host !== origin) return route.abort()
    if (protocol === 'blob:') return route.continue()
    const reply = (json) => route.fulfill({ json })
    if (req.method() === 'GET') {
      if (req.isNavigationRequest())
        return route.fulfill({ path: path.join(root, 'index.html') })
      if (p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
        return route.fulfill({ path: path.join(root, p.slice(1)) })
      if (p === '/api/health') return reply({ offline: false })
      if (p === '/api/repairs') return reply([])
      if (p === '/api/songs') return reply(library)
      if (p === '/api/search')
        return reply(searchParams.get('q') === 'daleka obala' ? catalog : [])
      if (p === '/api/songs/k')
        return reply({ ...library[0], lyrics: [], audio: { original: '/clip.wav' } })
      if (p === '/clip.wav') return route.fulfill({ contentType: 'audio/wav', body: clip })
    }
    if (req.method() === 'POST') {
      if (p === '/api/songs/k/played') return reply({ ok: true })
      if (p === '/api/songs/k/listening') {
        reports.push(req.postDataJSON())
        return reply({ listenedMs: reports.at(-1).elapsedMs })
      }
    }
    errors.push(req.method() + ' ' + p)
    return route.abort()
  })
  const sort = page.getByLabel('Sort search results')
  const order = async (rows, expected) => {
    await rows.nth(expected.length - 1).waitFor()
    assert.deepEqual(await rows.locator('.info strong').allTextContents(), expected)
  }
  const remote = page.locator('main .songRow[data-video-id]')
  const local = page.locator('main .songRow:not([data-video-id])')
  const scope = (name) =>
    page.locator('.pills').getByRole('button', { name, exact: true }).click()
  try {
    await page.goto(origin + '/search?q=daleka+obala&scope=music&from=songs')
    await order(remote, remoteOrder)
    assert.equal(await local.count(), 0)
    assert.equal(await sort.locator('option:checked').textContent(), 'Popularity')
    await sort.selectOption({ label: 'Relevance' })
    await order(remote, relevance)
    await page.reload()
    await order(remote, relevance)
    assert.equal(await sort.locator('option:checked').textContent(), 'Relevance')
    await sort.selectOption({ label: 'Popularity' })
    await scope('Library')
    await order(local, localOrder)
    await page.reload() // Use stored numeric counts without fetching the catalog again.
    await order(local, localOrder)
    assert.equal(await remote.count(), 0)
    await scope('All')
    await order(remote, remoteOrder)
    await order(local, localOrder)
    assert.deepEqual(await page.locator('main h2').allTextContents(), [
      'In your library',
      'Music catalog',
    ])

    // The paused seek must not count as 23 seconds of listening.
    const seek = page.locator('.cp-mini .cp-seek:enabled')
    await seek.fill('23')
    assert.equal(Number(await seek.inputValue()), 23)
    assert.deepEqual(reports, [])
    await page.locator('.cp-mini .cp-play[aria-label="Play"]').click()
    await page.waitForFunction(() => Number(document.querySelector('.cp-seek').value) >= 24.5)
    await Promise.all([
      page.waitForResponse(origin + '/api/songs/k/listening'),
      page.locator('.cp-mini .cp-play[aria-label="Pause"]').click(),
    ])
    assert.equal(reports.length, 1)
    const [{ session, elapsedMs }] = reports
    assert.ok(typeof session === 'string' && session.length > 0)
    assert.ok(
      Number.isInteger(elapsedMs) && elapsedMs >= 500 && elapsedMs < 5000,
      String(elapsedMs),
    )
    assert.deepEqual(errors, [])
    console.log(
      JSON.stringify({ engine: browser.browserType().name(), mobile, elapsedMs, pass: true }),
    )
  } finally {
    await page.close()
  }
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true })
  try {
    await Promise.all([run(browser, true), run(browser, false)])
  } finally {
    await browser.close()
  }
}
