// Run with Playwright installed: node e2e/media-controls.mjs
// BUNDLE points to a staging build instead of web/dist. No requests reach a server.
import { chromium, webkit } from 'playwright'
import assert from 'node:assert/strict'
import path from 'node:path'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53295'
const seed = ['s2', 's1', 's3']
const songs = Array.from({ length: 6 }, (_, i) => ({
  id: 's' + i,
  title: 'Fixture ' + i,
  artist: 'Sample Artist',
  album: 'Album',
  cover: null,
  externalId: null,
  duration: 60,
  createdAt: 1000,
  playedAt: null,
  plays: 0,
  liked: false,
  hasLyrics: false,
  hasStems: false,
  status: 'ready',
  stage: 'Ready',
  error: null,
}))

// A silent mono PCM file exercises real Web Audio playback and seeking.
const clip = Buffer.alloc(44 + 60 * 8000 * 2)
clip.write('RIFF', 0)
clip.writeUInt32LE(clip.length - 8, 4)
clip.write('WAVEfmt ', 8)
clip.writeUInt32LE(16, 16)
clip.writeUInt16LE(1, 20)
clip.writeUInt16LE(1, 22)
clip.writeUInt32LE(8000, 24)
clip.writeUInt32LE(16000, 28)
clip.writeUInt16LE(2, 32)
clip.writeUInt16LE(16, 34)
clip.write('data', 36)
clip.writeUInt32LE(clip.length - 44, 40)

function mockBrowser({ session, seed }) {
  localStorage.setItem('pjevo.current', JSON.stringify('s0'))
  localStorage.setItem('pjevo.queue', JSON.stringify(seed))
  const handlers = new Map()
  const mock = {
    metadata: null,
    playbackState: 'none',
    position: null,
    invalidPositions: 0,
    setActionHandler(action, handler) {
      if (handler) handlers.set(action, handler)
      else handlers.delete(action)
    },
    setPositionState(state) {
      if (
        state &&
        !(
          state.duration > 0 &&
          state.playbackRate > 0 &&
          state.position >= 0 &&
          state.position <= state.duration
        )
      )
        this.invalidPositions++
      this.position = state ?? null
    },
  }
  Object.defineProperty(navigator, 'mediaSession', { value: session ? mock : undefined })
  // Count the silent Media Session clip: when it is made and each time it plays.
  const Native = window.Audio
  window.clips = { made: 0, played: 0 }
  window.Audio = function (...args) {
    const audio = new Native(...args)
    if (String(args[0]).startsWith('blob:')) {
      window.clips.made++
      audio.play = () => {
        window.clips.played++
        return Native.prototype.play.call(audio)
      }
    }
    return audio
  }
  Object.defineProperty(window, 'MediaMetadata', {
    value: class {
      constructor(data) {
        Object.assign(this, data)
      }
    },
  })
  window.transport = ({ action, key, repeat = false, seekTime, seekOffset }) => {
    if (action) {
      const handler = handlers.get(action)
      if (!handler) throw Error('Missing media action ' + action)
      handler({ action, seekTime, seekOffset })
    } else {
      const target = document.activeElement || document.body
      const init = { key, code: key, bubbles: true, cancelable: true, repeat }
      target.dispatchEvent(new KeyboardEvent('keydown', init))
      target.dispatchEvent(new KeyboardEvent('keyup', init))
    }
  }
}

