// [BUNDLE=/path/to/build] node e2e/queue-players.mjs
// Every request is intercepted. Playback uses a silent mono WAV at 8 kHz.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53297'
const duration = 40
const clip = Buffer.alloc(44 + duration * 8000, 128)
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

const songs = ['Opening', 'Standby', 'Duet', 'Solo', 'Pending'].map((title) => ({
  id: title.toLowerCase(),
  title,
  artist: 'Fixture',
  album: '',
  duration,
  cover: null,
  hasLyrics: title !== 'Pending',
  hasStems: title !== 'Pending',
  status: title === 'Pending' ? 'processing' : 'ready',
  stage: title === 'Pending' ? 'Queued' : 'Ready',
  vocalVersion: title === 'Pending' ? undefined : 'fixture',
}))
function details(song) {
  const segments = [
    { start: 0, end: 20, singer: 1 },
    { start: 20, end: 40, singer: song.id === 'solo' ? 1 : 2 },
  ]
  return {
    ...song,
    singers: { count: segments[1].singer, segments },
    lyrics: segments.map(({ start, end }, i) => ({ start, end, text: 'Verse ' + i })),
    audio: {
      original: '/clip.wav',
      lead: '/clip.wav',
      backing: '/clip.wav',
      instrumental: '/clip.wav',
    },
  }
}

