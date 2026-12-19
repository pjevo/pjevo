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
    `sine=frequency=${hz}:duration=${duration}`,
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
async function run(engine) {
  const browser = await engine.launch({ headless: true })
  try {
    const page = await browser.newPage({ serviceWorkers: 'block', reducedMotion: 'reduce' })
    page.setDefaultTimeout(8000)
    const errors = []
    const requests = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'mediaSession', { value: undefined })
      window.starts = []
      const start = AudioBufferSourceNode.prototype.start
      AudioBufferSourceNode.prototype.start = function (when, offset, duration) {
        window.starts.push({ when, offset, duration, length: this.buffer.duration })
        return start.call(this, when, offset, duration)
      }
      window.held = 0
      window.cancelled = 0
      const request = window.fetch
      window.fetch = async (input, init) => {
        if (window.fail && String(input).endsWith('lead.flac')) {
          window.fail = false
          return new Response(null, { status: 503 })
        }
        if (
          window.hold &&
          String(input).endsWith('.flac') &&
          !String(input).endsWith('second.flac')
        ) {
          window.held++
          const signal = init.signal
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
        return request(input, init)
      }
    })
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
      const file = files[p]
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
    const hold = () =>
      page.evaluate(() => {
        window.hold = true
        window.release = []
        window.held = 0
      })
    await page.goto(origin + '/sing/first')
    await button('Play').waitFor()
    const initial = requests.reduce((n, r) => n + r.end - r.start, 0)
    const full = Object.entries(files).reduce(
      (n, [p, f]) => n + (p === '/second.flac' ? 0 : f.length),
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
    await seek.fill('36')
    await button('Play').click()
    await button('Pause').waitFor()
    assert.ok((await clock()) >= 36)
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
    await button('Next song').click()
    await page.waitForURL('**/sing/second*')
    await button('Pause').waitFor()
    assert.ok(await page.evaluate(() => window.cancelled >= window.held))
    await seek.fill('44.5')
    await page.waitForFunction(() => Number(document.querySelector('.cp-seek').value) < 0.25)
    assert.deepEqual(errors, [])
    console.log({ browser: engine.name(), initial, buffered, full, stalled })
  } finally {
    await browser.close()
  }
}
for (const engine of [chromium, webkit]) await run(engine)
