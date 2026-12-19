// [BUNDLE=/path/to/build] node e2e/recording-links.mjs
// All links are test inputs. The test intercepts all catalog and app requests.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53286'
const shared = 'https://www.tracks.example/watch?v=example0001&list=RDexample0001&start_radio=1'
const shorts = 'https://www.tracks.example/shorts/queueTrack1?si=example'
const track = (externalId, title, catalogSource) => ({
  externalId,
  title,
  catalogSource,
  artist: 'Fixture',
  cover: null,
  duration: 123,
})
const direct = track('example0001', 'Shared recording', 'video')
const queued = track('queueTrack1', 'Queue recording', 'video')
const video = track('searchWeb01', 'Video result', 'video')
const music = track('musicTest01', 'Music result')
const watch = (s) => 'https://www.tracks.example/watch?v=' + s.externalId
const songLink = (s) => 'https://music.tracks.example/watch?v=' + s.externalId

async function run(browser, mobile) {
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 820 } : { width: 1280, height: 840 },
    isMobile: mobile,
    hasTouch: mobile,
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  })
  const songs = [],
    posts = [],
    lookups = [],
    errors = []
  page.setDefaultTimeout(6000)
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', (route) => {
    const req = route.request()
    const { origin: host, pathname: p, searchParams } = new URL(req.url())
    const reply = (json) => route.fulfill({ json })
    if (host === origin && req.method() === 'GET') {
      if (req.isNavigationRequest())
        return route.fulfill({ path: path.join(root, 'index.html') })
      if (p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
        return route.fulfill({ path: path.join(root, p.slice(1)) })
      if (p === '/api/health')
        return reply({
          offline: false,
          provider: {
            mode: 'service',
            links: { domain: 'tracks.example', shortDomain: 'go.example' },
          },
        })
      if (p === '/api/repairs') return reply([])
      if (p === '/api/songs') return reply(songs)
      if (p === '/api/suggestions') return reply({ items: [], nextCursor: null })
      const song = songs.find((s) => p === '/api/songs/' + s.id)
      if (song) return reply({ ...song, lyrics: [] })
      if (p === '/api/search') {
        const q = searchParams.get('q'),
          source = searchParams.get('source')
        lookups.push([q, source])
        if (q === shared) return reply([direct])
        // The URL should identify a regular video even if the lookup lacks a source tag.
        if (q === shorts) return reply([{ ...queued, catalogSource: undefined }])
        if (q === 'Fixture') return reply(source === 'video' ? [video] : [music])
        return reply([])
      }
    }
    if (host === origin && req.method() === 'POST') {
      if (p === '/api/queue/events') return reply({ ok: true })
      if (p === '/api/requests') {
        const body = req.postDataJSON()
        posts.push([body.url, body.acquire])
        const found = [direct, queued, video, music].find((s) => s.title === body.title)
        const song = {
          ...found,
          id: 'song' + posts.length,
          status: 'processing',
          stage: 'Queued',
        }
        songs.push(song)
        return reply(song)
      }
    }
    errors.push(req.method() + ' ' + p)
    return route.abort()
  })
  const button = (name) => page.getByRole('button', { name, exact: true })
  const result = (s) => page.locator('[data-video-id="' + s.externalId + '"] button')
  const search = page.locator('.search input')
  try {
    await page.goto(origin)
    await search.fill(shared)
    await page.getByRole('heading', { name: 'Video audio' }).waitFor()
    await result(direct).click()
    await button('Request details').waitFor()
    assert.deepEqual(posts, [[watch(direct), true]])
    assert.ok(lookups.some(([q]) => q === shared))
    await button('Request details').click()
    const link = page.getByRole('link', { name: 'Open in the video catalog', exact: true })
    assert.equal(await link.getAttribute('href'), watch(direct))
    await button('Close dialog').click()

    // A Music alias and a short share link both resolve to the existing request.
    await search.fill(songLink(direct))
    await page.getByRole('heading', { name: 'Your request' }).waitFor()
    await button('Play queue').click()
    await page.locator('.sq-tabs').getByRole('button', { name: 'Search' }).click()
    const field = page.getByLabel('Search songs for queue')
    const alias = 'https://go.example/' + direct.externalId + '?t=15'
    await field.fill(alias)
    await page.locator('.sq-search-pane').getByText('In your library').waitFor()
    assert.ok(
      await page.getByRole('button', { name: /^Requested Shared recording/ }).isDisabled(),
    )
    assert.ok(!lookups.some(([q]) => q === alias || q === songLink(direct)))
    await field.fill(shorts)
    const pane = page.locator('.sq-search-pane')
    await pane.getByText('Videos', { exact: true }).waitFor()
    await button('Request Queue recording').click()
    await page.getByRole('button', { name: /^Requested Queue recording/ }).waitFor()
    assert.deepEqual(posts.at(-1), [watch(queued), true])
    await button('Close queue').click()

    await search.fill('Fixture')
    await result(music).waitFor()
    const filters = page.locator('.searchFilters button')
    assert.deepEqual(await filters.allTextContents(), [
      'All',
      'Library',
      'Music catalog',
      'Videos',
    ])
    await button('Videos').click()
    await result(video).waitFor()
    assert.equal(new URL(page.url()).search, '?q=Fixture&scope=videos')
    assert.ok(lookups.some(([q, source]) => q === 'Fixture' && source === 'video'))
    await page.reload()
    await result(video).waitFor()
    assert.equal(await button('Videos').getAttribute('aria-pressed'), 'true')
    await result(video).click()
    await result(video).filter({ hasText: 'Processing' }).waitFor()
    await button('Music catalog').click()
    await result(music).waitFor()
    assert.equal(new URL(page.url()).searchParams.get('scope'), 'music')
    assert.ok(lookups.some(([q, source]) => q === 'Fixture' && source === null))
    await result(music).click()
    await result(music).filter({ hasText: 'Processing' }).waitFor()
    assert.deepEqual(posts, [
      [watch(direct), true],
      [watch(queued), true],
      [watch(video), true],
      [songLink(music), true],
    ])
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ engine: browser.browserType().name(), mobile, pass: true }))
  } finally {
    await page.close()
  }
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true })
  try {
    await Promise.all([run(browser, false), run(browser, true)])
  } finally {
    await browser.close()
  }
}
