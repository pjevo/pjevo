// [BUNDLE=/path/to/build] node e2e/nav-resume.mjs
// No server or library access. All page navigations load the local SPA fixture.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53294'
const duration = 50
const songs = ['Opening', 'Quiet & Bright', 'Finale'].map((title, i) => ({
  id: String(i + 1).repeat(32),
  title,
  artist: 'Fixture',
  album: '',
  duration,
  cover: null,
  status: 'ready',
  stage: 'Ready',
  instrumental: i === 0,
  hasLyrics: i === 1,
  lyricsStage: ['instrumental', 'ready', 'unavailable'][i],
  plays: 0,
  playedAt: null,
}))

// Silent, unsigned 8-bit mono PCM. Use real browser decoding and seek controls.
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

async function run(browser, mobile) {
  const engine = browser.browserType().name()
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 820 } : { width: 1280, height: 840 },
    isMobile: mobile,
    hasTouch: mobile,
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  })
  const played = [],
    ratings = [],
    errors = []
  let documents = 0
  // Parallel desktop and mobile tabs must not pause each other via system media focus.
  // media-controls.mjs exercises that integration separately.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'mediaSession', { value: undefined })
    const wake = { requests: [], held: 0, denied: false }
    window.wake = wake
    Object.defineProperty(navigator, 'wakeLock', {
      value: {
        async request(type) {
          wake.requests.push(type)
          if (wake.denied) throw new DOMException('Gesture required', 'NotAllowedError')
          wake.held++
          return Object.assign(new EventTarget(), {
            type,
            released: false,
            async release() {
              if (this.released) return
              this.released = true
              wake.held--
              this.dispatchEvent(new Event('release'))
            },
          })
        },
      },
    })
  })
  const locks = (count) => page.waitForFunction((n) => window.wake.held === n, count)
  page.setDefaultTimeout(6000)
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', (route) => {
    const req = route.request()
    const { origin: host, pathname: p, protocol } = new URL(req.url())
    if (host !== origin) return route.abort()
    if (protocol === 'blob:') return route.continue()
    const reply = (json) => route.fulfill({ json })
    if (req.method() === 'GET') {
      if (req.isNavigationRequest()) {
        documents++
        return route.fulfill({ path: path.join(root, 'index.html') })
      }
      if (p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
        return route.fulfill({ path: path.join(root, p.slice(1)) })
      if (p === '/clip.wav') return route.fulfill({ contentType: 'audio/wav', body: clip })
      if (p === '/api/health') return reply({ offline: false })
      if (p === '/api/repairs' || p === '/api/search') return reply([])
      if (p === '/api/suggestions') return reply({ items: [], nextCursor: null })
      if (p === '/api/songs') return reply(songs)
      if (songs.some((s) => p === '/api/songs/' + s.id + '/feedback'))
        return reply({ good: 0, bad: 0, job: null })
      const song = songs.find((s) => p === '/api/songs/' + s.id)
      if (song)
        return reply({
          ...song,
          audio: { original: '/clip.wav' },
          lyrics: song === songs[1] ? [{ start: 5, end: 40, text: 'Verse' }] : [],
        })
    }
    if (req.method() === 'POST') {
      if (p === '/api/queue/events') return reply({ ok: true })
      if (songs.some((s) => p === '/api/songs/' + s.id + '/feedback')) {
        ratings.push(req.postDataJSON())
        return reply({ good: 1, bad: ratings.length - 1, job: null })
      }
      const song = songs.find((s) => p === '/api/songs/' + s.id + '/played')
      if (song) {
        played.push(song.title)
        return reply({ ok: true })
      }
    }
    errors.push(req.method() + ' ' + p)
    return route.abort()
  })
  const button = (name) => page.getByRole('button', { name, exact: true })
  const navigate = async (name) => {
    if (mobile) await button('Open menu').click()
    const link = page.locator('nav').getByRole('link', { name, exact: true })
    assert.equal(
      new URL(await link.getAttribute('href'), origin).pathname,
      '/' + name.toLowerCase(),
    )
    await link.click()
  }
  const route = (path, params = {}) =>
    page.waitForURL(
      (url) =>
        url.pathname === path &&
        Object.entries(params).every(([k, v]) => url.searchParams.get(k) === v),
    )
  const library = async () => {
    await route('/songs')
    await page.getByRole('heading', { name: 'Songs', exact: true }).waitFor()
  }
  const player = page.locator('.cp-stage')
  const seek = player.locator('.cp-seek:enabled')
  const time = async () => Number(await seek.inputValue())
  const playing = player.locator('.cp-play[aria-label="Pause"]')
  const paused = player.locator('.cp-play[aria-label="Play"]')
  const track = async (song, params) => {
    await route('/sing/' + song.id, params)
    await player.locator('.cp-info').getByText(song.title, { exact: true }).waitFor()
    await seek.waitFor()
  }
  const lyricsEditor = async (song, action) => {
    const mixer = button('Vocal mixer')
    if ((await mixer.getAttribute('aria-pressed')) !== 'true') await mixer.click()
    await button('Close mixer').waitFor()
    assert.equal(await player.locator('.cp-mix .cp-edit').count(), 0)
    if (action === 'Edit lyrics') await player.getByRole('slider', { name: 'Lyric delay' }).waitFor()
    else {
      assert.equal(await player.locator('.cp-lyrics-tools').count(), 0)
      await player.locator('.cp-empty').getByRole('button', { name: action }).waitFor()
    }
    await button('Report a problem').click()
    await button('Send report').waitFor()
    const edit = player.locator('.cp-feedback-dock').getByRole('button', { name: action })
    await edit.click()
    await track(song, { panel: 'editor' })
    await button('Close lyrics editor').click()
    await track(song, { panel: 'feedback' })
    await edit.waitFor()
    await button('Close feedback').click()
  }
  try {
    await page.goto(origin)
    const logo = page.locator('.brand img')
    assert.equal(await logo.getAttribute('alt'), 'Pjevo')
    await logo.evaluate((image) => image.decode())
    assert.equal(
      await page.locator('meta[property="og:url"]').getAttribute('content'),
      'https://pjevo.com/',
    )
    await navigate('Explore')
    await button('Queen').click()
    await route('/explore', { artist: 'Queen' })
    await navigate('Songs')
    await library()
    await page.goBack()
    await route('/explore', { artist: 'Queen' })
    await page.locator('.pills .chosen').filter({ hasText: 'Queen' }).waitFor()
    await page.goForward()
    await library()
    assert.equal(documents, 1, 'Internal navigation should keep the player mounted')
    await page.goto(origin + '/songs')
    await library()
    await page.reload()
    await library()
    await page.waitForFunction(() => document.title === 'Songs · Pjevo')

    const query = songs[1].title
    const search = page.locator('.search input')
    const instrumental = page.locator('main .songRow').filter({ hasText: songs[0].title })
    await instrumental.getByText('Instrumental', { exact: false }).waitFor()
    assert.equal(await instrumental.getByText('No lyrics').count(), 0)
    await search.fill(songs[0].title)
    await route('/search', { q: songs[0].title })
    await instrumental.locator('.songByline').filter({ hasText: 'Instrumental' }).waitFor()
    await search.fill(query)
    await route('/search', { q: query })
    await page.getByRole('heading', { name: 'Search results' }).waitFor()
    await page.goBack()
    await library()
    assert.equal(await search.inputValue(), '')

    await page.locator('main .rowTitle').filter({ hasText: query }).click()
    await track(songs[1])
    if (mobile) await locks(1)
    await playing.click()
    await paused.waitFor()
    assert.deepEqual(await page.evaluate(() => window.wake.requests), mobile ? ['screen'] : [])
    if (mobile) await locks(1)
    await seek.fill('17')
    await button('Play queue').click()
    const suggestions = page.locator('.sq-tabs').getByRole('button', { name: 'Suggestions' })
    await suggestions.click()
    await route('/sing/' + songs[1].id, { queue: 'suggestions' })
    await page.reload()
    await track(songs[1], { queue: 'suggestions' })
    await suggestions.waitFor()
    assert.equal(await suggestions.getAttribute('aria-pressed'), 'true')
    await button('Close queue').click()
    await suggestions.waitFor({ state: 'hidden' })
    await paused.waitFor()
    await lyricsEditor(songs[1], 'Edit lyrics')
    assert.equal(await time(), 17)
    assert.deepEqual(played, [query])
    assert.deepEqual(ratings, [])
    assert.equal(await button('Repeat song').count(), 0)
    assert.equal(await player.locator('.cp-audio-options .cp-queue').count(), 1)
    assert.equal(await player.locator('.cp-queue span').isVisible(), !mobile)
    await button('Like song').waitFor()

    await paused.click()
    await playing.waitFor()
    await button('Good').click()
    await player.getByText('Rating saved', { exact: true }).waitFor()
    assert.deepEqual(ratings, [{ rating: 'good', reasons: [] }])
    assert.equal(await player.locator('.cp-feedback-dock').count(), 0)
    await button('Report a problem').click()
    await button('Wrong words').click()
    await button('Send report').click()
    await player.getByText('Report sent', { exact: true }).waitFor()
    assert.equal(ratings.length, 2)
    assert.equal(ratings[1].rating, 'bad')
    assert.deepEqual(ratings[1].reasons, ['wrong_words'])
    assert.ok(ratings[1].position >= 17 && ratings[1].position <= (await time()))
    assert.ok(await playing.isVisible())
    await page.waitForFunction(() => Number(document.querySelector('.cp-seek').value) > 17.5)
    // Exercise both browser policies even on machines that always allow
    // autoplay. Keep decoding real PCM and withhold resume until a gesture.
    const block = engine === 'chromium' && mobile
    if (block)
      await page.addInitScript(() => {
        let locked = true
        window.addEventListener('pointerdown', () => (locked = false), {
          capture: true,
          once: true,
        })
        window.AudioContext = class extends AudioContext {
          get state() {
            return locked ? 'suspended' : super.state
          }
          resume() {
            return locked ? new Promise(() => {}) : super.resume()
          }
        }
      })
    const before = await time()
    await page.reload()
    await track(songs[1])
    // WebKit can require a new user gesture depending on the host's policy.
    if (engine === 'chromium') await (block ? paused : playing).waitFor()
    const resumed = await playing.isVisible()
    if (!resumed) assert.match(await player.locator('.cp-info').textContent(), /Press play/i)
    const after = await time()
    assert.ok(after >= before - 0.3 && after < before + 2, JSON.stringify({ before, after }))
    if (!resumed) await paused.click()
    await page.waitForFunction(
      (t) => Number(document.querySelector('.cp-seek').value) > t + 0.2,
      after,
    )
    await playing.click()

    // Back dismisses the queue. It must not restore the song that was playing
    // when the queue opened, or restart the current performance.
    await button('Play queue').click()
    const now = page.locator('.sq-now')
    await now.getByText(query, { exact: true }).waitFor()
    await button('Next song').click()
    await track(songs[2], { queue: 'up' })
    await now.getByText(songs[2].title, { exact: true }).waitFor()
    await playing.waitFor()
    assert.ok((await time()) < 2)
    await seek.fill('23')
    await page.waitForFunction(() => Number(document.querySelector('.cp-seek').value) > 23)
    const queuedAt = await time()
    await page.goBack()
    await page.locator('.songQueue').waitFor({ state: 'hidden' })
    await track(songs[2])
    assert.ok(!new URL(page.url()).searchParams.has('queue'))
    await playing.waitFor()
    const closedAt = await time()
    assert.ok(
      closedAt >= queuedAt && closedAt < queuedAt + 2,
      JSON.stringify({ queuedAt, closedAt }),
    )
    await playing.click()
    assert.deepEqual(played, [query, songs[2].title])
    await lyricsEditor(songs[2], 'Add timed lyrics')
    if (mobile) await locks(1)

    // Another tab can change the shared selection between a pause and reload.
    // The mini player's URL carries no track identifier to mask that race.
    await button('Minimize player').click()
    await library()
    await locks(0)
    const mini = page.locator('.cp-mini')
    const miniSeek = mini.locator('.cp-seek:enabled')
    await miniSeek.fill('26')
    await page.evaluate(
      (id) => localStorage.setItem('pjevo.current', JSON.stringify(id)),
      songs[1].id,
    )
    await page.reload()
    await library()
    await mini.locator('.cp-play[aria-label="Play"]').waitFor()
    assert.ok((await mini.locator('.cp-info').innerText()).includes(songs[2].title))
    assert.equal(Number(await miniSeek.inputValue()), 26)
    assert.deepEqual(played, [query, songs[2].title])

    // A media key changes the mini player's song while the user is typing.
    // Leaving the dialog mounted also preserves inputs that haven't been saved.
    if (mobile) await button('Open menu').click()
    await button('Import music').click()
    const title = page.locator('input[name="title"]')
    await title.fill('Unsaved title')
    await title.dispatchEvent('keydown', { key: 'MediaTrackNext', code: 'MediaTrackNext' })
    await mini.locator('.cp-info').getByText(songs[0].title, { exact: true }).waitFor()
    await mini.locator('.cp-play[aria-label="Pause"]').waitFor()
    assert.ok(await title.isVisible())
    assert.equal(await title.inputValue(), 'Unsaved title')
    await button('Close dialog').click()
    await mini.locator('.cp-play').click()
    assert.deepEqual(played, [query, songs[2].title, songs[0].title])
    assert.deepEqual(await page.evaluate(() => window.wake.requests), [])
    if (mobile) await page.evaluate(() => { window.wake.denied = true })
    await mini.locator('.cp-info').click()
    await track(songs[0])
    if (mobile) {
      await page.waitForFunction(() => window.wake.requests.length > 0)
      await page.evaluate(() => { window.wake.denied = false })
    }
    await player.locator('.cp-empty').getByText('Instrumental', { exact: true }).waitFor()
    assert.equal(await button('Add timed lyrics').count(), 0)
    if (mobile) {
      await button('Report a problem').tap()
      await locks(1) // The next gesture retries the denied request.
    } else await button('Report a problem').click()
    await button('Add timed lyrics').waitFor()
    assert.equal(await button('Lyrics too early').count(), 0)
    await button('This song has vocals').click()
    await button('Send report').click()
    await player.getByText('Report sent', { exact: true }).waitFor()
    assert.deepEqual(ratings.at(-1).reasons, ['missing_lyrics'])
    if (mobile) {
      for (const hidden of [true, false]) {
        await page.evaluate((hidden) => {
          Object.defineProperty(document, 'hidden', { value: hidden, configurable: true })
          Object.defineProperty(document, 'visibilityState', {
            value: hidden ? 'hidden' : 'visible', configurable: true,
          })
          document.dispatchEvent(new Event('visibilitychange'))
        }, hidden)
        await locks(hidden ? 0 : 1)
      }
      await button('Vocal mixer').click()
      await button('Audio devices').click()
      const keepOn = page.getByRole('switch', { name: 'Keep screen on' })
      assert.equal(await keepOn.isChecked(), true)
      await keepOn.click()
      await locks(0)
      await page.reload()
      assert.equal(await keepOn.isChecked(), false)
      assert.deepEqual(await page.evaluate(() => window.wake.requests), [])
      await keepOn.click()
      await locks(1)
    }
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ engine, mobile, resumed, before, after, pass: true }))
  } finally {
    await page.close()
  }
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({
    headless: true,
    args: engine === chromium ? ['--autoplay-policy=no-user-gesture-required'] : [],
  })
  try {
    await Promise.all([run(browser, true), run(browser, false)])
  } finally {
    await browser.close()
  }
}
