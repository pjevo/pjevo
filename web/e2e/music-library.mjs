// [BUNDLE=/path/to/build] node e2e/music-library.mjs
// Exercise the built UI against a private fixture, including an incomplete double album.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53281'
// Ten seconds of silent PCM with an 8 kHz, 8-bit mono WAV header.
const clip = Buffer.alloc(80044, 128)
Buffer.from(
  '52494646a438010057415645666d74201000000001000100401f0000401f0000010008006461746180380100',
  'hex',
).copy(clip)
const artist = { name: 'Začarani', type: 'Group', id: 'group', aliases: ['Šuma'] }
const guest = { name: 'Đurđa', id: 'guest' }
const track = (id, title, disc, position) => ({
  id, title, album: 'Noć & dan', artist: artist.name,
  music: {
    artists: [artist], releaseId: 'edition', albumArtist: artist.name,
    year: 1998, disc, track: position,
  },
  duration: 10, cover: null, status: 'ready', stage: 'Ready', hasLyrics: false,
})
const songs = [
  { ...track('other', 'Prelude', 1, 1), album: '', music: undefined, artist: 'Other' },
  track('end', 'Outro', 2, 1),
  track('start', 'Intro', 1, 1),
]
songs[1].music.artists.push(guest)
songs[1].artist = 'Začarani feat. Đurđa'
songs[2].music.tracks = [
  { disc: 1, track: 1, title: 'Intro' },
  { disc: 1, track: 2, title: 'Duga' },
  { disc: 2, track: 1, title: 'Outro' },
]

async function check(engine, mobile) {
  const browser = await engine.launch()
  try {
    const page = await browser.newPage({
      locale: 'en-US',
      viewport: mobile ? { width: 360, height: 800 } : { width: 1280, height: 840 },
      isMobile: mobile, hasTouch: mobile, reducedMotion: 'reduce',
    })
    page.setDefaultTimeout(5000)
    const errors = []
    let offline = false
    const shot = async (label) => {
      if (process.env.SHOTS)
        await page.screenshot({ path: path.join(process.env.SHOTS, label + '-' + engine.name() + '.png') })
    }
    page.on('pageerror', (error) => errors.push(error.message))
    await page.route('**/*', (route) => {
      const request = route.request()
      const { origin: host, pathname } = new URL(request.url())
      if (host !== origin) return route.abort()
      if (request.url().startsWith('blob:')) return route.continue()
      if (request.isNavigationRequest()) return route.fulfill({ path: path.join(root, 'index.html') })
      if (pathname.startsWith('/assets/') || pathname === '/site.webmanifest')
        return route.fulfill({ path: path.join(root, pathname) })
      const reply = (json) => route.fulfill({ json })
      if (pathname === '/api/health') return reply({ offline })
      if (pathname === '/api/songs') return reply(songs)
      if (pathname === '/api/repairs') return reply([])
      if (pathname === '/api/queue/events') return reply({ ok: true })
      if (pathname === '/api/suggestions') return reply({ items: [], nextCursor: null })
      const song = songs.find((s) => '/api/songs/' + s.id === pathname)
      if (song) return reply({ ...song, lyrics: [], audio: { original: '/clip.wav' } })
      if (pathname === '/clip.wav') return route.fulfill({ contentType: 'audio/wav', body: clip })
      if (pathname === '/api/songs/start/played') return reply({ ok: true })
      if (pathname === '/api/songs/start/listening') return reply({ listenedMs: 200 })
      if (pathname === '/api/search') return reply([])
      errors.push(pathname)
      return route.abort()
    })
    const main = page.locator('main')
    const heading = (name) => main.getByRole('heading', { name, exact: true })
    const search = page.locator('.search input')
    const fits = async () => assert.equal(await page.evaluate(() =>
      document.documentElement.scrollWidth <= window.innerWidth), true)
    await page.goto(origin + '/songs')
    await main.getByRole('link', { name: guest.name, exact: true }).click()
    await heading(guest.name).waitFor()
    assert.equal(new URL(page.url()).searchParams.get('id'), guest.id)
    assert.deepEqual(await main.locator('.songRow strong').allTextContents(), ['Outro'])
    await main.locator('.music-card').click()
    await heading('Noć & dan').waitFor()
    await page.reload()
    await heading('Disc 2').waitFor()
    await fits()
    await shot('album')
    assert.deepEqual(await main.locator('.songRow strong').allTextContents(), ['Intro', 'Duga', 'Outro'])
    await main.getByRole('button', { name: 'Add to queue', exact: true }).click()
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('pjevo.queue'))), ['start', 'end'])
    await main.getByRole('button', { name: 'Search', exact: true }).click()
    assert.equal(await search.inputValue(), 'Začarani Duga')
    await search.fill('suma')
    await heading('Artists').waitFor()
    await fits()
    await main.locator('.music-card').first().click()
    await heading(artist.name).waitFor()
    assert.equal(await main.locator('.songRow').count(), 2)
    await shot('artist')
    await search.fill('noc & dan')
    await heading('Albums').waitFor()
    await main.locator('.music-card').first().click()
    await heading('Noć & dan').waitFor()
    await main.getByRole('button', { name: 'Play', exact: true }).click()
    await page.waitForURL(/\/sing\/start/)
    await page.locator('.cp-stage .cp-empty a').filter({ hasText: artist.name }).click()
    await heading(artist.name).waitFor()
    assert.equal(await page.locator('.cp-stage').count(), 0)
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('pjevo.queue'))), ['end'])
    await page.locator('.cp-queue:visible').first().click()
    await page.locator('.sq-tabs').getByRole('button', { name: 'Search' }).click()
    await page.getByLabel('Search songs for queue').fill('djurdja')
    await page.locator('.sq-search-pane').getByText('Outro', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Close queue', exact: true }).click()
    offline = true
    await page.goto(origin + '/albums?id=edition')
    await main.getByRole('button', { name: 'Import audio', exact: true }).click()
    const form = page.getByRole('dialog')
    assert.equal(await form.locator('input[name=title]').inputValue(), 'Duga')
    assert.equal(await form.locator('input[name=album]').inputValue(), 'Noć & dan')
    await form.getByRole('button', { name: 'Close dialog' }).click()
    await main.locator('.music-back').click()
    await heading('Albums').waitFor()
    assert.equal(await main.locator('.music-card').count(), 1)
    if (mobile) await page.locator('.burger').click()
    await page.locator('.languagePicker select').selectOption('hr')
    await page.locator('nav').getByRole('link', { name: 'Izvođači', exact: true }).click()
    await heading('Izvođači').waitFor()
    await fits()
    await shot('artists')
    assert.equal(await main.locator('.music-card').count(), 3)
    assert.deepEqual(errors, [])
    console.log(engine.name(), 'artist and album navigation, search, localization and queue order passed')
  } finally {
    await browser.close()
  }
}
await check(chromium, false)
await check(webkit, true)
