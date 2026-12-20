// Run with Playwright installed: [BUNDLE=/path/to/build] node e2e/players.mjs
// Synthetic stems only. No microphone, external requests or library access.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53292'
const song = {
  id: 'group',
  title: 'Group',
  artist: 'Fixture',
  status: 'ready',
  stage: 'Ready',
  hasLyrics: true,
  hasStems: true,
  duration: 36,
  cover: null,
}
// With two players, consecutive parts 1/3 and 2/4 each belong to one person.
const segments = [1, 3, 2, 4, 1].map((singer, i) => ({
  singer,
  start: [8, 13, 15, 21, 27][i],
  end: [12.75, 14.75, 20.75, 26.75, 32.75][i],
}))
const details = {
  ...song,
  audio: {
    original: '/clip.wav',
    lead: '/clip.wav',
    backing: '/clip.wav',
    instrumental: '/clip.wav',
  },
  singers: { count: 4, segments },
  lyrics: segments.map(({ start, end }, i) => ({ start, end, text: 'Line ' + i })),
}
const duet = { ...song, id: 'duet', title: 'High then low' }
const sections = [
  { start: 8, end: 16, singer: 1 },
  { start: 16, end: 26, singer: 2 },
]
const duetDetails = {
  ...duet,
  audio: { ...details.audio, lead: '/tones.wav' },
  singers: { count: 2, segments: sections },
  lyrics: sections.map(({ start, end }, i) => ({ start, end, text: 'Verse ' + i })),
}
const sampleRate = 8000
const clip = Buffer.alloc(44 + song.duration * sampleRate, 128)
clip.write('RIFF', 0)
clip.writeUInt32LE(clip.length - 8, 4)
clip.write('WAVEfmt ', 8)
clip.writeUInt32LE(16, 16)
clip.writeUInt16LE(1, 20)
clip.writeUInt16LE(1, 22)
clip.writeUInt32LE(sampleRate, 24)
clip.writeUInt32LE(sampleRate, 28)
clip.writeUInt16LE(1, 32)
clip.writeUInt16LE(8, 34)
clip.write('data', 36)
clip.writeUInt32LE(clip.length - 44, 40)
// Match the silent WAVs exactly except for a high then low tone in the lead.
const tones = Buffer.from(clip)
for (const { start, end, singer } of sections) {
  const frequency = singer === 1 ? 280 : 125
  for (let i = start * sampleRate; i < end * sampleRate; i++)
    tones[44 + i] = 128 + Math.round(80 * Math.sin((2 * Math.PI * frequency * i) / sampleRate))
}

