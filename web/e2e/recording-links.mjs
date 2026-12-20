// [BUNDLE=/path/to/build] node e2e/recording-links.mjs
// All links are test inputs. The test intercepts all catalog and app requests.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53286'
const shared = 'https://tracks.example/share?p=selected'
const queuedLink = 'https://tracks.example/playlist-item/23'
const alias = 'https://go.example/favorite?t=15'
const index = {
  id: 'index',
  name: 'Tracks',
  namespace: 'sound',
  legacyIds: false,
  capabilities: ['search', 'resolve'],
  domains: ['tracks.example', 'go.example'],
  surfaces: ['music', 'video'],
  links: {
    music: 'https://tracks.example/recording/{id}',
    video: 'https://tracks.example/clip/{id}',
  },
}
const archive = {
  ...index,
  id: 'archive',
  name: 'Archive',
  capabilities: ['audio'],
  surfaces: [],
  domains: [],
  links: {},
}
const discovery = {
  ...index,
  id: 'discovery',
  namespace: 'info',
  name: 'Discovery',
  domains: ['info.example'],
  links: {},
}
const track = (externalId, title, catalogSource) => ({
  externalId,
  title,
  ...(catalogSource && { catalogSource }),
  artist: 'Fixture',
  cover: null,
  duration: 123,
})
const direct = track('sound~5', 'Shared recording', 'video')
const queued = { ...track('sound~queue-track', 'Queue recording', 'video'), album: 'Night', artists: ['Guest', 'Fixture'] }
const video = track('sound~item-33', 'Video result', 'video')
const music = { ...track('sound~song', 'Music result'), album: 'Day', artists: ['Fixture'] }
const upload = { ...track('info~5', 'Clip without audio', 'video'), artists: ['Fixture'] }
const request = ({ cover, ...row }) => ({ ...row, acquire: true })
const musicAlias = 'https://tracks.example/recording/5'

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
  await page.addInitScript(() => {
    const fetch = window.fetch
    window.uploads = []
    window.fetch = function (url, init) {
      if (url === '/api/import') {
        window.uploads.push(Object.fromEntries(Array.from(init.body.entries(), ([k, v]) =>
          [k, v instanceof File ? v.name : v],
        )))
      }
      return fetch.call(this, url, init)
    }
  })
  await page.route('**/*', (route) => {
    const req = route.request()
    const { origin: host, pathname: p, protocol, searchParams } = new URL(req.url())
    // WebKit exposes the local Media Session audio blob to request routing.
    if (host === origin && protocol === 'blob:') return route.continue()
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
            plugins: [archive, index, discovery],
          },
        })
      if (p === '/api/repairs') return reply([])
      if (p === '/api/songs') return reply(songs)
      if (p === '/api/suggestions') return reply({ items: [], nextCursor: null })
      const song = songs.find((s) => p === '/api/songs/' + s.id)
      if (song) return reply({
        ...song, lyrics: [], audio: { original: '/clip.wav' },
        credit: 'Tracks Music · LyricFind', repairCredit: 'Lyrics repair · Archive · Whisper',
      })
      if (p === '/clip.wav') {
        const clip = Buffer.alloc(80044, 128)
        Buffer.from(
          '52494646a438010057415645666d74201000000001000100401f0000401f0000010008006461746180380100',
          'hex',
        ).copy(clip)
        return route.fulfill({ body: clip, contentType: 'audio/wav' })
      }
      if (p === '/api/search') {
        const q = searchParams.get('q'),
          source = searchParams.get('source')
        lookups.push([q, source])
        if ([shared, alias, musicAlias].includes(q)) return reply([direct])
        if (q === queuedLink) return reply([queued])
        if (q === 'Fixture') return reply(source === 'video' ? [video, upload] : [music])
        return reply([])
      }
    }
    if (host === origin && req.method() === 'POST') {
      if (p === '/api/queue/events') return reply({ ok: true })
      if (p === '/api/requests') {
        const body = req.postDataJSON()
        posts.push(body)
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
      if (p === '/api/import') {
        const song = { ...upload, id: 'import' + songs.length, status: 'processing', stage: 'Queued' }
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
  const checkAttribution = async (target) => {
    const text = await target.evaluate((el) => [
      el.textContent,
      ...[...el.querySelectorAll('[title], [aria-label], a')].map((node) =>
        [node.title, node.getAttribute('aria-label'), node.getAttribute('href')].join(' ')),
    ].join(' '))
    assert.doesNotMatch(text, /Tracks|Archive|Discovery|tracks\.example|plugin:/)
  }
  try {
    await page.goto(origin)
    await search.fill('https://tracks.example.other.test/a')
    await page.getByText('Use an HTTPS link from a connected catalog.').waitFor()
    await page.waitForTimeout(500)
    assert.ok(!lookups.some(([q]) => q.includes('other.test')))
    await search.fill(shared)
    await page.getByRole('heading', { name: 'Video audio' }).waitFor()
    await result(direct).waitFor()
    await checkAttribution(page.locator('main'))
    await result(direct).click()
    await button('Request details').waitFor()
    assert.equal(await page.locator('.requestEntry .songByline').textContent(), 'Fixture')
    await checkAttribution(page.locator('.requestEntry'))
    assert.deepEqual(posts, [request(direct)])
    assert.ok(lookups.some(([q]) => q === shared))
    await button('Request details').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByText('Recording credits').click()
    await dialog.getByText('LyricFind', { exact: true }).waitFor()
    await checkAttribution(dialog)
    await button('Close dialog').click()

    // Both aliases go through the resolver, then match the existing request.
    await search.fill(musicAlias)
    await page.getByRole('heading', { name: 'Your request' }).waitFor()
    await button('Play queue').click()
    await page.locator('.sq-tabs').getByRole('button', { name: 'Search' }).click()
    const field = page.getByLabel('Search songs for queue')
    await field.fill(alias)
    await page.locator('.sq-search-pane').getByText('In your library').waitFor()
    assert.ok(
      await page.getByRole('button', { name: /^Requested Shared recording/ }).isDisabled(),
    )
    for (const link of [alias, musicAlias])
      assert.ok(lookups.some(([q, source]) => q === link && !source))
    await field.fill(queuedLink)
    const pane = page.locator('.sq-search-pane')
    await pane.getByText('Videos', { exact: true }).waitFor()
    await checkAttribution(pane)
    await button('Request Queue recording').click()
    await page.getByRole('button', { name: /^Requested Queue recording/ }).waitFor()
    assert.deepEqual(posts.at(-1), request(queued))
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
    await checkAttribution(page.locator('main'))
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      result(upload).filter({ hasText: 'Attach audio' }).click(),
    ])
    await chooser.setFiles({ name: 'track.wav', mimeType: 'audio/wav', buffer: Buffer.from('mock') })
    await result(upload).filter({ hasText: /Processing|Queued/ }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.uploads), [{
      file: 'track.wav', catalogId: upload.externalId, catalogSource: 'video',
      title: upload.title, artist: upload.artist, artists: JSON.stringify(upload.artists),
    }])
    await result(video).click()
    await result(video).filter({ hasText: 'Processing' }).waitFor()
    await button('Music catalog').click()
    await result(music).waitFor()
    await checkAttribution(page.locator('main'))
    assert.equal(new URL(page.url()).searchParams.get('scope'), 'music')
    assert.ok(lookups.some(([q, source]) => q === 'Fixture' && source === null))
    await result(music).click()
    await result(music).filter({ hasText: 'Processing' }).waitFor()
    assert.deepEqual(posts, [direct, queued, video, music].map(request))

    await page.goto(origin + '/?dialog=import')
    const form = page.getByRole('dialog')
    await form.getByLabel('Audio file').setInputFiles({
      name: 'local.wav', mimeType: 'audio/wav', buffer: Buffer.from('mock'),
    })
    const fieldLink = form.getByLabel(/Catalog link/)
    await fieldLink.fill('https://elsewhere.example/share')
    await button('Create karaoke mix').click()
    await form.getByText('Use an HTTPS link from a connected catalog.').waitFor()
    assert.deepEqual(await page.evaluate(() => window.uploads), [])
    await fieldLink.fill(shared)
    await form.getByLabel(/Album/).fill('Local album')
    await button('Create karaoke mix').click()
    await form.waitFor({ state: 'hidden' })
    assert.deepEqual(await page.evaluate(() => window.uploads), [{
      file: 'local.wav', title: '', artist: '', album: 'Local album', catalogLink: shared,
    }])

    await page.goto(origin + '/?dialog=about')
    await dialog.getByText('Connected features').waitFor()
    await checkAttribution(dialog)
    Object.assign(songs[0], { status: 'requested', viewCount: 123, countKind: 'views' })
    await page.goto(origin + '/requests')
    await button('Retrieve').click()
    await checkAttribution(dialog)
    assert.ok(await button('Retrieve and process').isDisabled())
    await dialog.getByRole('checkbox').check()
    assert.ok(await button('Retrieve and process').isEnabled())

    Object.assign(songs[0], {
      status: 'processing', stage: 'Retrieving audio',
      retry: { provider: 'plugin:archive:audio', retryAt: Date.now() + 60000, attempt: 1 },
    })
    await page.evaluate(() => localStorage.setItem('pjevo.language', 'hr'))
    await page.goto(origin + '/requests')
    const paused = page.locator('.requestEntry').filter({ hasText: direct.title })
    await paused.getByText('Preuzimanje · Pauza zbog ograničenja broja zahtjeva').waitFor()
    assert.equal(await paused.locator('.songByline').textContent(), 'Fixture · 123 pregleda')
    await checkAttribution(paused)

    Object.assign(songs[0], { status: 'ready', stage: 'Ready', retry: undefined })
    await page.goto(origin + '/sing/song1?panel=credits')
    const credits = page.locator('.cp-credits-dock')
    await credits.getByRole('link', { name: /LyricFind/ }).waitFor()
    await checkAttribution(page.locator('.cp-root'))
    assert.doesNotMatch(await credits.textContent(), /Lokalni zvučni zapis|Videokatalog/)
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
