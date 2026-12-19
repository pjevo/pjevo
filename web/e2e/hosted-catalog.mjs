// [BUNDLE=/path/to/build] node e2e/hosted-catalog.mjs
// All requests are intercepted. Neither the app server nor a real catalog is used.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'https://pjevo.test'
const catalog = 'https://catalog.test'
const track = (externalId, title) => ({
  externalId,
  title,
  artist: 'Fixture',
  duration: 123,
  cover: 'https://images.example/vi/' + externalId + '/default.jpg',
})
const chart = track('hostChart01', 'Hosted chart')
const music = track('musicTest01', 'Hosted result')
const video = track('queueTrack1', 'Queue result')
const queued = {
  id: 'imported',
  externalId: music.externalId,
  title: music.title,
  artist: music.artist,
  cover: null,
  duration: 123,
  status: 'processing',
  stage: 'Queued',
  progress: 0,
}

// One second of silent mono PCM.
const wav = Buffer.alloc(44 + 16000)
wav.write('RIFF', 0)
wav.writeUInt32LE(wav.length - 8, 4)
wav.write('WAVEfmt ', 8)
wav.writeUInt32LE(16, 16)
wav.writeUInt16LE(1, 20)
wav.writeUInt16LE(1, 22)
wav.writeUInt32LE(8000, 24)
wav.writeUInt32LE(16000, 28)
wav.writeUInt16LE(2, 32)
wav.writeUInt16LE(16, 34)
wav.write('data', 36)
wav.writeUInt32LE(wav.length - 44, 40)