async function run(engine) {
  const browser = await engine.launch({ headless: true })
  try {
    const page = await browser.newPage({
      viewport: engine === webkit ? { width: 390, height: 820 } : { width: 1280, height: 840 },
      serviceWorkers: 'block',
      reducedMotion: 'reduce',
    })
    page.setDefaultTimeout(5000)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.route('**/*', (route) => {
      const req = route.request()
      const url = new URL(req.url())
      const p = url.pathname
      if (url.origin !== origin) return route.abort()
      // WebKit exposes the local Media Session audio blob to request routing.
      if (url.protocol === 'blob:') return route.continue()
      if (req.method() === 'GET') {
        if (req.isNavigationRequest()) return route.fulfill({ path: path.join(root, 'index.html') })
        if (p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
          return route.fulfill({ path: path.join(root, p.slice(1)) })
        if (p === '/api/songs') return route.fulfill({ json: [song, duet] })
        if (p === '/api/songs/group') return route.fulfill({ json: details })
        if (p === '/api/songs/duet') return route.fulfill({ json: duetDetails })
        if (p === '/api/health') return route.fulfill({ json: { offline: true } })
        if (p === '/api/repairs') return route.fulfill({ json: [] })
        if (p === '/clip.wav') return route.fulfill({ contentType: 'audio/wav', body: clip })
        if (p === '/tones.wav') return route.fulfill({ contentType: 'audio/wav', body: tones })
      }
      errors.push(req.method() + ' ' + p)
      return route.abort()
    })
    const pausedAt = async (id, seconds) => {
      await page.locator('.cp-stage .cp-play[aria-label="Play"]:enabled').waitFor()
      assert.equal(new URL(page.url()).pathname, '/sing/' + id)
      assert.equal(Number(await page.locator('.cp-stage .cp-seek').inputValue()), seconds)
      assert.equal(
        await page.locator('.cp-stage .cp-meta strong').textContent(),
        id === song.id ? song.title : duet.title,
      )
    }
    const open = async (id) => {
      await page.goto(id ? origin + '/sing/' + id : origin)
      if (!id) await page.locator('.cp-mini .cp-pop').click()
      await pausedAt(id ?? song.id, 0)
    }
    const seek = (t) => page.locator('.cp-stage .cp-seek').fill(String(t))
    const row = page.locator('.cp-current')
    const background = (selector) =>
      row.locator(selector).evaluate((el) => getComputedStyle(el).backgroundColor)
    const line = async (time, who, next) => {
      await seek(time)
      assert.equal((await row.locator('.cp-turn-label').textContent()).trim(), who)
      assert.equal((await page.locator('.cp-meta .cp-part-label').textContent()).trim(), who)
      const cue = row.locator('.cp-turn-next')
      if (next) assert.equal((await cue.textContent()).trim(), next)
      else assert.equal(await cue.count(), 0, 'unexpected handoff at ' + time)
      const color = await row.evaluate((el) => getComputedStyle(el).color)
      assert.equal(await background('.cp-turn-label'), color)
      return color
    }
    const mixer = page.getByRole('button', { name: 'Vocal mixer', exact: true })
    const parts = async () => {
      if ((await mixer.getAttribute('aria-pressed')) !== 'true') await mixer.click()
      if (!(await page.locator('.cp-parts[open]').count()))
        await page.locator('.cp-parts summary').click()
    }
    const button = (name) => page.getByRole('button', { name, exact: true })
    const assign = (n) => page.getByLabel('Assign part ' + n, { exact: true })
    const split = (count = 4) =>
      Promise.all(Array.from({ length: count }, (_, i) => assign(i + 1).inputValue()))
    const name = (n) => page.getByLabel('Player ' + n + ' name', { exact: true })
    const voice = (n) => page.getByLabel('Player ' + n + ' voice', { exact: true })
    const color = (n) => page.getByLabel('Player ' + n + ' color', { exact: true })
    const roster = async (firstVoice = 'any', secondVoice = 'any') => {
      assert.equal(await button('By player').getAttribute('aria-pressed'), 'true')
      assert.equal(await name(1).inputValue(), 'Ana')
      assert.equal(await name(2).inputValue(), 'Leo')
      assert.equal(await color(1).inputValue(), '1')
      assert.equal(await color(2).inputValue(), '0')
      assert.equal(await voice(1).inputValue(), firstVoice)
      assert.equal(await voice(2).inputValue(), secondVoice)
    }
    const pitchReady = async () => {
      const pitch = page.locator('.cp-part-jump small')
      await pitch.filter({ hasText: '280 Hz' }).waitFor()
      assert.deepEqual(await pitch.allTextContents(), ['280 Hz', '125 Hz'])
    }
    const swap = page.locator('.cp-stage .cp-swap-parts')

    await open()
    await parts()
    await button('By player').click()
    assert.deepEqual(await split(), ['1', '2', '1', '2'])
    await name(1).fill('Ana')
    await name(2).fill('Leo')
    assert.equal(await color(1).inputValue(), '0')
    assert.equal(await color(2).inputValue(), '1')
    const lime = await color(1).evaluate((el) => getComputedStyle(el).color)
    const sky = await color(2).evaluate((el) => getComputedStyle(el).color)
    await color(1).selectOption('1') // Already in use, so the two colors trade places.
    await roster()
    await mixer.click()
    await seek(4)
    assert.equal((await row.locator('.cp-count').textContent()).trim(), 'Ana · Vocals in 4s')
    const ana = await background('.cp-count-fill')
    assert.equal(ana, sky)
    assert.equal(await line(9, 'Ana'), ana)
    // The part changes at 13s, but the next different player starts at 15s.
    assert.equal(await line(12, 'Ana', 'Leo in 3s'), ana)
    const leo = await background('.cp-turn-next .cp-count-fill')
    assert.equal(leo, lime)
    assert.notEqual(leo, ana)
    assert.equal(await line(14, 'Ana', 'Leo in 1s'), ana)
    assert.equal(await line(18, 'Leo'), leo)
    assert.equal(await line(24, 'Leo', 'Ana in 3s'), leo)

    await parts()
    await assign(2).selectOption('1')
    await mixer.click()
    assert.equal(await line(12, 'Ana'), ana)
    assert.equal(await line(14, 'Ana'), ana)
    assert.equal(await line(18, 'Ana', 'Leo in 3s'), ana)

    const saved = page.url()
    await page.reload()
    await pausedAt(song.id, 18)
    assert.equal(page.url(), saved)
    assert.equal(await mixer.getAttribute('aria-pressed'), 'false')
    assert.equal(await line(18, 'Ana', 'Leo in 3s'), ana)
    await parts()
    assert.deepEqual(await split(), ['1', '1', '1', '2'])
    await roster()

    // A new song inherits the roster and display mode, never the first song's split.
    await open(duet.id)
    await parts()
    await roster()
    assert.deepEqual(await split(2), ['1', '2'])
    await voice(1).selectOption('low')
    await voice(2).selectOption('high')
    // The muted lead has not been downloaded yet. Unmute it while paused.
    assert.equal(
      await page.locator('.cp-part-jump small').filter({ hasText: '280 Hz' }).count(),
      0,
    )
    await button('Guide').click()
    await pitchReady()
    assert.deepEqual(await split(2), ['2', '1'])
    await roster('low', 'high')
    assert.ok(await swap.isVisible(), 'swap is visible with the mixer open')
    await mixer.click()
    assert.equal(await line(13, 'Leo', 'Ana in 3s'), leo)
    assert.equal(await line(20, 'Ana'), ana)
    assert.ok(await swap.isVisible(), 'swap is visible with the mixer closed')
    await button('Swap parts').click()
    assert.equal(await line(13, 'Ana', 'Leo in 3s'), ana)
    assert.equal(await line(20, 'Leo'), leo)
    await parts()
    await roster('low', 'high')
    assert.deepEqual(await split(2), ['1', '2'])

    await open(song.id)
    await parts()
    await roster('low', 'high')
    assert.deepEqual(await split(), ['1', '1', '1', '2'])
    await mixer.click()
    assert.equal(await line(18, 'Ana', 'Leo in 3s'), ana)

    await open(duet.id)
    await parts()
    // The swap happens to equal the fallback split. Wait for pitch analysis
    // again to prove it won't replace the saved choice on this song.
    await pitchReady()
    await roster('low', 'high')
    assert.deepEqual(await split(2), ['1', '2'])
    await mixer.click()
    assert.equal(await line(13, 'Ana', 'Leo in 3s'), ana)
    await parts()
    await button('Swap parts').click()
    assert.deepEqual(await split(2), ['2', '1'])
    await roster('low', 'high')

    await open(song.id)
    await parts()
    assert.deepEqual(await split(), ['1', '1', '1', '2'])
    // Route a generated note directly into the check without connecting to
    // the speakers or requesting a real input device.
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'mediaDevices', {
        value: {
          async getUserMedia() {
            const ctx = new AudioContext()
            const tone = ctx.createOscillator()
            tone.frequency.value = 196
            const dest = ctx.createMediaStreamDestination()
            tone.connect(dest)
            tone.start()
            await ctx.resume()
            window.testTone = ctx
            window.testTrack = dest.stream.getAudioTracks()[0]
            return dest.stream
          },
        },
      })
    })
    await page.getByLabel('Player for pitch check').selectOption('2')
    await button('Check pitch').click()
    await button('Check pitch').waitFor({ timeout: 8000 })
    assert.equal(await voice(2).inputValue(), '196')
    assert.equal(await page.evaluate(() => window.testTrack.readyState), 'ended')
    await page.evaluate(() => window.testTone.close())
    assert.deepEqual(await split(), ['1', '1', '1', '2'])
    await open(duet.id)
    await parts()
    await roster('low', '196')
    await open(song.id)
    await parts()
    await button('By part').click()
    await mixer.click()
    await line(14, 'Part 3', 'Part 2 in 1s')
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ engine: engine.name(), pass: true }))
  } finally {
    await browser.close()
  }
}

for (const engine of [chromium, webkit]) await run(engine)
