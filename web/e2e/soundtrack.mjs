// [BUNDLE=/path/to/build] node e2e/soundtrack.mjs
// Catalog metadata is local. Every HTTP request is intercepted by this test.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'
import groups from '../src/playlists/crno-bijeli-svijet.json' with { type: 'json' }

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53290'
const [replaced, local, mapped, unmapped] = groups[0].tracks
const provider = {
  mode: 'service',
  plugins: [{
    id: 'records', name: 'Records', namespace: 'records', legacyIds: false,
    capabilities: ['search', 'audio'], domains: [], surfaces: ['music', 'video'],
    recordings: {
      [replaced.ref]: { externalId: 'records~original' },
      [mapped.ref]: { externalId: 'records~clip', catalogSource: 'video' },
    },
  }],
}
const clip = Buffer.alloc(80044, 128)
Buffer.from(
  '52494646a438010057415645666d74201000000001000100401f0000401f0000010008006461746180380100',
  'hex',
).copy(clip)

async function run(browser, offline) {
  const page = await browser.newPage({
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    viewport: offline ? { width: 390, height: 830 } : { width: 1280, height: 840 },
  })
  const errors = [], requests = [], searches = []
  const song = {
    id: 'local', title: local.title, artist: local.artist, duration: 10, externalId: null,
    status: 'ready', stage: 'Ready', cover: null, hasLyrics: false,
  }
  const songs = [song, {
    ...song, id: 'replacement', title: 'Edited title', requestedExternalId: 'records~original',
    externalId: 'records~replacement',
  }]
  page.setDefaultTimeout(6000)
  page.on('pageerror', (error) => errors.push(error.message))
  await page.route('**/*', (route) => {
    const req = route.request()
    const { origin: host, pathname: p, searchParams, protocol } = new URL(req.url())
    if (host !== origin) return route.abort()
    if (protocol === 'blob:') return route.continue()
    const reply = (json) => route.fulfill({ json })
    if (req.method() === 'GET') {
      if (req.isNavigationRequest()) return route.fulfill({ path: path.join(root, 'index.html') })
      if (p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
        return route.fulfill({ path: path.join(root, p.slice(1)) })
      if (p === '/api/health') return reply({ offline, provider })
      if (p === '/api/songs') return reply(songs)
      if (p === '/api/repairs') return reply([])
      if (p === '/api/search') {
        searches.push(searchParams.get('q'))
        return reply([])
      }
      const found = songs.find((s) => p === '/api/songs/' + s.id)
      if (found) return reply({ ...found, audio: { original: '/clip.wav' }, lyrics: [] })
      if (p === '/clip.wav') return route.fulfill({ contentType: 'audio/wav', body: clip })
    }
    if (req.method() === 'POST' && p === '/api/requests') {
      const body = req.postDataJSON()
      requests.push(body)
      const pending = { ...body, id: 'prepared', status: 'processing', stage: 'Queued', cover: null }
      songs.push(pending)
      return reply(pending)
    }
    if (req.method() === 'POST' && p === '/api/queue/events') return reply({ ok: true })
    errors.push(req.method() + ' ' + p)
    return route.abort()
  })
  const button = (name) => page.getByRole('button', { name, exact: true })
  const row = (title) => page.locator('main .songRow').filter({ has: page.getByText(title, { exact: true }) })
  try {
    await page.goto(origin + '/playlists/crno-bijeli-svijet')
    await page.locator('main .listActions').getByText(offline ? /1 ready$/ : /2 ready$/).waitFor()
    await button('Ready').click()
    await row(local.title).waitFor()
    assert.equal(await page.locator('main .songRow').count(), offline ? 1 : 2)
    if (!offline) await row('Edited title').waitFor()
    await button('All').click()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    assert.deepEqual(searches, [])
    assert.deepEqual(requests, [])
    if (offline) {
      await row(unmapped.title).getByRole('button', { name: 'Import audio' }).click()
      const form = page.getByRole('dialog')
      assert.equal(await form.locator('input[name=title]').inputValue(), unmapped.title)
      assert.equal(await form.locator('input[name=artist]').inputValue(), unmapped.artist)
      assert.equal(await form.locator('input[name=catalogLink]').count(), 0)
      assert.deepEqual(searches, [])
      assert.deepEqual(requests, [])
    } else {
      await row(mapped.title).getByRole('button', { name: 'Request' }).click()
      await row(mapped.title).getByText(/Processing|Queued/).waitFor()
      assert.deepEqual(requests, [{
        externalId: 'records~clip', catalogSource: 'video', acquire: true,
        title: mapped.title, artist: mapped.artist, duration: mapped.duration,
      }])
      await row(unmapped.title).getByRole('button', { name: 'Search' }).click()
      await page.getByText('No matching songs', { exact: true }).waitFor()
      assert.deepEqual(searches, [unmapped.title + ' ' + unmapped.artist])
      assert.equal(requests.length, 1)
    }
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ engine: browser.browserType().name(), offline, pass: true }))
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