async function run(browser, mode) {
  const page = await browser.newPage({
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    viewport: { width: 1280, height: 840 },
  })
  const errors = [], lookups = [], songs = [], retries = []
  page.setDefaultTimeout(6000)
  page.on('pageerror', (e) => errors.push(e.message))
  await page.addInitScript(() => {
    // A previous builtin session left a still-fresh chart with third-party artwork.
    localStorage.setItem('pjevo.chart-v2', JSON.stringify({
      at: Date.now(),
      list: [{
        externalId: 'staleSong01',
        title: 'Stale chart',
        artist: 'Fixture',
        duration: 100,
        cover: 'https://images.example/vi/staleSong01/default.jpg',
      }],
    }))
    // Playwright may omit multipart file bytes in network events. Check the original body too.
    const request = window.fetch
    window.uploads = []
    window.fetch = function (url, init) {
      if (new URL(url, location.href).pathname === '/api/import') {
        window.uploads.push(Object.fromEntries(Array.from(init.body.entries(), ([key, value]) => [
          key, value instanceof File ? { name: value.name, size: value.size } : value,
        ])))
      }
      return request.call(this, url, init)
    }
  })
  await page.route('**/*', async (route) => {
    const req = route.request()
    const { origin: host, pathname: p, searchParams } = new URL(req.url())
    const reply = (json) => route.fulfill({ json })
    if (host === origin && req.method() === 'GET') {
      if (req.isNavigationRequest()) {
        const extra = mode === 'remote' ? ' ' + catalog : ''
        return route.fulfill({
          path: path.join(root, 'index.html'),
          headers: {
            'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy': `default-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:${extra}; connect-src 'self'${extra}; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'`,
          },
        })
      }
      if (p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
        return route.fulfill({ path: path.join(root, p.slice(1)) })
      if (p === '/api/health') return reply({ hosted: true, offline: false, provider: { mode, origin: catalog } })
      if (p === '/api/songs') return reply(songs)
      if (p === '/api/repairs') return reply([])
      if (p === '/api/suggestions') return reply({ items: [], source: 'library', hasMore: false })
    }
    if (host === origin && req.method() === 'POST') {
      if ((await req.allHeaders()).origin !== origin) errors.push('Missing origin on ' + p)
      if (p === '/api/queue/events') return reply({ accepted: true })
      if (p === '/api/songs/imported/retry' && mode === 'remote') {
        retries.push(req.postDataJSON())
        songs[0] = queued
        return reply(queued)
      }
      if (p === '/api/import' && mode === 'remote') {
        if (!req.headers()['content-type']?.startsWith('multipart/form-data;'))
          errors.push('Expected multipart upload')
        songs.push(queued)
        return reply(queued)
      }
    }
    if (host === catalog && mode === 'remote' && req.method() === 'GET') {
      const headers = await req.allHeaders()
      if (headers.cookie || headers.authorization || headers.referer || headers['x-pjevo-account'])
        errors.push('Private headers sent to catalog')
      lookups.push(p)
      const respond = (json, status = 200) =>
        route.fulfill({ json, status, headers: { 'Access-Control-Allow-Origin': origin } })
      if (p === '/v1/manifest')
        return respond({
          id: 'fixture',
          name: 'Hosted catalog',
          protocolVersion: 1,
          capabilities: ['search', 'resolve', 'charts'],
          surfaces: ['video', 'music'],
        })
      if (p === '/v1/charts' && searchParams.get('surface') === 'music')
        return respond({ items: [chart] })
      if (p === '/v1/search' && searchParams.get('surface') === 'music') {
        if (searchParams.get('q') === 'Fixture') return respond([music])
        if (searchParams.get('q') === 'broken') return respond({ error: 'Offline' }, 503)
      }
      if (p === '/v1/resolve' &&
          searchParams.get('url') === 'https://www.catalog.example/watch?v=' + video.externalId)
        return respond(video)
    }
    // Includes Pjevo search/acquisition, external artwork hosts and disabled provider calls.
    errors.push(req.method() + ' ' + req.url())
    return route.abort()
  })
  const button = (name) => page.getByRole('button', { name, exact: true })
  const search = page.locator('.search input')
  const row = (item) => page.locator('[data-video-id="' + item.externalId + '"]')
  const explore = page.getByRole('link', { name: 'Explore', exact: true })
  const openQueueSearch = async () => {
    await page.locator('.sq-tabs').getByRole('button', { name: 'Search' }).click()
    return page.getByLabel('Search songs for queue')
  }
  try {
    await page.goto(origin)
    await button('Play queue').waitFor()
    assert.equal(await page.getByText('Stale chart').count(), 0)
    if (mode === 'disabled') {
      assert.equal(await explore.count(), 0)
      await search.fill('Fixture')
      await page.getByText('No local matches.').waitFor()
      await button('Play queue').click()
      const field = await openQueueSearch()
      await field.fill('Fixture')
      await page.locator('.sq-search-pane').getByText('No matching songs.').waitFor()
      // Allow the main and queue search debounce intervals to elapse.
      await page.waitForTimeout(500)
      assert.deepEqual(lookups, [])
    } else {
      await explore.waitFor()
      await row(chart).waitFor()
      await search.fill('Fixture')
      const attach = row(music).getByRole('button', { name: /Attach audio/i })
      await attach.waitFor()
      const resultsURL = page.url()
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), attach.click()])
      assert.equal(songs.length, 0)
      await chooser.setFiles({ name: 'fixture.wav', mimeType: 'audio/wav', buffer: wav })
      await row(music).getByText(/Processing|Queued/).waitFor()
      assert.equal(page.url(), resultsURL)
      assert.deepEqual(await page.evaluate(() => window.uploads), [{
        file: { name: 'fixture.wav', size: wav.length },
        catalogLink: 'https://music.catalog.example/watch?v=' + music.externalId,
        title: music.title,
        artist: music.artist,
      }])
      await button('Play queue').click()
      await page.locator('.sq-up .sq-song b').filter({ hasText: music.title }).waitFor()
      const field = await openQueueSearch()
      await field.fill('https://short.example/' + video.externalId + '?si=private')
      const pane = page.locator('.sq-search-pane')
      await pane.getByText(video.title, { exact: true }).waitFor()
      await pane.getByRole('button', { name: /Attach audio/i }).waitFor()
      await field.fill('broken')
      await pane.getByRole('alert').waitFor()
      await button('Close queue').click()
      await search.fill('broken')
      await page.locator('main .empty').filter({ hasText: /unavailable|failed/i }).waitFor()
      assert.ok(lookups.includes('/v1/charts'))
      assert.ok(lookups.includes('/v1/resolve'))
      assert.ok(lookups.filter((p) => p === '/v1/search').length >= 3)
      assert.equal(songs.length, 1)

      // The service still has the upload. A temporary worker failure must
      // offer a retry without opening a file picker or requesting a download.
      songs[0] = { ...queued, status: 'failed', hasSource: true }
      songs.push({ ...queued, id: 'missing', title: 'No source', externalId: video.externalId,
        status: 'failed', hasSource: false })
      await page.goto(origin + '/requests')
      const saved = page.locator('.requestEntry').filter({ hasText: music.title })
      const missing = page.locator('.requestEntry').filter({ hasText: 'No source' })
      await missing.getByRole('button', { name: 'Attach audio' }).waitFor()
      assert.equal(await missing.getByRole('button', { name: 'Retry' }).count(), 0)
      await saved.getByRole('button', { name: 'Retry' }).click()
      await button('Retry processing').click()
      await saved.locator('.prep').waitFor()
      assert.deepEqual(retries, [{ acquire: false }])
      assert.deepEqual(await page.evaluate(() => window.uploads), [])
    }
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ engine: browser.browserType().name(), mode, pass: true }))
  } finally {
    await page.close()
  }
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true })
  try {
    await Promise.all([run(browser, 'remote'), run(browser, 'disabled')])
  } finally {
    await browser.close()
  }
}