async function run(browser, engine, session) {
  const mobile = engine === 'webkit'
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 820 } : { width: 1280, height: 840 },
    isMobile: mobile,
    hasTouch: mobile,
    serviceWorkers: 'block',
  })
  page.setDefaultTimeout(5000)
  const errors = [],
    events = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.addInitScript(mockBrowser, { session, seed })
  await page.route('**/*', async (r) => {
    const req = r.request(),
      url = new URL(req.url()),
      p = url.pathname
    if (url.origin !== origin) return r.abort()
    // WebKit exposes the local Media Session audio blob to request routing.
    if (url.protocol === 'blob:') return r.continue()
    const reply = (json) => r.fulfill({ json })
    if (req.method() === 'POST' && p === '/api/queue/events') {
      events.push(req.postDataJSON())
      return reply({ ok: true })
    }
    if (req.method() === 'POST' && /^\/api\/songs\/s\d+\/played$/.test(p))
      return reply({ ok: true })
    if (req.method() === 'GET') {
      if (p === '/' || p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
        return r.fulfill({ path: path.join(root, p === '/' ? 'index.html' : p.slice(1)) })
      if (p === '/api/health') return reply({ offline: true })
      if (p === '/api/songs') return reply(songs)
      if (p === '/api/repairs' || p === '/api/search') return reply([])
      if (p === '/api/suggestions')
        return reply({ items: [], source: 'library', nextCursor: null, hasMore: false })
      const song = songs.find((s) => p === '/api/songs/' + s.id)
      if (song) return reply({ ...song, audio: { original: '/clip.wav' }, lyrics: [] })
      if (p === '/clip.wav') return r.fulfill({ contentType: 'audio/wav', body: clip })
    }
    errors.push(req.method() + ' ' + p)
    return r.abort()
  })
  const button = (name) => page.getByRole('button', { name, exact: true }).first()
  const send = (data) => page.evaluate((data) => window.transport(data), data)
  const key = (key, repeat = false) => send({ key, repeat })
  const action = (action, seekTime) => send({ action, seekTime })
  const seek = page.locator('.cp-seek')
  const clock = async () => Number(await seek.inputValue())
  const queue = () => page.evaluate(() => JSON.parse(localStorage.getItem('pjevo.queue')))
  const state = () => page.evaluate(() => navigator.mediaSession?.playbackState)
  const track = async (i, playing = true) => {
    await page.waitForFunction(
      ([i, playing]) =>
        JSON.parse(localStorage.getItem('pjevo.current')) === 's' + i &&
        (!playing || JSON.parse(localStorage.getItem('pjevo.started')) === 's' + i),
      [i, playing],
    )
    await page
      .locator(playing ? '.cp-play[aria-label="Pause"]' : '.cp-play[aria-label="Play"]')
      .waitFor()
    if (session) {
      await page.waitForFunction(
        ([i, playing]) =>
          navigator.mediaSession.metadata?.title === 'Fixture ' + i &&
          navigator.mediaSession.playbackState === (playing ? 'playing' : 'paused'),
        [i, playing],
      )
      assert.equal(
        await page.evaluate(() => navigator.mediaSession.metadata.artist),
        'Sample Artist',
      )
    }
  }
  const rewind = async () => {
    await page.waitForFunction(
      () =>
        document.querySelector('.cp-play')?.getAttribute('aria-label') === 'Play' &&
        Number(document.querySelector('.cp-seek').value) === 0,
    )
    if (session)
      await page.waitForFunction(
        () =>
          navigator.mediaSession.playbackState === 'paused' &&
          navigator.mediaSession.position?.position === 0,
      )
  }
  const jump = async (t) => {
    await seek.evaluate((el, t) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, t)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }, t)
    await page.waitForFunction((t) => Number(document.querySelector('.cp-seek').value) >= t, t)
  }
  const wait = (ms) => page.waitForTimeout(ms)
  let phase = 'first load'
  try {
    await page.goto(origin)
    await button('Play').waitFor()
    // The clip loads with the song, so the first play never waits for it.
    await page.waitForFunction((made) => window.clips.made === made, session ? 1 : 0)
    assert.equal(await page.evaluate(() => window.clips.played), 0)
    phase = 'search'
    const search = page.locator('.search input')
    await search.click()
    await page.keyboard.type('mix play pause')
    await page.keyboard.press('ArrowLeft')
    assert.equal(await search.inputValue(), 'mix play pause')
    assert.equal(await clock(), 0)
    phase = 'mini play/pause'
    await key('MediaPlay')
    await track(0)
    await page.waitForFunction(() => Number(document.querySelector('.cp-seek').value) > 0.4)
    await key('MediaPause')
    await track(0, false)
    if (!mobile) {
      const play = page.locator('.cp-mini .cp-play[aria-label="Play"]')
      const icon = play.locator('svg')
      const box = await play.boundingBox()
      const before = await icon.boundingBox()
      assert.ok(Math.abs(before.x + before.width / 2 - (box.x + box.width / 2)) < 0.1)
      await play.hover()
      await play.evaluate((el) =>
        Promise.allSettled(el.getAnimations({ subtree: true }).map((a) => a.finished)),
      )
      assert.deepEqual(await icon.boundingBox(), before, 'Play icon moved on hover')
    }
    const t = await clock()
    await wait(460)
    assert.equal(await clock(), t)
    await key('MediaPlayPause')
    await track(0)
    await wait(460)
    await key('MediaPlayPause', true)
    await wait(150)
    assert.equal(await page.locator('.cp-play').getAttribute('aria-label'), 'Pause')
    assert.equal(await search.inputValue(), 'mix play pause')
    assert.ok(await search.evaluate((el) => document.activeElement === el))
    phase = 'mini stop'
    await key('MediaStop')
    await rewind()
    assert.deepEqual(await queue(), seed)
    await wait(460)
    if (session) {
      phase = 'system position'
      await action('play')
      await track(0)
      await action('seekto', 13.5)
      await page.waitForFunction(() => Number(document.querySelector('.cp-seek').value) >= 13.5)
      await action('pause')
      await track(0, false)
      await page.waitForFunction(() => navigator.mediaSession.position?.position >= 13.5)
      const position = await page.evaluate(() => navigator.mediaSession.position)
      assert.equal(position.duration, 60)
      assert.ok(Math.abs(position.position - (await clock())) < 0.5)
      await send({ action: 'seekforward', seekOffset: 7 })
      await page.waitForFunction(
        (t) => Math.abs(navigator.mediaSession.position.position - t) < 0.05,
        position.position + 7,
      )
      await send({ action: 'seekbackward', seekOffset: 3 })
      await page.waitForFunction(
        (t) => Math.abs(navigator.mediaSession.position.position - t) < 0.05,
        position.position + 4,
      )
      await wait(460)
      await action('play')
      await track(0)
      await wait(460)
      await action('stop')
      await rewind()
      await wait(460)
      phase = 'paired play and toggle'
      await action('play')
      await wait(25)
      await key('MediaPlayPause')
      await wait(120)
      await track(0)
      await wait(460)
      await key('MediaPlayPause')
      await wait(25)
      await action('pause')
      await track(0, false)
      await wait(460)
    }
    phase = 'mini next and duplicate suppression'
    await key('MediaTrackNext')
    if (session) {
      await wait(25)
      await action('nexttrack')
    }
    await track(2)
    await wait(470)
    assert.deepEqual(await queue(), ['s1', 's3'])
    assert.equal(events.filter((e) => e.action === 'play').length, 1)
    phase = 'previous restarts after three seconds'
    await jump(10)
    await key('MediaTrackPrevious')
    await wait(480)
    await track(2)
    assert.ok((await clock()) < 2)
    assert.deepEqual(await queue(), ['s1', 's3'])
    phase = 'previous returns early'
    await key('MediaTrackPrevious')
    await track(0)
    assert.deepEqual(await queue(), seed)
    await wait(470)
    phase = 'idle transport and queue during playback'
    await button('Open karaoke player').click()
    const transport = page.locator('.cp-stage .cp-bottom')
    await page.locator('.cp-stage .cp-queue').click()
    const tray = page.locator('.cp-queue-tray')
    const header = tray.locator('header')
    await header.waitFor()
    await page.mouse.move(8, 8)
    await page.locator('.cp-stage').evaluate((el) =>
      Promise.all(el.getAnimations().map((animation) => animation.finished)),
    )
    const beforeHide = await transport.boundingBox()
    const opacity = (value) =>
      page.waitForFunction(
        (v) => getComputedStyle(document.querySelector('.cp-bottom')).opacity === v,
        value,
      )
    await opacity('0')
    const faded = await tray.evaluate((el) => Number(getComputedStyle(el).opacity))
    assert.ok(faded > 0 && faded < 1)
    assert.equal(await header.evaluate((el) => getComputedStyle(el).opacity), '0')
    assert.deepEqual(await transport.boundingBox(), beforeHide)
    const play = transport.locator('.cp-play')
    const box = await play.boundingBox()
    const tapPlay = () => page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2)
    if (mobile) await tapPlay()
    else await page.mouse.move(12, 12)
    await opacity('1')
    assert.equal(await tray.evaluate((el) => getComputedStyle(el).opacity), '1')
    assert.equal(await header.evaluate((el) => getComputedStyle(el).opacity), '1')
    if (mobile) {
      assert.equal(await play.getAttribute('aria-label'), 'Pause', 'waking the transport must not pause')
      await tapPlay()
      await track(0, false)
      await tapPlay()
      await track(0)
    }
    phase = 'expanded queue and typing'
    await page.locator('.sq-tabs button').nth(2).click()
    const field = page.getByLabel('Search songs for queue')
    await field.click()
    await page.keyboard.type('Fixture 4')
    assert.equal(await field.inputValue(), 'Fixture 4')
    await track(0)
    await button('Add to queue Fixture 4').click()
    assert.deepEqual(await queue(), [...seed, 's4'])
    await field.focus()
    phase = 'expanded toggle'
    await key('MediaPlayPause')
    await track(0, false)
    await wait(460)
    await key('MediaPlayPause')
    await track(0)
    assert.equal(await field.inputValue(), 'Fixture 4')
    phase = 'expanded next'
    if (session) await action('nexttrack')
    else await key('MediaTrackNext')
    await track(2)
    assert.deepEqual(await queue(), ['s1', 's3', 's4'])
    await field.fill('Fixture 5')
    await button('Add to queue Fixture 5').click()
    await wait(460)
    phase = 'expanded previous preserves queue'
    if (session) {
      await action('previoustrack')
      await wait(25)
    }
    await key('MediaTrackPrevious')
    await track(0)
    await wait(300)
    assert.deepEqual(await queue(), [...seed, 's4', 's5'])
    assert.deepEqual(
      events.filter((e) => e.action === 'play').map((e) => e.songId),
      ['s2', 's0', 's2', 's0'],
    )
    assert.equal(await field.inputValue(), 'Fixture 5')
    await key('MediaStop')
    await rewind()
    if (session)
      assert.equal(await page.evaluate(() => navigator.mediaSession.invalidPositions), 0)
    const clips = await page.evaluate(() => window.clips)
    assert.equal(clips.made, session ? 1 : 0, 'one clip serves every song')
    assert.equal(clips.played > 0, session)
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ engine, session, pass: true, queueEvents: events.length }))
  } catch (e) {
    process.exitCode = 1
    console.error(
      JSON.stringify({
        engine,
        session,
        phase,
        error: e.message.slice(0, 250),
        queue: await queue().catch(() => null),
        state: await state().catch(() => null),
        errors,
      }),
    )
  } finally {
    await page.close()
  }
}
for (const engine of [chromium, webkit]) {
  if (process.env.ENGINE && process.env.ENGINE !== engine.name()) continue
  const browser = await engine.launch({
    headless: true,
    args: engine === chromium ? ['--mute-audio'] : [],
  })
  try {
    await Promise.all([true, false].map((session) => run(browser, engine.name(), session)))
  } finally {
    await browser.close()
  }
}
