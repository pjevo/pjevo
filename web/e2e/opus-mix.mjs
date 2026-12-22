// Run from the repository root in the processor environment, after building web.
// Capture synthetic tones at the actual Web Audio output in all three browser engines.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { chromium, firefox, webkit } from 'playwright'
import { checkDecoder, pageCSP } from './opusDecoder.mjs'

const origin = 'http://127.0.0.1:53277'
const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const work = mkdtempSync(path.join(tmpdir(), 'pjevo-mix-'))
const files = {}
let opus
try {
  opus = JSON.parse(
    execFileSync('python', [
      '-B',
      '-c',
      `
import asyncio,json,sys
from pathlib import Path
from mutagen.ogg import OggPage
import numpy as np
import soundfile as sf
from workers import opus,native
root = Path(sys.argv[1])
t = np.arange(30 * 44100) * (2 * np.pi / 44100)
def tone(hz):
    return .08 * np.column_stack((np.sin(t * hz), np.cos(t * hz)))
parts = dict(lead=tone(900), instrumental=tone(300), harmony=tone(500), doubles=tone(700))
parts['backing'] = parts['harmony'] + parts['doubles']
for name, data in parts.items():
    sf.write(root / (name + '.flac'), data, 44100, subtype='PCM_24')
manifest = asyncio.run(opus.encode(root, parts, native.codec))
# Preserve an old pack's single audio page at the end of one stream. New
# encodes may separate pre-skip and the end granule onto two audio pages.
for tier in ('low', 'high'):
    slot = manifest[tier]['doubles']
    start = slot['offset'] + sum(slot['sizes'][:-1])
    with (root/tier).open('r+b') as stream:
        stream.seek(start)
        head, tags = OggPage(stream), OggPage(stream)
        pages = [OggPage(stream)]
        while not pages[-1].last:
            pages.append(OggPage(stream))
        assert not stream.read(1)
        page = pages[-1]
        page.packets = OggPage.to_packets(pages, strict=True)
        page.sequence = 2
        stream.seek(start)
        slot['sizes'][-1] = stream.write(head.write() + tags.write() + page.write())
        stream.truncate()
print(json.dumps(manifest))
`,
      work,
    ]),
  )
  for (const tier of ['low', 'high'])
    files['/' + tier + '.opus'] = readFileSync(path.join(work, tier))
  for (const name of ['lead', 'instrumental', 'harmony', 'doubles', 'backing'])
    files['/' + name + '.flac'] = readFileSync(path.join(work, name + '.flac'))
} finally {
  rmSync(work, { recursive: true, force: true })
}
opus.urls = { low: '/low.opus', high: '/high.opus' }
const song = {
  id: 'first',
  title: 'Fixture',
  artist: 'Fixture',
  status: 'ready',
  stage: 'Ready',
  duration: 30,
  hasStems: true,
  hasLyrics: false,
  cover: null,
}
const details = {
  ...song,
  opus,
  lyrics: [],
  audio: {
    original: '/original.flac',
    lead: '/lead.flac',
    instrumental: '/instrumental.flac',
    backing: '/backing.flac',
  },
  vocalSplit: { backing: '/harmony.flac', doubles: '/doubles.flac' },
}