async function run(browser, mobile) {
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 820 } : { width: 1280, height: 840 },
    isMobile: mobile,
    hasTouch: mobile,
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  })
  const errors = []
  page.setDefaultTimeout(6000)
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', (route) => {
    const req = route.request()
    const { origin: host, pathname: p, protocol } = new URL(req.url())
    if (host !== origin) return route.abort()
    if (protocol === 'blob:') return route.continue()
    const reply = (json) => route.fulfill({ json })
    if (req.method() === 'GET') {
      if (req.isNavigationRequest())
        return route.fulfill({ path: path.join(root, 'index.html') })
      if (p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
        return route.fulfill({ path: path.join(root, p.slice(1)) })
      if (p === '/clip.wav') return route.fulfill({ contentType: 'audio/wav', body: clip })
      if (p === '/api/health') return reply({ offline: true })
      if (p === '/api/repairs') return reply([])
      if (p === '/api/suggestions') return reply({ items: [], source: 'library' })
      if (p === '/api/songs') return reply(songs)
      const song = songs.find((s) => p === '/api/songs/' + s.id && s.status === 'ready')
      if (song) return reply(details(song))
    } else if (req.method() === 'POST' && (p === '/api/queue/events' || p.endsWith('/played')))
      return reply({ ok: true })
    errors.push(req.method() + ' ' + p)
    return route.abort()
  })
  await page.addInitScript(() => {
    // Keep silent fixtures out of the system media session. Media keys
    // and audio-focus events have their own suite in media-controls.mjs.
    Object.defineProperty(navigator, 'mediaSession', { value: undefined })
    if (localStorage.getItem('pjevo.current')) return
    localStorage.setItem('pjevo.current', JSON.stringify('opening'))
    localStorage.setItem('pjevo.queue', JSON.stringify(['standby', 'duet', 'solo', 'pending']))
    localStorage.setItem(
      'pjevo.roster',
      JSON.stringify({
        enabled: false,
        names: ['Ana', 'Leo'],
        colors: [4, 2],
        voices: ['any', 'any'],
      }),
    )
  })

  const button = (name) => page.getByRole('button', { name, exact: true })
  const now = page.locator('.sq-now')
  const up = (title) =>
    page.locator('.sq-up').filter({ has: page.getByText(title, { exact: true }) })
  const open = async () => {
    await page.locator('.cp-queue:visible').first().click()
    await now.waitFor()
    assert.ok(await page.locator(mobile ? '.sq-stage' : '.sq-bottom').isVisible())
  }
  const close = async () => {
    await button('Close queue').click()
    await page.locator('.songQueue').waitFor({ state: 'hidden' })
  }
  const expand = () => page.locator('.cp-mini .cp-pop').click()
  const colors = { Ana: 'rgb(253, 157, 181)', Leo: 'rgb(251, 182, 124)' }
  const assignments = async (row, names) => {
    const players = row.locator('.sq-players .sq-player')
    await players.first().filter({ hasText: names[0] }).waitFor()
    assert.equal(await players.count(), 2)
    for (const [i, name] of names.entries()) {
      const player = players.nth(i)
      const label = await player.textContent()
      assert.ok(label.includes(name) && label.includes(String(i + 1)), label)
      assert.equal(await player.evaluate((el) => getComputedStyle(el).color), colors[name])
    }
  }
  const normal = ['Ana', 'Leo']
  const swapped = ['Leo', 'Ana']
  const seek = page.locator('.cp-seek')
  const lyric = async () => {
    assert.equal(Number(await seek.inputValue()), 17)
    const row = page.locator('.cp-current')
    assert.equal((await row.locator('.cp-turn-label').textContent()).trim(), 'Leo')
    assert.equal(await row.evaluate((el) => getComputedStyle(el).color), colors.Leo)
    const cue = row.locator('.cp-turn-next')
    assert.equal((await cue.textContent()).trim(), 'Ana in 3s')
    assert.equal(
      await cue
        .locator('.cp-count-fill')
        .evaluate((el) => getComputedStyle(el).backgroundColor),
      colors.Ana,
    )
  }
  try {
    await page.goto(origin)
    if (mobile) await expand()
    await open()
    await up('Duet').waitFor()
    assert.equal(await page.locator('.sq-swap').count(), 0)
    await close()
    if (!mobile) await expand()
    await page.locator('.cp-stage .cp-play[aria-label="Play"]:enabled').waitFor()
    const mixer = button('Vocal mixer')
    if ((await mixer.getAttribute('aria-pressed')) !== 'true') await mixer.click()
    await page.locator('.cp-parts summary').click()
    await button('By player').click()
    await mixer.click()
    await seek.fill('8')
    await button('Play').click()
    await button('Pause').waitFor()
    if (!mobile) await button('Minimize player').click()
    await open()
    await assignments(now, normal)
    await assignments(up('Standby'), normal)
    await assignments(up('Duet'), normal)
    for (const title of ['Solo', 'Pending']) {
      await up(title).waitFor()
      assert.equal(await up(title).locator('.sq-swap').count(), 0)
    }
    const before = Number(await seek.inputValue())
    await up('Duet').getByRole('button', { name: 'Swap parts for Duet' }).click()
    await assignments(up('Duet'), swapped)
    await assignments(now, normal)
    await assignments(up('Standby'), normal)
    await up('Duet').locator('.sq-grip').press('ArrowUp')
    await button('Reorder Duet, position 1 of 4').waitFor()
    await assignments(up('Duet'), swapped)
    await now.getByText('Opening', { exact: true }).waitFor()
    await close()
    await button('Pause').waitFor()
    await page.waitForFunction(
      (t) => Number(document.querySelector('.cp-seek').value) > t,
      before,
    )

    await button('Next song').click()
    await page.waitForFunction(
      () => JSON.parse(localStorage.getItem('pjevo.started')) === 'duet',
    )
    await button('Pause').click()
    await open()
    await assignments(now, swapped)
    await assignments(up('Standby'), normal)
    await close()
    if (!mobile) await expand()
    await seek.fill('17')
    await lyric()
    await button('Play queue').click()
    await button('Suggestions').click()
    await page.waitForURL(
      (url) => url.pathname === '/sing/duet' && url.searchParams.get('queue') === 'suggestions',
    )
    // Let the intercepted catalog refresh settle before WebKit tears down the page.
    await page.waitForLoadState('networkidle')
    await page.reload()
    await page.locator('.cp-stage .cp-play[aria-label="Play"]:enabled').waitFor()
    await page.locator('.cp-stage .sq-stage').waitFor()
    assert.equal(await button('Suggestions').getAttribute('aria-pressed'), 'true')
    await page
      .locator('.sq-tabs')
      .getByRole('button', { name: /Up next/ })
      .click()
    await assignments(now, swapped)
    await close()
    await lyric()
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ engine: browser.browserType().name(), mobile, pass: true }))
  } finally {
    await page.close()
  }
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true })
  try {
    await run(browser, true)
    await run(browser, false)
  } finally {
    await browser.close()
  }
}
