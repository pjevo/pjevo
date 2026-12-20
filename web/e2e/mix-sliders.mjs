// [BUNDLE=/path/to/build] node e2e/mix-sliders.mjs
// All requests are intercepted. Each stem is silent 8 kHz mono PCM.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53287'
const song = {
  id: 'mix',
  title: 'Mix',
  artist: 'Fixture',
  status: 'ready',
  stage: 'Ready',
  duration: 8,
  hasLyrics: true,
  hasStems: true,
  cover: null,
}
const audio = {
  original: '/all.wav',
  lead: '/lead.wav',
  backing: '/both.wav',
  instrumental: '/band.wav',
}
const split = { backing: '/backing.wav', doubles: '/doubles.wav' }
const clip = Buffer.concat([
  Buffer.from(
    '524946460000000057415645666d74201000000001000100401f0000401f0000010008006461746100000000',
    'hex',
  ),
  Buffer.alloc(8000 * song.duration, 128),
])
clip.writeUInt32LE(clip.length - 8, 4)
clip.writeUInt32LE(clip.length - 44, 40)

async function run(browser, width, height) {
  const mobile = width === 390
  const page = await browser.newPage({
    viewport: { width, height },
    hasTouch: mobile,
    isMobile: mobile,
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  })
  page.setDefaultTimeout(5000)
  const errors = []
  let vocalSplit = split
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', (route) => {
    const req = route.request()
    const { origin: host, pathname: p, protocol } = new URL(req.url())
    if (host === origin && protocol === 'blob:') return route.continue()
    if (host === origin && req.method() === 'POST' && p === '/api/songs/mix/played')
      return route.fulfill({ json: { ok: true } })
    if (host === origin && req.method() === 'GET') {
      if (req.isNavigationRequest())
        return route.fulfill({ path: path.join(root, 'index.html') })
      if (p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
        return route.fulfill({ path: path.join(root, p.slice(1)) })
      if (p === '/api/health') return route.fulfill({ json: { offline: true } })
      if (p === '/api/songs') return route.fulfill({ json: [song] })
      if (p === '/api/repairs') return route.fulfill({ json: [] })
      if (p === '/api/songs/mix')
        return route.fulfill({
          json: {
            ...song,
            audio,
            vocalSplit,
            lyrics: [{ start: 0, end: 8, text: 'Verse' }],
          },
        })
      if (p.endsWith('.wav')) return route.fulfill({ contentType: 'audio/wav', body: clip })
    }
    errors.push(req.method() + ' ' + p)
    return route.abort()
  })
  const button = (name) => page.getByRole('button', { name, exact: true })
  const slider = (name) => page.getByRole('slider', { name, exact: true })
  const stems = page.locator('.cp-stem')
  const ready = () => page.locator('.cp-stage .cp-play[aria-label="Play"]:enabled').waitFor()
  const levels = () => stems.locator('input').evaluateAll((els) => els.map((el) => +el.value))
  try {
    // Hold each stem halfway through the first load, then hold decoding separately.
    await page.addInitScript(() => {
      if (sessionStorage.testedLoading) return
      sessionStorage.testedLoading = 'yes'
      const downloads = new Promise((resolve) => (window.finishDownloads = resolve))
      const decoding = new Promise((resolve) => (window.finishDecoding = resolve))
      const request = window.fetch
      window.fetch = async (...args) => {
        const response = await request(...args)
        if (!response.url.endsWith('.wav')) return response
        const bytes = new Uint8Array(await response.arrayBuffer())
        const stream = new ReadableStream({
          async start(controller) {
            controller.enqueue(bytes.subarray(0, bytes.length / 2))
            await downloads
            controller.enqueue(bytes.subarray(bytes.length / 2))
            controller.close()
          },
        })
        return new Response(stream, { headers: { 'Content-Length': String(bytes.length) } })
      }
      const decode = AudioContext.prototype.decodeAudioData
      AudioContext.prototype.decodeAudioData = async function (bytes) {
        await decoding
        return decode.call(this, bytes)
      }
    })
    await page.goto(origin + '/sing/mix?panel=mixer')
    const meter = page.locator('.cp-mix').getByRole('progressbar')
    await page.locator('.cp-mix [aria-valuenow="50"]').waitFor()
    assert.equal(await meter.getAttribute('aria-label'), 'Loading audio…')
    assert.match(await meter.innerText(), /50%/)
    assert.match(await page.locator('.cp-meta').innerText(), /50%/)
    assert.ok(await button('Loading audio').isDisabled())
    await page.evaluate(() => window.finishDownloads())
    await page.getByRole('progressbar', { name: 'Preparing audio…' }).waitFor()
    assert.equal(await meter.getAttribute('aria-valuenow'), null)
    await page.evaluate(() => window.finishDecoding())
    await ready()
    assert.equal(await meter.count(), 0)
    const checkPanel = async (side) => {
      const panel = await page.locator('.cp-mix').boundingBox()
      const lyrics = await page.locator('.cp-lyrics').boundingBox()
      const top = side === 'top'
      if (mobile) {
        const [above, below] = top ? [panel, lyrics] : [lyrics, panel]
        assert.ok(above.y + above.height <= below.y)
      } else {
        const edge = (r) => r.y + (top ? 0 : r.height)
        assert.ok(lyrics.x + lyrics.width <= panel.x)
        assert.ok(Math.abs(edge(panel) - edge(lyrics)) < 1)
      }
    }
    await checkPanel('bottom')
    assert.ok(await button('Play queue').locator('.lucide-list-music').isVisible())
    assert.ok(await button('Vocal mixer').locator('.lucide-sliders-vertical').isVisible())
    const credits = button(/^Recording credits/)
    assert.ok(await credits.locator('.cp-credit-icons').isVisible())
    assert.equal(await credits.locator('.cp-credit-label').count(), 0)
    const panel = page.locator('.cp-mix')
    assert.equal(await panel.getAttribute('aria-label'), 'Vocal mix')
    assert.equal(await panel.getByRole('heading', { name: 'Vocal mix' }).count(), 0)
    const header = page.locator('.cp-mix > .cp-actions')
    assert.deepEqual(
      await header.getByRole('button').evaluateAll((buttons) =>
        buttons.map((b) => b.getAttribute('aria-label')),
      ),
      ['Audio devices', 'Close mixer'],
    )
    const close = await button('Close mixer').boundingBox()
    const row = await page.locator('.cp-presets').boundingBox()
    assert.ok(Math.abs(close.x + close.width - row.x - row.width) < 1, 'right-aligned mixer actions')
    assert.equal(
      await button('Audio devices').evaluate((el) => getComputedStyle(el).backgroundColor),
      'rgba(0, 0, 0, 0)',
    )
    assert.ok(await button('Close mixer').locator('.lucide-chevron-right').isVisible())
    await button('Close mixer').click()
    assert.equal(await button('Audio devices').count(), 0)
    await button('Vocal mixer').click()
    await button('Audio devices').click()
    await page.locator('.cp-device-dock .dv-title').waitFor()
    await checkPanel('top')
    assert.equal(await page.locator('.cp-device-dock p:not([role])').count(), 0)
    await button('Close audio devices').click()
    await page.locator('.cp-device-dock').waitFor({ state: 'hidden' })
    assert.equal(await button('Vocal mixer').getAttribute('aria-pressed'), 'true')
    await page.locator('.cp-presets').waitFor()
    const names = ['Lead vocals', 'Backing vocals', 'Doubled vocals', 'Instruments']
    assert.equal(await stems.count(), 4)
    for (const [i, name] of names.entries()) {
      assert.equal(await slider(name).getAttribute('id'), 'cp-fader-' + [0, 1, 3, 2][i])
      assert.ok(await button('Solo ' + name.toLowerCase()).isVisible())
      assert.ok(await stems.nth(i).locator('.cp-fader').isVisible())
    }
    assert.ok(
      await page.locator('.cp-mix').evaluate((mix) => {
        const box = mix.getBoundingClientRect()
        return (
          mix.scrollWidth <= mix.clientWidth + 1 &&
          box.left >= 0 &&
          box.right <= innerWidth + 1 &&
          [...mix.querySelectorAll('.cp-fader, .cp-fader-text, .cp-stem button')].every(
            (el) => {
              const r = el.getBoundingClientRect()
              return (
                r.left >= box.left &&
                r.right <= box.right &&
                r.width > 0 &&
                el.scrollWidth <= el.clientWidth + 1
              )
            },
          )
        )
      }),
      'controls should fit the mixer at ' + width,
    )
    const presets = page.getByRole('group', { name: 'Mix presets' })
    const tops = await presets
      .getByRole('button')
      .evaluateAll((els) => els.map((el) => el.offsetTop))
    assert.equal(tops.length, 4)
    assert.equal(new Set(tops).size, 1, 'presets should occupy one row')
    for (const [preset, values] of Object.entries({
      Original: [100, 100, 100, 100],
      Guide: [25, 100, 100, 100],
      Instrumental: [0, 0, 0, 100],
      Karaoke: [0, 100, 100, 100],
    })) {
      const control = button(preset)
      assert.equal(await control.getAttribute('title'), preset)
      assert.ok(await control.locator('svg').isVisible())
      assert.equal(await control.innerText(), '')
      if (preset === 'Guide') await control.press('Enter')
      else await control.click()
      assert.equal(await control.getAttribute('aria-pressed'), 'true')
      assert.deepEqual(await levels(), values, preset)
    }
    const lead = slider('Lead vocals')
    await lead.press('End')
    for (let i = 0; i < 10; i++) await lead.press('ArrowLeft')
    assert.equal(await lead.getAttribute('aria-valuetext'), '90%')
    assert.deepEqual(await levels(), [90, 100, 100, 100])
    const solo = button('Solo lead vocals')
    await solo.click()
    assert.equal(await solo.getAttribute('aria-pressed'), 'true')
    assert.deepEqual(await levels(), [100, 0, 0, 0])
    await solo.click()
    assert.equal(await solo.getAttribute('aria-pressed'), 'false')
    assert.deepEqual(await levels(), [90, 100, 100, 100])

    const doubles = slider('Doubled vocals')
    await doubles.scrollIntoViewIfNeeded()
    const box = await doubles.boundingBox()
    const x = (n) => Math.round(box.x + box.width * n),
      y = Math.round(box.y + box.height / 2)
    const click = (n) => (mobile ? page.touchscreen.tap(x(n), y) : page.mouse.click(x(n), y))
    await click(0.15)
    assert.ok(+(await doubles.inputValue()) < 25, 'left end')
    await click(0.85)
    assert.ok(+(await doubles.inputValue()) > 75, 'right end')
    if (!mobile) {
      await page.mouse.move(x(0.85), y)
      await page.mouse.down()
      await page.mouse.move(x(0.45), y, { steps: 10 })
      await page.mouse.up()
      assert.ok(Math.abs(+(await doubles.inputValue()) - 45) < 6, 'drag')
    }
    const saved = await levels()
    assert.deepEqual(saved, [90, 100, +(await doubles.inputValue()), 100])
    const delay = slider('Lyric delay')
    const reset = button('Reset delay')
    const delayFader = panel.locator('.cp-lyrics-tools .cp-fader[data-centered]')
    const delayLabel = delayFader.locator('.cp-fader-text span').first()
    const delayText = delayFader.locator('.cp-fader-text b').first()
    const checkDelay = async (ms) => {
      const direction = ms < 0 ? ' earlier' : ms > 0 ? ' later' : ''
      assert.equal(await delay.inputValue(), String(ms))
      assert.equal(await delay.getAttribute('aria-valuetext'), Math.abs(ms) + ' ms' + direction)
      assert.equal(await delayText.innerText(), (ms > 0 ? '+' : '') + ms + ' ms')
    }
    assert.ok(await delayLabel.isVisible())
    assert.equal(await delayLabel.innerText(), 'Lyric delay')
    assert.ok(await delayText.isVisible())
    assert.equal(await reset.innerText(), '')
    await checkDelay(0)
    await delay.press('ArrowRight')
    await checkDelay(10)
    await delay.press('Home')
    await checkDelay(-1500)
    await delay.press('End')
    await checkDelay(1500)
    await delay.scrollIntoViewIfNeeded()
    const track = await delay.boundingBox()
    for (const fraction of [0.25, 0.75]) {
      const position = { x: track.width * fraction, y: track.height / 2 }
      if (mobile) await delay.tap({ position })
      else await delay.click({ position })
      const ms = Number(await delay.inputValue())
      assert.ok(fraction < 0.5 ? ms < 0 : ms > 0)
      assert.equal(Math.abs(ms) % 10, 0)
      await checkDelay(ms)
    }
    await delay.fill('-30')
    assert.equal(await page.evaluate(() => localStorage.getItem('pjevo.latency.mix')), '-0.03')
    await page.reload()
    await ready()
    assert.deepEqual(await levels(), saved)
    await checkDelay(-30)
    // Older versions saved offsets of up to 20 seconds per song.
    for (const [seconds, ms] of [[-1.2, -1200], [-20, -1500], [20, 1500]]) {
      await page.evaluate((s) => localStorage.setItem('pjevo.latency.mix', String(s)), seconds)
      await page.reload()
      await ready()
      await checkDelay(ms)
    }
    await reset.click()
    await checkDelay(0)
    vocalSplit = undefined
    await page.reload()
    await ready()
    await checkDelay(0)
    assert.deepEqual(await levels(), [90, 100, 100])
    assert.equal(await doubles.count(), 0)

    // The mixer dims with the transport without moving the lyrics or changing the mix.
    const lyrics = page.locator('.cp-lyrics')
    const before = await lyrics.boundingBox()
    const checkMixer = async (idle) => {
      const state = await page.locator('.cp-stage').evaluate((stage) => {
        const opacity = (el, pseudo) => Number(getComputedStyle(el, pseudo).opacity)
        const labels = stage.querySelectorAll(
          '.cp-mix > .cp-actions, .cp-delay-reset, .cp-fader-text',
        )
        return {
          panel: opacity(stage.querySelector('.cp-mix')),
          bottom: opacity(stage.querySelector('.cp-bottom')),
          labels: [...labels].map((el) => opacity(el)),
          thumbs: [...stage.querySelectorAll('.cp-fader')].map((el) => opacity(el, '::after')),
        }
      })
      if (idle) assert.ok(state.panel > 0 && state.panel < 1)
      else assert.equal(state.panel, 1)
      assert.equal(state.bottom, idle ? 0 : 1)
      assert.ok(state.labels.every((n) => n === state.bottom))
      assert.deepEqual(state.thumbs, Array(4).fill(state.bottom))
      assert.deepEqual(await lyrics.boundingBox(), before)
    }
    await button('Play').click()
    await page.mouse.move(8, 8)
    await page.locator('.cp-stage[data-idle]').waitFor()
    await checkMixer(true)
    const fader = await page.locator('#cp-fader-0').boundingBox()
    const tapLead = () => page.touchscreen.tap(fader.x + fader.width / 2, fader.y + fader.height / 2)
    if (mobile) await tapLead()
    else await page.mouse.move(12, 12)
    await page.locator('.cp-stage:not([data-idle])').waitFor()
    await checkMixer(false)
    assert.deepEqual(await levels(), [90, 100, 100], 'waking the mixer must not adjust the fader')
    if (mobile) {
      await tapLead()
      assert.ok(Math.abs(Number(await lead.inputValue()) - 50) <= 2, 'second tap adjusts the fader')
    }
    assert.deepEqual(errors, [])
    console.log(
      JSON.stringify({ engine: browser.browserType().name(), width, saved, pass: true }),
    )
  } finally {
    await page.close()
  }
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true })
  try {
    await Promise.all(
      [
        [1280, 840],
        [920, 620],
        [390, 820],
      ].map(([w, h]) => run(browser, w, h)),
    )
  } finally {
    await browser.close()
  }
}
