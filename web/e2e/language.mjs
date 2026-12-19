// [BUNDLE=/path/to/build] node e2e/language.mjs
// Synthetic library only. Browser preferences and tabs are isolated from the user.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53283'
const songs = ['Home', 'Summer'].map((title, i) => ({
  id: 'song' + i,
  title,
  artist: 'Artist',
  album: '',
  duration: 150,
  cover: null,
  status: 'ready',
  stage: 'Ready',
  hasLyrics: true,
  playedAt: null,
}))

// Silent PCM lets the browser exercise the actual player and its playback clock.
const clip = Buffer.alloc(44 + 8000 * songs[0].duration, 128)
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

async function run(engine) {
  const browser = await engine.launch()
  try {
    const mobile = engine === webkit
    const context = await browser.newContext({
      locale: 'hr-HR',
      viewport: mobile ? { width: 360, height: 800 } : { width: 1280, height: 840 },
      isMobile: mobile,
      hasTouch: mobile,
      reducedMotion: 'reduce',
    })
    const errors = []
    let audioLoads = 0
    context.on('page', (page) => page.on('pageerror', (err) => errors.push(err.message)))
    context.setDefaultTimeout(5000)
    await context.route('**/*', (route) => {
      const request = route.request()
      const { origin: host, pathname, protocol } = new URL(request.url())
      if (host !== origin) return route.abort()
      if (protocol === 'blob:') return route.continue()
      if (request.isNavigationRequest())
        return route.fulfill({ path: path.join(root, 'index.html') })
      if (
        pathname.startsWith('/assets/') ||
        pathname === '/site.webmanifest' ||
        pathname === '/spotlight.png'
      )
        return route.fulfill({ path: path.join(root, pathname) })
      const reply = (json) => route.fulfill({ json })
      if (pathname === '/api/health') return reply({ offline: true, playlists: true })
      if (pathname === '/api/songs') return reply(songs)
      if (pathname === '/api/playlists')
        return reply([{ id: 'one', name: 'Search', songIds: ['song0'], revision: 1 }])
      if (pathname === '/api/repairs') return reply([])
      if (pathname === '/api/queue/events') return reply({ ok: true })
      if (pathname === '/api/songs/song0/played') return reply({ ok: true })
      if (pathname === '/api/songs/song0')
        return reply({ ...songs[0], lyrics: [], audio: { original: '/clip.wav' } })
      if (pathname === '/clip.wav') {
        audioLoads++
        return route.fulfill({ contentType: 'audio/wav', body: clip })
      }
      errors.push(pathname)
      return route.abort()
    })
    const page = await context.newPage()
    const language = (target, code) =>
      target.locator('html[lang="' + code + '"] .app').waitFor()
    const changeBrowser = (codes) =>
      page.evaluate((codes) => {
        Object.defineProperty(navigator, 'languages', { configurable: true, value: codes })
        window.dispatchEvent(new Event('languagechange'))
      }, codes)
    const openMenu = async () => {
      if (mobile && !(await page.locator('.sidebar').isVisible()))
        await page.locator('.burger').click()
    }
    const picker = page.locator('.languagePicker select')
    const songsURL = origin + '/songs?sort=title'
    await page.goto(songsURL)
    await language(page, 'hr')
    await page.getByText('2 pjesme', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Sljedeća pjesma' }).waitFor()
    await page.locator('.songRow').getByText('Home', { exact: true }).waitFor()
    await page.getByLabel('Poredaj pjesme').selectOption({ label: 'Izvođač' })
    assert.equal(page.url(), origin + '/songs?sort=artist')
    await page.getByRole('button', { name: 'Reproduciraj', exact: true }).click()
    await page.waitForFunction(() => document.querySelector('.cp-seek').valueAsNumber > 0.1)
    await openMenu()
    await page.getByRole('combobox', { name: 'Jezik aplikacije' }).waitFor()
    assert.equal(await picker.inputValue(), 'auto')
    await page.getByRole('link', { name: 'Početna', exact: true }).waitFor()
    await page.getByRole('link', { name: 'Search', exact: true }).waitFor()
    await changeBrowser(['ja-JP', 'en-GB', 'hr'])
    await language(page, 'en')
    await page.getByRole('combobox', { name: 'App language' }).waitFor()
    assert.equal(await page.title(), 'Songs · Pjevo')
    const elapsed = Number(await page.locator('.cp-seek').inputValue())
    await changeBrowser(['fr', 'hr-BA', 'en'])
    await language(page, 'hr')
    await page.getByRole('button', { name: 'Pauziraj', exact: true }).waitFor()
    await page.waitForFunction(
      (before) => document.querySelector('.cp-seek').valueAsNumber > before,
      elapsed,
    )
    assert.equal(audioLoads, 1)
    // Explicitly pin the already-active language, then change the browser.
    await picker.selectOption('hr')
    await changeBrowser(['en'])
    assert.equal(await picker.inputValue(), 'hr')
    assert.equal(await page.title(), 'Pjesme · Pjevo')
    assert.equal(await page.url(), origin + '/songs?sort=artist')
    await picker.selectOption('en')
    await page.reload()
    await language(page, 'en')
    await openMenu()
    assert.equal(await picker.inputValue(), 'en')
    await page.getByRole('link', { name: 'Home', exact: true }).click()
    await page.getByRole('button', { name: 'Sing now' }).waitFor()
    await page.getByRole('textbox', { name: 'Search songs and artists' }).fill('Summer')
    await page.getByRole('heading', { name: 'Search results' }).waitFor()
    const url = page.url()
    const other = await context.newPage()
    await other.goto(origin)
    await language(other, 'en')
    await openMenu()
    await picker.selectOption('auto')
    await language(page, 'hr')
    await language(other, 'hr')
    assert.equal(await page.evaluate(() => localStorage.getItem('pjevo.language')), null)
    assert.equal(page.url(), url)
    assert.equal(await page.locator('.search input').inputValue(), 'Summer')
    await page.getByRole('heading', { name: 'Rezultati pretraživanja' }).waitFor()
    await changeBrowser(['fr-FR'])
    await language(page, 'en')
    await other.close()
    await page.evaluate(() => localStorage.setItem('pjevo.language', 'unknown'))
    await page.reload()
    await language(page, 'hr')
    assert.equal(await picker.inputValue(), 'auto')
    await openMenu()
    await page.getByRole('link', { name: 'Search', exact: true }).click()
    await page.getByRole('heading', { name: 'Search', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Preimenuj popis pjesama' }).waitFor()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    assert.deepEqual(errors, [])
    console.log(
      engine.name(),
      'language selection, browser changes, persistence and tab sync passed',
    )
  } finally {
    await browser.close()
  }
}
await run(chromium)
await run(webkit)
