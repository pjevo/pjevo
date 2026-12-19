// Run with Playwright, ffmpeg on PATH, and a production web build.
// No library access. Exercise real FLAC decoding and Web Audio scheduling.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const origin = 'http://127.0.0.1:53277'
const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const work = mkdtempSync(path.join(tmpdir(), 'pjevo-stream-'))
const duration = 45
function tone(name, hz, block) {
  const file = path.join(work, name + '.flac')
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    name === 'dense'
      ? `anoisesrc=color=pink:duration=${duration}:sample_rate=44100:seed=${hz}`
      : `sine=frequency=${hz}:duration=${duration}`,
    '-ar',
    '44100',
    '-ac',
    '2',
    '-c:a',
    'flac',
    '-sample_fmt',
    's32',
    '-frame_size',
    String(block),
    file,
  ])
  return readFileSync(file)
}
const files = {}
try {
  files['/lead.flac'] = tone('lead', 311, 4608)
  files['/backing.flac'] = tone('backing', 369, 4096)
  files['/band.flac'] = tone('band', 440, 4608)
  files['/second.flac'] = files['/lead.flac']
  files['/dense.flac'] = tone('dense', 311, 4608)
} finally {
  rmSync(work, { recursive: true, force: true })
}
const songs = ['first', 'second'].map((id) => ({
  id,
  title: id,
  artist: 'Fixture',
  status: 'ready',
  stage: 'Ready',
  duration,
  hasStems: id === 'first',
  hasLyrics: false,
  cover: null,
}))
async function run(engine, muted = false) {
  const browser = await engine.launch({ headless: true })
  try {
    const page = await browser.newPage({ serviceWorkers: 'block', reducedMotion: 'reduce' })
    page.setDefaultTimeout(8000)
    const errors = []
    const requests = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.addInitScript((muted) => {
      Object.defineProperty(navigator, 'mediaSession', { value: undefined })
      if (!muted) localStorage.setItem('pjevo.level.0', '100')
      window.starts = []
      const start = AudioBufferSourceNode.prototype.start
      AudioBufferSourceNode.prototype.start = function (when, offset, duration) {
        const latency =
          performance.now() - window.changed + (when - this.context.currentTime) * 1000
        window.starts.push({ when, offset, duration, latency, length: this.buffer.duration })
        return start.call(this, when, offset, duration)
      }
      window.held = 0
      window.cancelled = 0
      const request = window.fetch
      window.fetch = async (input, init) => {
        if (String(input).endsWith('lead.flac') && muted)
          await new Promise((resolve) => setTimeout(resolve, 35))
        if (window.fail && String(input).endsWith('lead.flac')) {
          window.fail = false
          return new Response(null, { status: 503 })
        }
        if (
          window.hold &&
          String(input).endsWith(muted ? 'lead.flac' : '.flac') &&
          !String(input).endsWith('second.flac')
        ) {
          const signal = init.signal
          signal.throwIfAborted()
          window.held++
          await new Promise((resolve, reject) => {
            window.release.push(resolve)
            signal.addEventListener(
              'abort',
              () => {
                window.cancelled++
                reject(signal.reason)
              },
              { once: true },
            )
          })
        }
        const resp = await request(input, init)
        // Simulate 10 Mbps for the new channel, on top of the 35 ms per request.
        if (String(input).endsWith('lead.flac') && muted && resp.status === 206) {
          const n = Number(resp.headers.get('content-length'))
          if (!n) throw Error('missing length')
          await new Promise((resolve) => setTimeout(resolve, n / 1250))
        }
        return resp
      }
    }, muted)
    await page.route('**/*', (route) => {
      const req = route.request()
      const url = new URL(req.url())
      const p = url.pathname
      if (url.origin !== origin) return route.abort()
      const reply = (json) => route.fulfill({ json })
      if (req.isNavigationRequest())
        return route.fulfill({ path: path.join(root, 'index.html') })
      if (p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
        return route.fulfill({ path: path.join(root, p.slice(1)) })
      if (p === '/api/health') return reply({ offline: true })
      if (p === '/api/songs') return reply(songs)
      if (p === '/api/repairs') return reply([])
      if (p === '/api/queue/events' || p.endsWith('/played')) return reply({ ok: true })
      if (p === '/api/songs/first')
        return reply({
          ...songs[0],
          lyrics: [],
          audio: {
            lead: '/lead.flac',
            backing: '/backing.flac',
            instrumental: '/band.flac',
            original: '/original.flac',
          },
        })
      if (p === '/api/songs/second')
        return reply({ ...songs[1], lyrics: [], audio: { original: '/second.flac' } })
      const file = files[muted && p === '/lead.flac' ? '/dense.flac' : p]
      if (file) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers().range ?? '')
        assert.ok(match, 'must use a closed byte range')
        const start = +match[1]
        const end = Math.min(file.length, +match[2] + 1)
        assert.ok(start < end && end - start < file.length / 4)
        requests.push({ p, start, end })
        return route.fulfill({
          status: 206,
          contentType: 'audio/flac',
          headers: { 'Content-Range': `bytes ${start}-${end - 1}/${file.length}` },
          body: file.subarray(start, end),
        })
      }
      errors.push(p)
      return route.abort()
    })
    const button = (name) => page.getByRole('button', { name, exact: true }).first()
    const seek = page.locator('.cp-stage .cp-seek')
    const clock = async () => Number(await seek.inputValue())
    const bufferedTimes = async (slider = seek) => {
      const { stops, image } = await slider.evaluate((el) => ({
        stops: el.style.getPropertyValue('--buffered'),
        image: getComputedStyle(el).backgroundImage,
      }))
      assert.match(image, /linear-gradient.*linear-gradient/)
      return [...stops.matchAll(/var\(--loaded\) ([\d.]+)% ([\d.]+)%/g)].map(([, a, b]) =>
        [a, b].map((percent) => Number(((Number(percent) * duration) / 100).toFixed(2))),
      )
    }
    const hold = () =>
      page.evaluate(() => {
        window.hold = true
        window.release = []
        window.held = 0
      })
    await page.goto(origin + '/sing/first' + (muted ? '?panel=mixer' : ''))
    await button('Play').waitFor()
    assert.deepEqual(await bufferedTimes(), [[0, 1.5]])
    if (muted) {
      const paths = () => [...new Set(requests.map((r) => r.p))].sort()
      const change = (name) =>
        button(name).evaluate((el) => {
          window.changed = performance.now()
          el.click()
        })
      assert.deepEqual(paths(), ['/backing.flac', '/band.flac'])
      const initial = requests.reduce((n, r) => n + r.end - r.start, 0)
      await seek.fill('20')
      await button('Play').click()
      await page.waitForFunction(() => window.starts.length >= 6)
      assert.deepEqual(paths(), ['/backing.flac', '/band.flac'])
      await hold()
      await change('Guide')
      await page.waitForFunction(() => window.held > 0)
      assert.deepEqual(await bufferedTimes(), [])
      const before = await clock()
      await page.waitForFunction(
        (t) => Number(document.querySelector('.cp-seek').value) > t + 0.3,
        before,
      )
      await change('Karaoke')
      await page.waitForFunction(() => window.cancelled === 1)
      assert.deepEqual(await bufferedTimes(), [[20, 29.5]])
      await page.evaluate(() => {
        window.hold = false
      })
      await page.waitForFunction(() => Number(document.querySelector('.cp-seek').value) > 21.65)
      await change('Guide')
      await page.waitForFunction(() => window.starts.length >= 7)
      const starts = await page.evaluate(() => window.starts)
      const late = starts[6]
      assert.ok(late.latency > 90 && late.latency < 480, 'unmute delay ' + late.latency)
      assert.ok(late.duration < 1 && late.duration > 0.4)
      assert.ok(late.offset > 0.05, 'must skip the samples missed while fetching')
      await page.waitForFunction(() => window.starts.length >= 8)
      const tail = await page.evaluate(() => window.starts[7])
      assert.ok(Math.abs(late.when + late.duration - tail.when) < 0.0001)
      assert.ok(Math.abs(tail.when + tail.duration - starts[0].when - 5.5) < 0.0001)
      await change('Karaoke')
      await page.waitForTimeout(100)
      const leadCount = () => requests.filter((r) => r.p === '/lead.flac').length
      const count = leadCount()
      await page.waitForFunction(() => Number(document.querySelector('.cp-seek').value) > 24)
      assert.equal(leadCount(), count)
      await change('Instrumental')
      requests.length = 0
      await seek.fill('35')
      await page.waitForFunction(() => Number(document.querySelector('.cp-seek').value) > 35.4)
      assert.deepEqual(paths(), ['/band.flac'])
      // An unavailable new stem must not interrupt the instrumental.
      await page.evaluate(() => {
        window.fail = true
      })
      await change('Guide')
      await page
        .getByText(/Couldn’t load a part/)
        .first()
        .waitFor()
      assert.ok(await button('Pause').isVisible())
      await change('Instrumental')
      await page
        .getByText(/Couldn’t load a part/)
        .first()
        .waitFor({ state: 'hidden' })
      await change('Solo lead vocals')
      await page.waitForFunction(() => Number(document.querySelector('.cp-seek').value) > 36.3)
      assert.ok(leadCount() > 0)
      await change('Instrumental')
      await page.getByRole('slider', { name: 'Instruments', exact: true }).fill('0')
      await page.waitForTimeout(100)
      requests.length = 0
      await seek.fill('7')
      await page.waitForFunction(
        () =>
          Number(document.querySelector('.cp-seek').value) < 9 &&
          Number(document.querySelector('.cp-seek').value) > 7.3,
      )
      assert.deepEqual(paths(), [])
      assert.deepEqual(await bufferedTimes(), [])
      const silent = await page.evaluate(() => window.starts.length)
      await change('Instrumental')
      await page.waitForFunction((n) => window.starts.length > n, silent)
      assert.deepEqual(paths(), ['/band.flac'])
      assert.deepEqual(errors, [])
      console.log({ browser: engine.name(), initial, unmuteMs: Math.round(late.latency) })
      return
    }
    const initial = requests.reduce((n, r) => n + r.end - r.start, 0)
    const full = Object.entries(files).reduce(
      (n, [p, f]) => n + (p === '/second.flac' || p === '/dense.flac' ? 0 : f.length),
      0,
    )
    assert.ok(initial < full / 8, `startup used ${initial}/${full}`)
    await hold()
    await button('Play').click()
    await button('Pause').waitFor()
    await page.waitForFunction(() => window.held > 0)
    // Let the first section run out. The clock must freeze without auto-advancing.
    await button('Loading audio').waitFor()
    const stalled = await clock()
    assert.ok(stalled > 1 && stalled < 3)
    await page.waitForTimeout(300)
    assert.equal(await clock(), stalled)
    assert.deepEqual(await bufferedTimes(), [])
    await page.evaluate(() => {
      window.hold = false
      window.release.forEach((resolve) => resolve())
    })
    await button('Pause').waitFor()
    await page.waitForFunction(() => window.starts.length >= 9)
    const starts = await page.evaluate(() => window.starts)
    for (let i = 0; i < starts.length; i += 3) {
      assert.equal(starts[i].when, starts[i + 1].when)
      assert.equal(starts[i].when, starts[i + 2].when)
      assert.ok(starts[i].length <= 4.25)
      if (i >= 6)
        assert.ok(
          Math.abs(starts[i].when - starts[i - 3].when - starts[i - 3].duration) < 0.00001,
        )
    }
    const buffered = requests.reduce((n, r) => n + r.end - r.start, 0)
    assert.ok(buffered < (full * 11) / duration, `buffer used ${buffered}/${full}`)
    // The following refill waits for enough space in the moving window.
    await page.waitForFunction(() => window.starts.length >= 12)
    assert.ok((await clock()) > 3.2)
    await button('Pause').click()
    const paused = requests.length
    await page.waitForTimeout(500)
    assert.equal(requests.length, paused)
    const ready = await bufferedTimes()
    assert.deepEqual(ready, [[1.5, 13.5]])
    await button('Minimize player').click()
    assert.deepEqual(await bufferedTimes(page.locator('.cp-mini .cp-seek')), ready)
    await page.locator('.cp-mini .cp-info').click()
    await seek.fill('36')
    await button('Play').click()
    await button('Pause').waitFor()
    assert.ok((await clock()) >= 36)
    assert.equal((await bufferedTimes())[0][0], 36)
    assert.ok(requests.slice(paused).every((r) => r.start > files[r.p].length / 2))
    await page.evaluate(() => {
      window.fail = true
    })
    await seek.fill('24')
    await button('Retry').click()
    await button('Pause').waitFor()
    assert.ok((await clock()) >= 24 && (await clock()) < 26)
    await hold()
    await seek.fill('15')
    await page.waitForFunction(() => window.held > 0)
    assert.deepEqual(await bufferedTimes(), [])
    await button('Next song').click()
    await page.waitForURL('**/sing/second*')
    await button('Pause').waitFor()
    assert.ok(await page.evaluate(() => window.cancelled >= window.held))
    assert.equal((await bufferedTimes())[0][0], 0)
    await seek.fill('44.5')
    await page.waitForFunction(() => Number(document.querySelector('.cp-seek').value) < 0.25)
    assert.deepEqual(await bufferedTimes(), [])
    assert.deepEqual(errors, [])
    console.log({ browser: engine.name(), initial, buffered, full, stalled })
  } finally {
    await browser.close()
  }
}
for (const engine of [chromium, webkit]) {
  await run(engine, true)
  if (!process.env.MUTED_ONLY) await run(engine)
}
