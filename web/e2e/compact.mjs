// Run from the repository root in the processor environment, after building web.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { chromium, firefox, webkit } from 'playwright'
import { checkDecoder, pageCSP } from './opusDecoder.mjs'

const origin = 'http://localhost:53372'
const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const work = mkdtempSync(path.join(tmpdir(), 'pjevo-compact-'))
const files = {}
const audio = {}
let rendered
try {
  rendered = JSON.parse(
    execFileSync('python', [
      '-B',
      '-c',
      `
import asyncio,json,sys
from pathlib import Path
import numpy as np
import soundfile as sf
from workers import compact,native,opus
root=Path(sys.argv[1])
t=np.arange(round(24.32*44100))*(2*np.pi/44100)
def tone(hz):
    return .1*np.column_stack((np.sin(t*hz),np.cos(t*hz)))
for name,hz in dict(original=317,lead=863,backing=457,instrumental=233).items():
    sf.write(root/(name+'.flac'),tone(hz),44100,subtype='PCM_24')
async def run():
    frames=await compact.encode(root,compact.STEMS,native.codec)
    index=await opus.encode(root,opus.MIX,native.codec)
    assert frames==index['frames']
    count,recording=await opus.recording(root,native.codec)
    assert count==frames
    print(json.dumps([index,{'original':recording}]))
asyncio.run(run())
`,
      work,
    ]),
  )
  for (const name of ['original', 'instrumental', 'lead', 'backing']) {
    const url = '/media/first/' + '1'.repeat(32) + '-' + name + '.mp3'
    audio[name] = url
    files[url] = readFileSync(path.join(work, name + '.mp3'))
  }
  files['/media/first/high.opus'] = readFileSync(path.join(work, 'high'))
  files['/media/first/low.opus'] = readFileSync(path.join(work, 'low'))
  files['/media/first/recording.opus'] = readFileSync(path.join(work, 'recording'))
  files['/media/first/legacy.flac'] = readFileSync(path.join(work, 'lead.flac'))
} finally {
  rmSync(work, { recursive: true, force: true })
}
const [opus, record] = rendered
const recording = {
  v: 1,
  frames: opus.frames,
  low: record,
  high: record,
  urls: { low: '/media/first/recording.opus', high: '/media/first/recording.opus' },
}
opus.urls = { high: '/media/first/high.opus', low: '/media/first/low.opus' }
const song = {
  id: 'first',
  title: 'Fixture',
  artist: 'Fixture',
  status: 'ready',
  stage: 'Ready',
  duration: opus.frames / 48000,
  hasStems: true,
  hasLyrics: false,
  cover: null,
}
const details = { ...song, audio, opus, lyrics: [] }
const report = {
  id: 'issue',
  reason: 'wrong_words',
  position: 5.25,
  title: 'Fixture',
  repair: 'applied',
  status: 'pending',
}
const account = {
  id: 'a',
  session: 's',
  name: 'Reviewer',
  reviewer: true,
  balance: { unlimited: true, available: 10, rewards: 0 },
  preferences: {},
  inbox: [report],
  reports: [],
  sessions: [],
  keys: [],
  ledger: [],
}