async function run(engine, force, { legacy = false, touch = false } = {}) {
  const browser = await engine.launch({ headless: true })
  try {
    const page = await browser.newPage({
      serviceWorkers: 'block',
      reducedMotion: 'reduce',
      ...(touch && { isMobile: true, hasTouch: true, viewport: { width: 390, height: 820 } }),
    })
    page.setDefaultTimeout(7500)
    const errors = []
    const requests = []
    let broken = false
    let releaseNext
    const nextSection = new Promise((resolve) => (releaseNext = resolve))
    if (touch) await page.addInitScript(() => localStorage.setItem('pjevo.level.0', '55'))
    page.on('pageerror', (e) => errors.push(e.message))
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'mediaSession', { value: undefined })
      window.samples = []
      window.held = 0
      window.cancelled = 0
      const fetch = window.fetch
      window.fetch = async (input, init) => {
        if (window.hold && String(input).endsWith('.opus')) {
          window.held++
          await new Promise((resolve, reject) => {
            init.signal.addEventListener(
              'abort',
              () => {
                window.cancelled++
                reject(init.signal.reason)
              },
              { once: true },
            )
          })
        }
        return fetch(input, init)
      }
      const connect = GainNode.prototype.connect
      GainNode.prototype.connect = function (target, ...args) {
        if (target !== this.context.destination) return connect.call(this, target, ...args)
        const probe = this.context.createScriptProcessor(1024, 2, 2)
        probe.onaudioprocess = ({ inputBuffer }) => {
          const y = inputBuffer.getChannelData(0)
          const strength = (hz) => {
            let x = 0,
              z = 0
            for (let i = 0; i < y.length; i++) {
              const t = (2 * Math.PI * hz * i) / inputBuffer.sampleRate
              x += y[i] * Math.cos(t)
              z += y[i] * Math.sin(t)
            }
            return (2 * Math.hypot(x, z)) / y.length
          }
          window.samples.push([300, 500, 700, 900].map(strength))
        }
        probe.connect(target)
        return connect.call(this, probe)
      }
    })
    await page.route('**/*', async (route) => {
      const req = route.request()
      const url = new URL(req.url())
      const p = url.pathname
      if (url.origin !== origin) return route.abort()
      const reply = (json) => route.fulfill({ json })
      if (req.isNavigationRequest())
        return route.fulfill({ path: path.join(root, 'index.html'), headers: pageCSP })
      if (p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
        return route.fulfill({ path: path.join(root, p.slice(1)) })
      if (p === '/api/health') return reply({ offline: true })
      if (p === '/api/songs') return reply([song])
      if (p === '/api/songs/first')
        return reply(legacy ? details : { ...song, opus, audio: {}, lyrics: [] })
      if (['/favicon.ico', '/apple-touch-icon.png', '/favicon.svg'].includes(p))
        return route.abort()
      if (p === '/api/repairs') return reply([])
      if (p === '/api/queue/events' || p.endsWith('/played')) return reply({ ok: true })
      const file = files[p]
      if (!file) {
        errors.push(p)
        return route.abort()
      }
      const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(req.headers().range)
      const start = +from,
        end = Math.min(file.length, +to + 1)
      const tier = p.slice(1).split('.')[0]
      if (p.endsWith('.opus')) {
        const [slot, part] = Object.entries(opus[tier]).find(
          ([, part]) =>
            start >= part.offset && end <= part.offset + part.sizes.reduce((a, b) => a + b),
        )
        let offset = part.offset,
          section = 0
        while (offset < start) offset += part.sizes[section++]
        assert.equal(start, offset)
        assert.equal(end - start, part.sizes[section])
        requests.push({ tier, slot, section, size: end - start })
        if (touch && section === 1 && slot === 'instrumental') await nextSection
        if (broken && (legacy || tier === 'high')) return route.fulfill({ status: 503 })
      } else requests.push({ slot: p, size: end - start })
      return route.fulfill({
        status: 206,
        contentType: p.endsWith('.opus') ? 'audio/ogg' : 'audio/flac',
        headers: { 'Content-Range': `bytes ${start}-${end - 1}/${file.length}` },
        body: file.subarray(start, end),
      })
    })
    const button = (name) => page.getByRole('button', { name, exact: true }).first()
    const seek = page.locator('.cp-stage .cp-seek')
    const listen = async (levels) => {
      try {
        await page.waitForFunction(
          (levels) =>
            window.samples.length > 3 &&
            window.samples
              .slice(-3)
              .every((sample) =>
                levels.every((level, i) => Math.abs(sample[i] - 0.064 * level) < 0.012),
              ),
          levels,
        )
      } catch (e) {
        console.error(
          'expected',
          levels,
          'recent samples',
          await page.evaluate(() => window.samples.slice(-3)),
          errors,
          requests.slice(-4),
        )
        throw e
      }
    }
    const verify = await checkDecoder(page, root, force)
    await page.goto(origin + '/sing/first?panel=mixer')
    await button('Play').waitFor()
    if (touch) {
      await button('Play').tap()
      await listen([1, 1, 1, 0.55])
      assert.deepEqual(new Set(requests.map((r) => r.slot)), new Set(['karaoke', 'lead']))
      // No hover or keyboard focus. Hold back the following instrumental
      // section until the current audio has responded to a finger tap.
      try {
        await page.locator('#cp-fader-1').tap()
        await listen([1, 0.5, 1, 0.55])
        assert.ok(requests.some((r) => r.section === 1 && r.slot === 'instrumental'))
      } finally {
        releaseNext()
      }
      await page.waitForFunction(() => +document.querySelector('.cp-stage .cp-seek').value > 1.8)
      await listen([1, 0.5, 1, 0.55])
      const gain = await page.evaluate(() => window.samples.map((row) => row[0]))
      const playing = gain.slice(gain.findIndex((v) => v > 0.04) + 1)
      assert.ok(playing.length > 15 && playing.every((v) => v > 0.035 && v < 0.095))
      assert.ok(requests.every((r) => r.tier === 'high'))
      for (const section of [0, 1]) {
        const parts = requests.filter((r) => r.section === section).map((r) => r.slot).sort()
        assert.deepEqual(parts, ['doubles', 'harmony', 'instrumental', 'karaoke', 'lead'])
      }
      await verify()
      assert.deepEqual(errors, [])
      console.log(engine.name(), 'passed cold touch change and uninterrupted refill')
      return
    }
    assert.equal(requests.length, 1)
    assert.equal(requests[0].slot, 'karaoke')
    assert.ok(requests[0].size < 30000)
    await button('Play').click()
    await listen([1, 1, 1, 0])
    assert.ok(requests.every((x) => x.slot === 'karaoke'))
    assert.ok(requests.length <= 3)
    await page.waitForFunction(() =>
      document
        .querySelector('.cp-stage .cp-seek')
        .style.getPropertyValue('--buffered')
        .includes('--loaded'),
    )
    await page.evaluate(() => {
      window.hold = true
      window.samples = []
    })
    await button('Guide').click()
    await page.waitForFunction(() => window.held > 0)
    await page.waitForTimeout(300)
    await listen([1, 1, 1, 0])
    await page.evaluate(() => (window.hold = false))
    await button('Original').click()
    await page.waitForFunction(() => window.cancelled > 0)
    await listen([1, 1, 1, 1])
    const slots = (from = 0) => new Set(requests.slice(from).map((r) => r.slot))
    assert.deepEqual(slots(), new Set(['karaoke', 'original']))
    await button('Guide').click()
    await listen([1, 1, 1, 0.25])
    assert.deepEqual(slots(), new Set(['karaoke', 'original', 'guide']))
    const set = (i, value) => page.locator('#cp-fader-' + i).fill(String(value))

    // Karaoke already contains both backing tones. Lead changes should only
    // adjust its isolated fader, even when playback refills across a boundary.
    const start = await page.evaluate(() => window.samples.length)
    await set(0, 55)
    await listen([1, 1, 1, 0.55])
    assert.deepEqual(slots(), new Set(['karaoke', 'original', 'guide', 'lead']))
    const key = (r) => r.slot + ':' + r.section
    const seen = new Set(requests.map(key))
    const moving = requests.length
    await set(0, 90)
    await listen([1, 1, 1, 0.9])
    for (const r of requests.slice(moving)) {
      assert.ok(['karaoke', 'lead'].includes(r.slot))
      assert.ok(!seen.has(key(r)), 'refetched ' + key(r))
    }
    const individual = requests.length
    // Cover both an immediate change and a keyboard user focusing the
    // fader first. Focus may prime adjacent sections but can't change gains.
    const split = ['harmony', 'doubles', 'instrumental']
    if (!force) {
      await page.locator('#cp-fader-1').focus()
      await page.waitForTimeout(140)
      await listen([1, 1, 1, 0.9])
      for (const slot of split) {
        const prepared = requests.slice(individual).filter((r) => r.slot === slot)
        assert.ok(prepared.length > 0 && prepared.length <= 2)
      }
    }
    await set(1, 50)
    await listen([1, 0.5, 1, 0.9])
    for (const slot of split) {
      const read = requests.slice(individual).filter((r) => r.slot === slot).map(key)
      assert.ok(read.length > 0)
      assert.equal(read.length, new Set(read).size, 'duplicate ' + slot + ' request')
    }
    await set(1, 100)
    await listen([1, 1, 1, 0.9])
    const doubles = await page.evaluate(
      (n) => window.samples.slice(n).map((row) => row[2]),
      start,
    )
    assert.ok(
      doubles.length > 3 && Math.min(...doubles) > 0.035 && Math.max(...doubles) < 0.095,
      'continuity of doubled vocals ' +
        JSON.stringify([Math.min(...doubles), Math.max(...doubles)]),
    )

    await button('Instrumental').click()
    await listen([1, 0, 0, 0])
    const muted = requests.length
    await set(0, 45)
    await listen([1, 0, 0, 0.45])
    assert.ok(
      !requests.slice(muted).some((x) => ['harmony', 'backing', 'doubles'].includes(x.slot)),
    )
    await set(1, 70)
    await listen([1, 0.7, 0, 0.45])
    await set(3, 30)
    await listen([1, 0.7, 0.3, 0.45])
    await set(3, 70)
    await listen([1, 0.7, 0.7, 0.45])
    await button('Karaoke').click()
    await listen([1, 1, 1, 0])
    const gain = await page.evaluate(() => window.samples.map((row) => row[0]))
    assert.ok(
      gain.length > 15 && Math.min(...gain) > 0.035 && Math.max(...gain) < 0.095,
      'continuity of common instrument ' +
        JSON.stringify([gain.length, Math.min(...gain), Math.max(...gain)]),
    )
    assert.ok(requests.every((x) => x.tier))
    await button('Pause').click()
    // Seek outside the opening buffer to prove a cold custom mix actually
    // reads just two streams, including one complete Karaoke render.
    await set(0, 55)
    const cold = requests.length
    await seek.fill('13.5')
    await button('Play').click()
    await listen([1, 1, 1, 0.55])
    assert.deepEqual(
      requests
        .slice(cold)
        .filter((r) => r.section === 4)
        .map((r) => r.slot)
        .sort(),
      ['karaoke', 'lead'],
    )
    await button('Pause').click()
    await button('Original').click()
    await seek.fill('20')
    await button('Play').click()
    await listen([1, 1, 1, 1])
    assert.ok(+(await seek.inputValue()) >= 20)
    broken = true
    await button('Instrumental').click()
    await listen([1, 0, 0, 0])
    if (legacy) assert.ok(requests.some((r) => r.slot === '/instrumental.flac'))
    else {
      assert.ok(requests.every((r) => r.tier))
      assert.ok(requests.some((r) => r.slot === 'instrumental' && r.tier === 'low'))
      await button('Pause').click()
      broken = false
      await button('Solo doubled vocals').click()
      await seek.fill('29.5')
      const before = requests.length
      await page.evaluate(() => {
        const start = AudioBufferSourceNode.prototype.start
        AudioBufferSourceNode.prototype.start = function (...args) {
          const b = this.buffer
          if (b?.numberOfChannels === 2 && b.length > 100) {
            const left = b.getChannelData(0)
            let error = 0
            // The final half second starts at a whole cycle of the 700 Hz tone.
            for (let i = 100; i < left.length - 100; i++)
              error += (left[i] - 0.08 * Math.sin((2 * Math.PI * 700 * i) / 48000)) ** 2
            window.tail = { frames: left.length, error: Math.sqrt(error / left.length) }
          }
          return start.apply(this, args)
        }
      })
      await button('Play').click()
      const tail = await (await page.waitForFunction(() => window.tail)).jsonValue()
      assert.equal(tail.frames, 24000)
      assert.ok(tail.error < 0.01, 'single-page tail alignment ' + tail.error)
      assert.deepEqual(
        requests.slice(before).map((r) => r.slot),
        ['doubles'],
      )
    }
    await verify()
    assert.deepEqual(errors, [])
    console.log(
      engine.name(),
      'passed, instrument amplitude range',
      Math.min(...gain),
      Math.max(...gain),
    )
  } finally {
    await browser.close()
  }
}
for (const engine of [chromium, webkit, firefox]) {
  for (const force of [false, true]) await run(engine, force)
}
await run(chromium, 'first')
await run(chromium, 'tv')
await run(chromium, false, { legacy: true })
await run(chromium, false, { touch: true })
await run(webkit, true, { touch: true })