async function run(engine, mode) {
  const legacy = mode === 'legacy'
  const waiting = mode === 'waiting'
  const manual = mode === 'manual'
  let inboxStatus = legacy ? undefined : waiting ? 'queued' : 'ready'
  let recordingStatus = manual ? 'failed' : inboxStatus
  let nextPollFails = false
  const active = legacy ? details : { ...details, audio: {} }
  const browser = await engine.launch()
  const page = await browser.newPage({ serviceWorkers: 'block', reducedMotion: 'reduce' })
  const errors = []
  const calls = []
  let ticket
  try {
    page.setDefaultTimeout(7500)
    if (waiting || manual) await page.clock.install()
    page.on('pageerror', (e) => errors.push(e.stack))
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'mediaSession', { value: undefined })
      window.clips = []
      window.reviewStarts = 0
      window.addEventListener('pjevo:review-start', () => window.reviewStarts++)
      const start = AudioBufferSourceNode.prototype.start
      AudioBufferSourceNode.prototype.start = function (...args) {
        const b = this.buffer
        if (b?.numberOfChannels === 2 && b.length > 1024) {
          const left = b.getChannelData(0)
          // Measure phase, not just loudness. Even a single frame of delay
          // is visible in the residual against the known source waveform.
          const check = (hz, at) => {
            const i0 = Math.round(at * b.sampleRate)
            let sum = 0
            for (let i = 100; i < 4100; i++) {
              const v =
                (b.sampleRate === 48000 ? 0.095 : 0.1) *
                Math.sin((2 * Math.PI * hz * (i + i0)) / b.sampleRate)
              sum += (left[i] - v) ** 2
            }
            return Math.sqrt(sum / 4000)
          }
          let karaoke = 0
          for (let i = 100; i < 4100; i++) {
            const t = 2 * Math.PI * (i / b.sampleRate + 5.25)
            karaoke += (left[i] - 0.1 * (Math.sin(t * 233) + Math.sin(t * 457))) ** 2
          }
          window.clips.push({
            lead: check(863, 5.25),
            karaoke: Math.sqrt(karaoke / 4000),
            length: b.length,
            rate: b.sampleRate,
            opening: Math.min(check(233, 0), check(457, 0)),
            refill: Math.min(check(233, 1.5), check(457, 1.5)),
            seek: Math.min(check(233, 17.73), check(457, 17.73)),
            recording: check(317, 5.25),
          })
        }
        return start.apply(this, args)
      }
    })
    await page.route('**/*', (route) => {
      const req = route.request()
      const url = new URL(req.url())
      if (url.origin !== origin) return route.abort()
      const p = url.pathname
      const reply = (json) => route.fulfill({ json })
      if (req.isNavigationRequest())
        return route.fulfill({ path: path.join(root, 'index.html'), headers: pageCSP })
      if (p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
        return route.fulfill({ path: path.join(root, p.slice(1)) })
      if (p === '/api/health') return reply({ accounts: true, offline: true })
      if (p === '/api/account/session' || p === '/api/account')
        return reply({ ...account, inbox: [{ ...report, recordingStatus: inboxStatus }] })
      if (p === '/api/account/balance') return reply(account.balance)
      if (p === '/api/playback') {
        ticket = req.postDataJSON().id
        return reply(account.balance)
      }
      if (p === '/api/account/review/issue') {
        assert.equal(req.method(), 'GET')
        if (nextPollFails) {
          nextPollFails = false
          return route.fulfill({ status: 503 })
        }
        const snapshot = recordingStatus === 'ready' ? { ...active, recording } : active
        return reply({
          status: 'applied',
          recordingStatus,
          duration: song.duration,
          original: legacy ? details : snapshot,
          fixed: legacy
            ? { lyrics: [], audio: { original: '/media/first/legacy.flac' } }
            : snapshot,
        })
      }
      if (p === '/api/requests') return reply({ songs: [], repairs: [] })
      if (p === '/api/songs') return reply([song])
      if (p === '/api/songs/first') return reply(active)
      if (
        p === '/api/songs/first/played' ||
        p === '/api/queue/events' ||
        p === '/api/account/preferences'
      )
        return reply({})
      if (p.startsWith('/api/')) return reply([])
      if (!p.startsWith('/media/')) return route.abort()
      const h = req.headers()
      if (h['x-pjevo-review']) {
        assert.equal(h['x-pjevo-review'], 'issue')
        assert.equal(h['x-pjevo-account'], 'a')
        assert.equal(h['x-pjevo-play'], undefined)
      } else {
        assert.ok(ticket)
        assert.equal(h['x-pjevo-play'], ticket)
      }
      const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(h.range)
      calls.push({ p, from: +from, size: +to - from + 1, review: !!h['x-pjevo-review'] })
      if (legacy && p.endsWith('.opus')) return route.fulfill({ status: 503 })
      const file = files[p]
      const end = Math.min(+to + 1, file.length)
      return route.fulfill({
        status: 206,
        contentType: p.endsWith('.mp3')
          ? 'audio/mpeg'
          : p.endsWith('.opus')
            ? 'audio/ogg'
            : 'audio/flac',
        headers: { 'Content-Range': `bytes ${from}-${end - 1}/${file.length}` },
        body: file.subarray(+from, end),
      })
    })
    const button = (name) =>
      page.getByRole('button', { name, exact: typeof name === 'string' }).first()
    const verify = await checkDecoder(page, root, mode === 'wasm')
    await page.goto(origin + '/sing/first')
    if (!legacy) {
      await button(/^Account and credits/).click()
      await button('Review reports').click()
      const selector = page.getByRole('combobox', { name: 'Preview mix' })
      if (waiting) {
        await page.getByText('Source recording queued').waitFor()
        inboxStatus = recordingStatus = 'processing'
        await page.clock.fastForward(30100)
        await page.getByText('Preparing source recording…').waitFor()
        await button(/^Open preview/).click()
      } else {
        await button(/^Play at 0:05/).click()
      }
      if (waiting || manual) {
        // A stale ready inbox is insufficient to start playback. In either
        // case no request, decoder or pause of the main player is needed.
        await selector.waitFor()
        assert.equal(await selector.inputValue(), 'Recording')
        assert.ok(await button('Play preview').isDisabled())
        assert.ok(await button('Replay from report').isDisabled())
        if (manual) {
          await page.getByText('Source recording unavailable').waitFor()
          recordingStatus = 'queued'
          await button('Check again').click()
          await page.getByText('Source recording queued').waitFor()
          nextPollFails = true
          await page.clock.fastForward(5100)
          await page.getByText('Couldn’t load the preview. Retrying…').waitFor()
          recordingStatus = 'processing'
          await page.clock.fastForward(10100)
          await page.getByText('Preparing source recording…').waitFor()
        }
        assert.deepEqual(calls, [])
        assert.equal(await page.evaluate(() => window.reviewStarts), 0)
        if (manual) {
          await selector.selectOption('Lead')
          await button('Play preview').click()
          await page.waitForFunction(() => window.clips.some((c) => c.lead < 0.015))
        }
        recordingStatus = 'ready'
        await page.clock.fastForward(5100)
        await page.getByText('Source recording ready').waitFor()
        if (manual) {
          assert.equal(await selector.inputValue(), 'Lead')
          assert.ok(calls.every((c) => c.p === opus.urls.high && c.review))
          assert.equal(await page.evaluate(() => window.reviewStarts), 1)
          await button('Pause preview').click()
          await selector.selectOption('Recording')
          await button('Replay from report').click()
          await page.waitForFunction(() => window.clips.some((c) => c.recording < 0.015))
          assert.deepEqual(errors, [])
          // The simulated clock jumps during decoding, so skip timing here.
          assert.ok(await page.evaluate(() => window.decoderStats.reviews > 0))
          console.log(engine.name(), 'passed explicit mix, retry and late source availability')
          return
        }
        assert.equal(await selector.inputValue(), 'Recording')
        assert.deepEqual(calls, [])
        assert.equal(await page.evaluate(() => window.reviewStarts), 0)
        await button('Play preview').click()
      }
      await page.waitForFunction(() => window.clips.some((c) => c.recording < 0.015))
      assert.ok(calls.every((c) => c.p === recording.urls.high && c.review))
      // Switch to the actual published lead and back, never substituting
      // the repaired preset for the source recording.
      await selector.selectOption('Lead')
      await button('Replay from report').click()
      await page.waitForFunction(() => window.clips.some((c) => c.lead < 0.015))
      await button('Fixed').click()
      await selector.selectOption('Karaoke')
      await button('Replay from report').click()
      await page.waitForFunction(() => window.clips.some((c) => c.karaoke < 0.025))
      await selector.selectOption('Recording')
      await button('Replay from report').click()
      await page.waitForFunction(
        () => window.clips.filter((c) => c.recording < 0.015).length >= 2,
      )
      const preview = page.getByRole('slider', { name: 'Preview position' })
      await preview.fill('24.1')
      await button('Play preview').waitFor()
      assert.equal(+(await preview.inputValue()), report.position)
      assert.ok(calls.every((c) => c.p.endsWith('.opus') && c.review && c.size < 90000))
      assert.ok(calls.some((c) => c.p === opus.urls.high))
      assert.equal(ticket, undefined)
      assert.deepEqual(errors, [])
      await verify(true)
      console.log(
        engine.name(),
        mode,
        'passed Opus-only review, source vs. mix, seek and replay',
      )
      return
    }
    await button('Play').click()
    await page.waitForFunction(() => window.clips.length >= 6)
    const clips = await page.evaluate(() => window.clips)
    assert.deepEqual(
      calls.slice(0, 2).map((c) => c.p),
      [opus.urls.high, opus.urls.low],
    )
    assert.equal(calls.filter((c) => c.p.endsWith('.mp3')).length, 6)
    assert.ok(calls.slice(2, 4).every((c) => c.from === 0 && c.size < 26000))
    assert.ok(clips.slice(0, 2).every((c) => c.length === 72000 && c.opening < 0.0003))
    assert.ok(clips.slice(2, 4).every((c) => c.length === 192000 && c.refill < 0.0003))
    await button('Pause').click()
    await page.locator('.cp-stage .cp-seek').fill('17.73')
    await button('Play').click()
    await page.waitForFunction(() => window.clips.filter((c) => c.seek < 0.0003).length >= 2)
    assert.ok(calls.slice(8).every((c) => c.from > 270000))
    assert.ok(calls.filter((c) => c.p.endsWith('.mp3')).every((c) => c.size <= 66000))
    await button(/^Account and credits/).click()
    await button('Review reports').click()
    await button(/^Play at 0:05/).click()
    await page.waitForFunction(() => window.clips.some((c) => c.recording < 0.0003))
    const preview = page.getByRole('slider', { name: 'Preview position' })
    await page.waitForFunction(() => +document.querySelector('.ac-audition input').value > 5.4)
    await button('Pause preview').click()
    const time = await preview.inputValue()
    await button('Fixed').click()
    assert.equal(await preview.inputValue(), time)
    await button('Play preview').click()
    await page.waitForFunction(() => window.clips.some((c) => c.rate === 44100))
    await page.locator('.ac-versions button').first().click()
    await button('Replay from report').click()
    await page.waitForFunction(
      () => window.clips.filter((c) => c.recording < 0.0003).length >= 2,
    )
    await preview.fill('24.1')
    await button('Play preview').waitFor()
    assert.equal(+(await preview.inputValue()), report.position)
    const review = calls.filter((c) => c.review)
    assert.ok(review.some((c) => c.p === audio.original && c.from > 380000))
    assert.ok(review.some((c) => c.p.endsWith('.flac')))
    assert.ok(
      review
        .filter((c) => c.p.endsWith('.mp3'))
        .every((c) => c.p === audio.original && c.from >= 82000 && c.size <= 66000),
    )
    assert.deepEqual(errors, [])
    console.log(
      engine.name(),
      'passed bounded fallback, phase, seek and mixed-version reviewer A/B',
    )
  } catch (error) {
    console.error(
      engine.name(),
      errors,
      calls,
      await page.evaluate(() => window.clips?.slice(-10)),
      (await page.locator('body').innerText()).slice(-400),
    )
    throw error
  } finally {
    await browser.close()
  }
}
for (const engine of [chromium, webkit, firefox]) {
  for (const mode of ['native', 'wasm', 'legacy']) await run(engine, mode)
}
await run(chromium, 'waiting')
await run(webkit, 'manual')
