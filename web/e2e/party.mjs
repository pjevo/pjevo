// Run from the repository root with a built server and web/dist.
// Generated PCM, an isolated library, an anonymous TV and a second visitor.
import assert from 'node:assert/strict'
import { testOutputMemory } from './output-memory.mjs'
import { testSoundCheck } from './sound-check.mjs'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
const { chromium, webkit } = await import(process.env.PLAYWRIGHT || 'playwright')
const dir = mkdtempSync(join(tmpdir(), 'pjevo-party-'))
const ids = ['a', 'b', 'c'].map((letter) => letter.repeat(32))
const duration = 60
for (const [i, id] of ids.entries()) {
  const song = join(dir, 'songs', id)
  mkdirSync(song, { recursive: true })
  const audio = {}
  for (const [j, name] of ['original', 'lead', 'backing', 'instrumental'].entries()) {
    const wav = Buffer.alloc(44 + 8000 * duration)
    wav.write('RIFF')
    wav.writeUInt32LE(wav.length - 8, 4)
    wav.write('WAVEfmt ', 8)
    wav.writeUInt32LE(16, 16)
    wav.writeUInt16LE(1, 20)
    wav.writeUInt16LE(1, 22)
    wav.writeUInt32LE(8000, 24)
    wav.writeUInt32LE(8000, 28)
    wav.writeUInt16LE(1, 32)
    wav.writeUInt16LE(8, 34)
    wav.write('data', 36)
    wav.writeUInt32LE(wav.length - 44, 40)
    for (let k = 44; k < wav.length; k++)
      wav[k] = 128 + Math.round(8 * Math.sin((k - 44) * (j + 1) * Math.PI / 20))
    writeFileSync(join(song, name + '.wav'), wav)
    audio[name] = '/media/' + id + '/' + name + '.wav'
  }
  writeFileSync(join(song, 'song.json'), JSON.stringify({
    id, title: ['First', 'Second', 'Third'][i], artist: 'Test', duration, audio,
    lyrics: [{ text: 'One', start: 3, end: 7 }, { text: 'Two', start: 11, end: 13 }],
  }))
}

const binary = resolve(process.env.PJEVO_TEST_BINARY || 'server/target/debug/pjevo')
const server = spawn(binary, [], {
  env: {
    HOME: process.env.HOME, PATH: process.env.PATH, PORT: '0',
    PJEVO_OFFLINE: '1', PJEVO_TRANSCRIBE: '0', PJEVO_DATA: dir, PJEVO_ACCOUNTS: '1',
  },
})
let browser
try {
  const base = await new Promise((ok, fail) => {
    let output = ''
    server.stderr.on('data', (data) => {
      output += data
      const match = output.match(/http:\/\/127\.0\.0\.1:(\d+)/)
      if (match) ok('http://localhost:' + match[1])
    })
    server.on('error', fail)
    server.on('exit', () => fail(new Error(output)))
  })
  // A modern engine with a Samsung user agent still parses modern JS and
  // sends cookies by default. Exercise the actual Tizen 5 engine generation
  // against the local, account-protected build when a binary is available.
  if (process.env.CHROMIUM_63) {
    const html = execFileSync(process.env.CHROMIUM_63, [
      '--headless', '--disable-gpu', '--disable-background-networking', '--no-first-run',
      '--user-data-dir=' + join(dir, 'tv-browser'), '--window-size=1280,720', '--lang=en-US',
      '--user-agent=Mozilla/5.0 (SMART-TV; Linux; Tizen 5.0) Chrome/63.0.3239.111 TV Safari/537.36',
      '--virtual-time-budget=3000', '--dump-dom', base + '/',
    ], { encoding: 'utf8', timeout: 20000 })
    assert.match(html, /<svg [^>]*class="party-tv-code"[^>]*>.*Scan to pair this TV/s)
    assert.match(html, /Check that both screens show [A-F0-9]{4}/)
    assert.doesNotMatch(html, /class="shelfRow"/)
    console.log('Chromium 63 opened the TV pairing screen')
  }
  browser = await (process.env.ENGINE === 'webkit' ? webkit : chromium).launch()
  const errors = []
  const button = (page, name) => page.getByRole('button', { name, exact: true })
  const openTab = async (context) => {
    const page = await context.newPage()
    page.setDefaultTimeout(7500)
    page.on('pageerror', (e) => errors.push(e.message))
    page.on('response', async (r) => {
      if (r.status() >= 400 && !r.url().endsWith('/party'))
        console.warn(r.url(), r.request().postDataJSON()?.action, r.status(), (await r.text().catch(() => '')).slice(0, 120))
    })
    await page.addInitScript(() => {
      // Observe actual scheduled sample times rather than animation frames.
      const start = AudioBufferSourceNode.prototype.start
      const stop = AudioBufferSourceNode.prototype.stop
      const createDelay = BaseAudioContext.prototype.createDelay
      window.stops = 0
      window.corrections = []
      AudioBufferSourceNode.prototype.stop = function (...args) {
        window.stops++
        return stop.apply(this, args)
      }
      BaseAudioContext.prototype.createDelay = function (...args) {
        const node = createDelay.apply(this, args)
        window.monitor = node.delayTime
        return node
      }
      window.starts = []
      window.handoffs = []
      const masters = new Set()
      const ramp = AudioParam.prototype.linearRampToValueAtTime
      AudioParam.prototype.linearRampToValueAtTime = function (value, when) {
        if (this === window.monitor) window.corrections.push(value)
        else masters.add(this)
        return ramp.call(this, value, when)
      }
      const gain = AudioParam.prototype.setTargetAtTime
      AudioParam.prototype.setTargetAtTime = function (value, when, constant) {
        const ctx = window.ctx
        if (ctx && masters.has(this) && constant === 0.008)
          window.handoffs.push({
            value, at: performance.timeOrigin + performance.now() +
              (when - ctx.currentTime + ctx.baseLatency + (ctx.outputLatency || 0)) * 1000,
          })
        return gain.call(this, value, when, constant)
      }
      AudioBufferSourceNode.prototype.start = function (when, offset, duration) {
        window.ctx = this.context
        window.starts.push({
          when, offset, duration, now: this.context.currentTime, path: location.pathname,
          at: performance.timeOrigin + performance.now() +
            (when - this.context.currentTime + this.context.baseLatency +
              (this.context.outputLatency || 0) + (window.monitor?.value || 0)) * 1000,
        })
        return start.call(this, when, offset, duration)
      }
    })
    return page
  }
  const devices = async (viewport, storageState) =>
    openTab(await browser.newContext({ viewport, storageState, reducedMotion: 'reduce' }))
  const account = async (p) => (await p.request.get(base + '/api/account')).json()
  const menu = (p) => p.locator('.party-trigger').click()
  const tab = (p, name, selected) => p.locator('.party-panel').getByRole('tab', { name, exact: true, selected })
  const leave = async (p) => {
    await menu(p)
    await button(p, 'Leave party').click()
  }
  const disconnected = (p) => p.locator('.party-trigger:not([data-active])').waitFor()
  const staysDisconnected = async (p) => {
    await disconnected(p)
    const attempts = []
    const record = (req) => {
      if (req.url().endsWith('/api/party')) attempts.push(req.postDataJSON().action)
    }
    p.on('request', record)
    await p.reload()
    await disconnected(p)
    await menu(p)
    await button(p, 'Start a party').waitFor()
    await button(p, 'Close dialog').click()
    p.off('request', record)
    assert.ok(!attempts.includes('resume') && !attempts.includes('join'))
  }
  // Give the TV its own anonymous cookie and exhaust its allowance before
  // opening the link. A zero balance must not prevent joining or advancing.
  const tv = await devices({ width: 1280, height: 800 })
  // Headless engines differ on native fullscreen. Exercise both an initial
  // denial (the TV needs a remote gesture) and successful automatic entry.
  const mockFullscreen = () => {
    let active = null
    window.fullscreenRequests = 0
    Object.defineProperty(document, 'fullscreenEnabled', { value: true })
    Object.defineProperty(document, 'fullscreenElement', { get: () => active })
    Element.prototype.requestFullscreen = async function () {
      window.fullscreenRequests++
      if (!window.allowFullscreen) throw new DOMException('Gesture required', 'NotAllowedError')
      active = this
      document.dispatchEvent(new Event('fullscreenchange'))
    }
    document.exitFullscreen = async () => {
      active = null
      document.dispatchEvent(new Event('fullscreenchange'))
    }
  }
  await tv.addInitScript(mockFullscreen)
  const tvStage = tv.locator('.cp-stage[data-tv-stage]')
  const lyricsOnly = async () => {
    await tvStage.locator('.cp-lyric.cp-current').waitFor()
    assert.deepEqual(await tvStage.boundingBox(), { x: 0, y: 0, ...tv.viewportSize() })
    assert.equal(await tvStage.locator('.cp-top, .cp-bottom, .cp-attribution, aside, input, button').count(), 0)
    assert.equal(await tv.locator('dialog[open]').count(), 0)
    await tv.waitForFunction(() => window.fullscreenRequests > 0)
  }
  const visitor = await (await tv.request.post(base + '/api/account/session')).json()
  assert.equal(visitor.registered, false)
  for (let i = 0; i < visitor.balance.available; i++) {
    const id = crypto.randomUUID().replaceAll('-', '')
    for (const action of ['start', 'end']) {
      const response = await tv.request.post(base + '/api/playback', {
        headers: { 'X-Pjevo-Account': visitor.id },
        data: { id, song: ids[0], action, elapsed: action === 'start' ? 0 : 10000 },
      })
      assert.equal(response.status(), 200)
    }
  }
  const tvBefore = await account(tv)
  assert.equal(tvBefore.balance.available, 0)
  const phone = await devices({ width: 390, height: 844 })
  await phone.goto(base + '/sing/' + ids[0] + '?panel=mixer')
  await button(phone, 'Play').click()
  await button(phone, 'Pause').waitFor()
  const guest = await devices({ width: 1024, height: 768 })
  const all = [phone, tv, guest]
  const cuts = (p) => p.evaluate(() => window.stops)
  const beforeParty = await cuts(phone)
  await menu(phone)
  await tab(phone, 'Start', true).locator('svg').waitFor()
  await tab(phone, 'Join', false).locator('svg').waitFor()
  assert.equal(await phone.getByRole('textbox', { name: 'Invite code' }).count(), 0)
  assert.equal(await phone.locator('.party-panel').getByText(/Everyone can change the queue|Join without signing in/).count(), 0)
  await phone.getByLabel('Device name').fill('Phone')
  await tab(phone, 'Start').press('ArrowRight')
  await tab(phone, 'Join', true).waitFor()
  assert.equal(await button(phone, 'Start a party').count(), 0)
  assert.equal(await phone.getByLabel('Device name').inputValue(), 'Phone')
  assert.ok(await button(phone, 'Join party').isDisabled())
  await phone.keyboard.press('ArrowLeft')
  await tab(phone, 'Start', true).waitFor()
  assert.equal(await phone.getByLabel('Device name').inputValue(), 'Phone')
  await button(phone, 'Start a party').click()
  const code = (await phone.locator('strong.party-code').innerText()).replace(' ', '')
  assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/)
  assert.equal(await phone.locator('.party-invite svg title').textContent(), 'Scan to join the party')
  await button(phone, 'Done').click()
  assert.equal(await cuts(phone), beforeParty, 'starting a party keeps the live graph')
  await tv.goto(base + '/#party=' + code)
  assert.equal(await tv.getByLabel('Invite code').inputValue(), code)
  assert.equal(await button(tv, 'Start a party').count(), 0)
  assert.equal(await tv.getByText(/Join without signing in/).count(), 0)
  await tv.getByLabel('Device name').fill('TV')
  await button(tv, 'Join party').click()
  await button(tv, 'Pause').waitFor()
  await guest.goto(base + '/join')
  await guest.locator('.party-panel').waitFor()
  assert.equal(await button(guest, 'Start a party').count(), 0)
  assert.equal(await guest.evaluate(() => document.activeElement?.classList.contains('party-code')), true)
  const guestBefore = await account(guest)
  assert.equal(guestBefore.registered, false)
  assert.equal(new Set([tvBefore.id, guestBefore.id, (await account(phone)).id]).size, 3)
  await guest.getByLabel('Invite code').fill(code.toLowerCase())
  await guest.getByLabel('Device name').fill('Guest')
  await button(guest, 'Join party').click()
  await button(guest, 'Pause').waitFor()
  for (const page of all) await page.locator('.party-trigger[aria-label*="3 devices"]').waitFor()
  const unchangedGuests = async () => {
    for (const [page, before] of [[tv, tvBefore], [guest, guestBefore]]) {
      const after = await account(page)
      assert.equal(after.id, before.id)
      assert.deepEqual(after.ledger, before.ledger)
      assert.equal(after.balance.reserved, 0)
    }
  }
  await unchangedGuests()
  assert.equal((await account(phone)).ledger.filter((e) => e.reason === 'play reserved').length, 1)
  assert.equal(await tv.evaluate(() => window.fullscreenRequests), 0)
  await button(tv, 'Minimize player').click()
  await tv.locator('.cp-mini').waitFor()
  await menu(phone)
  await button(phone, 'Make TV the main stage').click()
  await button(phone, 'Done').click()
  await lyricsOnly()
  assert.equal(await tv.evaluate(() => document.fullscreenElement), null)
  await tv.evaluate(() => { window.allowFullscreen = true })
  await tv.keyboard.press('Enter')
  await tv.waitForFunction(() => !!document.fullscreenElement)
  await lyricsOnly()
  await phone.getByRole('switch', { name: 'Personal sound', checked: false }).waitFor()
  const handoffs = await Promise.all([phone, tv].map((page) => page.evaluate(() => window.handoffs.at(-1))))
  assert.equal(handoffs[0]?.value, 0)
  assert.ok(handoffs[1]?.value > 0)
  assert.ok(Math.abs(handoffs[0].at - handoffs[1].at) < 70)
  console.log('Scheduled stage handoff spread in ms:', Math.abs(handoffs[0].at - handoffs[1].at).toFixed(1))
  await tv.keyboard.press('Escape')
  await tv.locator('.party-trigger[aria-label*="Main stage · TV"]').waitFor()
  if (!await button(tv, 'Close mixer').isVisible()) await button(tv, 'Vocal mixer').click()
  await button(phone, 'Solo lead vocals').click()
  await phone.getByRole('switch', { name: 'Personal sound', checked: true }).waitFor()
  const fader = (page, channel) => page.getByRole('slider', { name: channel, exact: true })
  assert.equal(await fader(phone, 'Lead vocals').inputValue(), '100')
  assert.equal(await fader(phone, 'Instruments').inputValue(), '0')
  const personalVolume = await fader(phone, 'Personal volume').inputValue()
  await button(phone, 'Main stage').click()
  const stageVolume = fader(phone, 'Stage volume')
  assert.ok(await phone.locator('.cp-party-mix .cp-fader #cp-fader-stage').isVisible())
  await stageVolume.fill('64')
  await stageVolume.press('ArrowRight')
  assert.equal(await stageVolume.getAttribute('aria-valuetext'), '65%')
  await tv.locator('#cp-fader-stage[value="65"]').waitFor()
  assert.equal(await fader(tv, 'Volume').inputValue(), '65')
  await button(phone, 'Guide').click()
  await tv.locator('#cp-fader-0[value="25"]').waitFor()
  await button(phone, 'This device').click()
  assert.equal(await fader(phone, 'Personal volume').inputValue(), personalVolume)
  assert.equal(await fader(phone, 'Lead vocals').inputValue(), '100')
  assert.equal(await fader(phone, 'Instruments').inputValue(), '0')
  await button(guest, 'Pause').click()
  for (const p of all) await button(p, 'Play').waitFor()
  const seek = (p, value) => fader(p, 'Seek').evaluate((input, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }, value)
  await seek(phone, 18)
  for (const p of all) await p.locator('.cp-seek[value="18"]').waitFor()
  for (const p of all) await p.evaluate(() => { window.starts.length = 0 })
  // The range first decoded after a seek may begin at a different PCM
  // sample on each device. Web Audio offsets are relative to that range.
  const firstRanges = all.map((page) => page.waitForRequest((req) =>
    req.url().endsWith('.wav') && Number(/^bytes=(\d+)-/.exec(req.headers().range)?.[1]) >= 44 + 18 * 8000))
  await button(phone, 'Play').click()
  for (const p of all) await p.waitForFunction(() => window.starts.length > 0)
  const ranges = await Promise.all(firstRanges)
  const times = await Promise.all(all.map(async (p, i) => {
    const { at, offset } = await p.evaluate(() => window.starts[0])
    const firstByte = Number(/^bytes=(\d+)-/.exec(ranges[i].headers().range)[1])
    return at - (offset + (firstByte - 44) / 8000) * 1000
  }))
  const skew = Math.max(...times) - Math.min(...times)
  console.log('Scheduled Web Audio starts across three contexts, spread in ms:', skew.toFixed(1))
  assert.ok(skew < 40)
  await button(guest, 'Minimize player').click()
  await guest.getByRole('link', { name: 'Songs', exact: true }).click()
  await button(guest, 'Queue Second').first().click()
  await button(tv, 'Play queue').click()
  await button(tv, 'Remove Second from queue').waitFor()
  await button(tv, 'Close queue').click()
  for (const p of all) await p.evaluate(() => { window.starts.length = 0 })
  await button(tv, 'Next song').click()
  for (const p of [phone, tv]) await p.waitForURL('**/sing/' + ids[1] + '*')
  for (const p of all) await button(p, 'Pause').waitFor()
  const downbeats = await Promise.all(all.map((p) => p.evaluate(() => {
    const { at, offset } = window.starts[0]
    return at - offset * 1000
  })))
  const nextSpread = Math.max(...downbeats) - Math.min(...downbeats)
  console.log('Scheduled next song spread in ms:', nextSpread.toFixed(1))
  assert.ok(nextSpread < 40)
  assert.deepEqual(await guest.evaluate(() => JSON.parse(localStorage.getItem('pjevo.queue') || '[]')), [])
  await button(guest, 'Queue Third').first().click()
  const beforeDrift = await Promise.all(all.map(cuts))
  // Simulate a changed output estimate on the TV while it owns the stage.
  // The main audio graph must stay intact. The phone should follow by
  // smoothly moving the monitor delay, without stopping any stems.
  await phone.evaluate(() => { window.corrections = [] })
  await tv.evaluate(() => {
    Object.defineProperty(window.ctx, 'outputLatency', {
      value: (window.ctx.outputLatency || 0) + 0.048, configurable: true,
    })
  })
  // The TV controls playback. Only the phone's account pays for it.
  let host = await account(phone)
  for (let i = 0; i < 32 && !host.ledger.some((e) => e.reason === 'play spent' && e.title === 'Second'); i++) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    host = await account(phone)
  }
  assert.equal(host.ledger.filter((e) => e.reason === 'play reserved' && e.title === 'Second').length, 1)
  assert.equal(host.ledger.filter((e) => e.reason === 'play spent' && e.title === 'Second').length, 1)
  assert.equal(host.balance.reserved, 0)
  assert.deepEqual(await Promise.all(all.map(cuts)), beforeDrift, 'no seeks for ordinary clock drift')
  assert.ok(await phone.evaluate(() => window.corrections.some((v) => v > 0.068)))
  await tv.evaluate(() => { delete window.ctx.outputLatency })
  await unchangedGuests()
  await seek(guest, duration - 1.5)
  for (const p of [phone, tv]) await p.waitForURL('**/sing/' + ids[2] + '*')
  for (const p of all) await button(p, 'Pause').waitFor()
  await phone.mouse.move(40, 100)
  assert.equal(await fader(phone, 'Lead vocals').inputValue(), '100')
  await leave(tv)
  await phone.locator('.party-trigger[aria-label*="Main stage · Phone"]').waitFor()
  await button(phone, 'Pause').waitFor()
  await staysDisconnected(tv)
  await leave(phone)
  await disconnected(guest)
  await unchangedGuests()
  assert.equal((await account(phone)).balance.reserved, 0)
  // A paused creator and followers have no media leases until remote Play.
  // Another device on the starter's account can keep the party alive.
  await menu(guest)
  await button(guest, 'Start a party').click()
  const fresh = await guest.locator('strong.party-code').innerText()
  const dialog = guest.locator('.party-panel')
  assert.equal(await dialog.getByText(/For a separate mix|Make the TV the main stage|Choosing “Leave party”/).count(), 0)
  assert.equal(await dialog.getByText(/If you hear an echo/).count(), 0)
  assert.equal(await dialog.getByRole('heading', { name: /Sound timing/ }).count(), 0)
  const soundTiming = (page) => page.getByRole('slider', { name: 'Sound timing', exact: true })
  const timing = soundTiming(guest)
  const timingFader = dialog.locator('.party-timing .cp-fader[data-centered]')
  const timingLabel = timingFader.locator('.cp-fader-text span').first()
  const timingValue = timingFader.locator('.cp-fader-text b').first()
  assert.ok(await timingLabel.isVisible())
  assert.equal(await timingLabel.innerText(), 'Sound timing')
  const reset = button(dialog.locator('.party-timing'), 'Reset sound timing')
  assert.ok(await reset.locator('.lucide-rotate-ccw-clock').isVisible())
  assert.equal(await reset.innerText(), '')
  const slider = await timing.boundingBox()
  const resetBox = await reset.boundingBox()
  const valueBox = await timingValue.boundingBox()
  const heading = await dialog.getByRole('heading', { name: /Connected devices/ }).boundingBox()
  assert.ok(slider && heading && slider.y + slider.height <= heading.y, 'sound timing is visible above devices')
  const middle = slider.y + slider.height / 2
  assert.ok(
    resetBox.x + resetBox.width <= slider.x && middle >= resetBox.y && middle <= resetBox.y + resetBox.height,
    'reset is directly left of the timing slider',
  )
  assert.ok(valueBox.x > slider.x + slider.width / 2, 'timing value is on the right')
  const checkTimingFill = async (position, text) => {
    assert.equal(await timingValue.innerText(), text)
    const { width, thumb, left, right } = await timingFader.evaluate((el) => {
      const fill = getComputedStyle(el, '::before')
      return {
        width: el.clientWidth,
        thumb: parseFloat(getComputedStyle(el, '::after').left),
        left: parseFloat(fill.left),
        right: el.clientWidth - parseFloat(fill.right),
      }
    })
    // The thumb stops just inside the edges. The fill must meet both it and the midpoint.
    const tolerance = position === 0.5 ? 1 : width * 0.02
    assert.ok(Math.abs(thumb - width * position) < tolerance, 'timing thumb near ' + position * 100 + '%')
    assert.ok(Math.abs(left - Math.min(width / 2, thumb)) < 1, 'timing fill left edge')
    assert.ok(Math.abs(right - Math.max(width / 2, thumb)) < 1, 'timing fill right edge')
  }
  assert.equal(await timing.getAttribute('aria-valuetext'), '0 ms')
  await checkTimingFill(0.5, '0 ms')
  await timing.press('ArrowLeft')
  assert.equal(await timing.getAttribute('aria-valuetext'), '10 ms earlier')
  await timing.fill('-750')
  assert.equal(await timing.getAttribute('aria-valuetext'), '750 ms earlier')
  await checkTimingFill(0.25, '-750 ms')
  await timing.fill('750')
  assert.equal(await timing.getAttribute('aria-valuetext'), '750 ms later')
  await checkTimingFill(0.75, '+750 ms')
  await timing.press('Home')
  assert.equal(await timing.getAttribute('aria-valuetext'), '1500 ms earlier')
  await timing.press('End')
  assert.equal(await timing.getAttribute('aria-valuetext'), '1500 ms later')
  const saved = await guest.evaluate(() => localStorage.getItem('pjevo.partyAdvance'))
  assert.equal(saved, '-1500')
  await reset.click()
  assert.equal(await timing.inputValue(), '0')
  await checkTimingFill(0.5, '0 ms')
  // Carry the cookie and timing preference, never the first device's saved seat.
  const mirror = await devices({ width: 1024, height: 768 }, {
    cookies: await guest.context().cookies(),
    origins: [{ origin: base, localStorage: [{ name: 'pjevo.partyAdvance', value: saved }] }],
  })
  await mirror.goto(base + '/#party=' + fresh.replace(' ', ''))
  await button(mirror, 'Join party').click()
  await mirror.locator('.party-trigger[data-active]').waitFor()
  await menu(mirror)
  assert.equal(await soundTiming(mirror).inputValue(), '1500')
  await button(mirror, 'Reset sound timing').click()
  await button(mirror, 'Done').click()
  await menu(phone)
  await tab(phone, 'Join').click()
  await phone.getByLabel('Invite code').fill(fresh)
  await button(phone, 'Join party').click()
  await button(guest, 'Done').click()
  await phone.locator('.party-trigger[aria-label*="3 devices"]').waitFor()
  assert.equal((await account(guest)).balance.reserved, 0)
  await button(phone, 'Play').click()
  for (const p of [phone, guest, mirror]) await button(p, 'Pause').waitFor()
  assert.equal((await account(guest)).balance.reserved, 1)
  assert.equal((await account(phone)).balance.reserved, 0)
  await leave(guest)
  await phone.locator('.party-trigger[aria-label*="2 devices"]').waitFor()
  assert.equal((await account(mirror)).balance.reserved, 1)
  await leave(mirror)
  await disconnected(phone)
  assert.equal((await account(guest)).balance.reserved, 0)
  // Reverse the roles. The out-of-credit TV can host a paused party but
  // cannot use the phone's balance to play, even from the phone's controls.
  const phoneBefore = await account(phone)
  await menu(tv)
  await tv.getByLabel('Device name').fill('Living room TV')
  await button(tv, 'Start a party').click()
  const emptyCode = await tv.locator('strong.party-code').innerText()
  assert.equal(await tvStage.count(), 0, 'a TV host can share the invite before going fullscreen')
  await button(tv, 'Done').click()
  await lyricsOnly()
  await menu(phone)
  await tab(phone, 'Join').click()
  await phone.getByLabel('Invite code').fill(emptyCode)
  await button(phone, 'Join party').click()
  await button(phone, 'Play').click()
  await phone.locator('.cp-feedback-receipt').filter({ hasText: 'The party host is out of credits.' }).waitFor()
  assert.deepEqual((await account(phone)).ledger, phoneBefore.ledger)
  await tv.mouse.click(120, 80)
  await tv.evaluate(() => { window.allowFullscreen = true })
  await button(tv, 'Fullscreen').click()
  await lyricsOnly()
  await tv.waitForFunction(() => !!document.fullscreenElement)
  await tv.keyboard.press('Escape')
  await tv.waitForFunction(() => !document.fullscreenElement)
  await leave(tv)
  await disconnected(phone)
  await mirror.context().close()
  await phone.context().close()

  const reply = async (page, action) => {
    const response = await page.waitForResponse((r) =>
      r.url().endsWith('/api/party') && r.request().postDataJSON().action === action)
    assert.equal(response.status(), 200)
    return response.json()
  }
  const partyRequests = (page) => {
    const calls = []
    page.on('request', (req) => {
      if (req.url().endsWith('/api/party')) calls.push(req.postDataJSON())
    })
    return calls
  }
  // The standard menu can also display and cancel a TV pairing code.
  await disconnected(tv)
  await menu(tv)
  const pairButton = button(tv, 'Pair this TV')
  if (!(await pairButton.isVisible())) await tab(tv, 'Join').click()
  const [cancelled] = await Promise.all([reply(tv, 'tvStart'), pairButton.click()])
  const qr = tv.locator('.party-tv-code title')
  assert.equal(await qr.textContent(), 'Scan to pair this TV')
  await Promise.all([reply(tv, 'tvCancel'), button(tv, 'Close dialog').click()])
  await tv.locator('.party-tv-code').waitFor({ state: 'detached' })
  await Promise.all([reply(tv, 'tvStart'), tv.goto(base + '/tv')])
  assert.equal(await tv.locator('.shelfRow').count(), 0, 'skip artwork while pairing')
  await Promise.all([reply(tv, 'tvCancel'), button(tv, 'Enter invite code instead').click()])
  assert.equal(await tv.getByLabel('Device name').inputValue(), 'TV')
  await button(tv, 'Close dialog').click()

  await tv.locator('.shelfRow').first().waitFor()

  // Reverse pairing starts with the TV. The phone's scanner opens a new
  // tab, which can approve the TV without taking over the original player.
  const mobile = await devices({ width: 390, height: 844 })
  const context = mobile.context()
  await mobile.goto(base + '/sing/' + ids[0] + '?panel=mixer')
  await button(mobile, 'Play').click()
  await button(mobile, 'Pause').waitFor()
  await menu(mobile)
  await mobile.getByLabel('Device name').fill('My phone')
  const [created] = await Promise.all([reply(mobile, 'create'), button(mobile, 'Start a party').click()])
  await button(mobile, 'Done').click()
  const beforeScan = await cuts(mobile)
  const tvCalls = partyRequests(tv)
  const [pairing] = await Promise.all([reply(tv, 'tvStart'), tv.goto(base + '/tv')])
  assert.ok(pairing.pairId && pairing.receiver && pairing.pairId !== cancelled.pairId)
  assert.equal(await qr.textContent(), 'Scan to pair this TV')
  // The phone approved the TV, but this TV browser still needs a local
  // gesture for audio. One press must also keep fullscreen across the
  // network round trip to claim the stage.
  await tv.evaluate(() => {
    let blocked = true
    window.addEventListener('keydown', () => { blocked = false }, { once: true, capture: true })
    window.AudioContext = class extends AudioContext {
      constructor(...args) {
        super(...args)
        if (blocked) void this.suspend()
      }
      resume() {
        return blocked ? new Promise(() => {}) : super.resume()
      }
    }
  })
  const scanUrl = base + '/#tv=' + pairing.pairId
  const stranger = await devices({ width: 390, height: 844 })
  const strangerCalls = partyRequests(stranger)
  await stranger.goto(scanUrl)
  await stranger.getByText('Join your party on this phone first.', { exact: true }).waitFor()
  assert.equal(strangerCalls.some((c) => c.action === 'tvPair'), false)
  await stranger.context().close()

  const scanner = await openTab(context)
  const scans = partyRequests(scanner)
  await scanner.goto(scanUrl)
  const approve = button(scanner, 'Make TV the main stage')
  await approve.waitFor()
  assert.equal(scans.some((c) => ['join', 'resume', 'watch', 'tvPair'].includes(c.action)), false)
  assert.equal(await cuts(mobile), beforeScan)
  // Observe the speaker graph synchronously at the point the TV claims
  // the stage. A network response alone does not mean sound is ready.
  await tv.evaluate(() => {
    const send = window.fetch
    window.fetch = async function (url, options) {
      if (url === '/api/party' && JSON.parse(options.body).action === 'main') {
        window.readyAtTransfer = window.starts.length > 0 && window.ctx.state === 'running'
        window.fetch = send
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      return send.call(this, url, options)
    }
  })
  const [joined] = await Promise.all([
    reply(tv, 'join'), reply(scanner, 'tvPair'), approve.click(),
  ])
  await tv.bringToFront()
  await button(tv, 'Enable TV sound').waitFor()
  assert.equal(await tv.evaluate(() => window.starts.length), 0)
  assert.equal(tvCalls.some((c) => c.action === 'main'), false)
  await tv.evaluate(() => { window.allowFullscreen = true })
  const [stage] = await Promise.all([reply(tv, 'main'), tv.keyboard.press('Enter')])
  assert.ok(tvCalls.some((c) => c.action === 'tvStatus' &&
    c.pairId === pairing.pairId && c.receiver === pairing.receiver))
  assert.equal(await tv.evaluate(() => window.readyAtTransfer), true)
  assert.equal(joined.room.main, created.self)
  assert.equal(stage.room.main, joined.self)
  assert.equal(stage.room.code, created.room.code)
  assert.equal(stage.room.track.song, ids[0])
  assert.deepEqual(stage.room.devices.map((d) => d.name).sort(), ['My phone', 'TV'])
  assert.equal(scans.filter((c) => c.action === 'tvPair').length, 1)
  const claim = scans.find((c) => c.action === 'tvPair')
  assert.equal(claim.pairId, pairing.pairId)
  assert.ok(claim.code === created.room.code && claim.token === created.token)
  await scanner.close()
  await lyricsOnly()
  assert.equal(await tv.evaluate(() => !!document.fullscreenElement), true)
  assert.equal(await tv.evaluate(() => window.fullscreenRequests), 1)
  await tv.mouse.move(160, 80)
  await lyricsOnly()
  await mobile.bringToFront()
  await mobile.locator('.party-trigger[aria-label*="Main stage · TV"]').waitFor()
  await button(mobile, 'Pause').waitFor()
  assert.equal(await cuts(mobile), beforeScan, 'scanning must not stop the original phone player')
  const owner = await account(mobile)
  assert.equal(owner.ledger.filter((e) => e.reason === 'play reserved').length, 1)
  assert.deepEqual((await account(tv)).ledger, tvBefore.ledger)
  const replay = await mobile.request.post(base + '/api/party', {
    headers: { 'X-Pjevo-Account': owner.id }, data: claim,
  })
  assert.ok([404, 409].includes(replay.status()), 'an approved pairing link is single use')
  // The phone's mixer may have faded while the TV was being approved.
  await mobile.mouse.move(160, 80)
  await button(mobile, 'Main stage').click()
  await fader(mobile, 'Stage volume').fill('62')
  await tv.waitForFunction(() => window.handoffs.at(-1)?.value === 0.62)
  // Check that the TV actually receives the edits while its controls are
  // unmounted. The sliders on the phone can move before the TV responds.
  const stageTiming = async (p, lyricsMs, soundMs) => {
    for (const [label, value] of [['Stage lyric delay', lyricsMs], ['Stage sound timing', soundMs]])
      await fader(p, label).and(p.locator('input[value="' + value + '"]')).waitFor()
  }
  const beforeTiming = await cuts(tv)
  const stageDelay = fader(mobile, 'Stage lyric delay')
  assert.deepEqual(await stageDelay.evaluate((el) => [el.min, el.max, el.step]), ['-1500', '1500', '10'])
  await stageDelay.fill('610')
  await fader(mobile, 'Stage sound timing').fill('30')
  await tv.waitForFunction((id) =>
    localStorage.getItem('pjevo.stageLyrics.' + id) === '610' &&
    localStorage.getItem('pjevo.partyAdvance') === '-30', ids[0])
  await stageTiming(mobile, 610, 30)
  assert.equal(await stageDelay.getAttribute('aria-valuetext'), '610 ms later')
  const delayText = mobile.locator('.cp-fader').filter({ has: stageDelay }).locator('.cp-fader-text b').first()
  assert.equal(await delayText.innerText(), '+610 ms')
  assert.equal(await cuts(tv), beforeTiming, 'timing must not restart TV audio')
  assert.equal(await tv.evaluate(() => !!document.fullscreenElement), true)
  await lyricsOnly()
  await button(mobile, 'This device').click()
  assert.equal(await fader(mobile, 'Lyric delay').inputValue(), '0')
  await menu(mobile)
  assert.equal(await soundTiming(mobile).inputValue(), '0')
  await button(mobile, 'Done').click()
  await button(mobile, 'Solo lead vocals').click()
  await mobile.getByRole('switch', { name: 'Personal sound', checked: true }).waitFor()
  console.log('TV pairing, cancellation, single-use approval and control from the original phone passed')

  // Reload the host, then close its only tab for longer than the ordinary
  // idle timeout. The TV must keep the stage, the clock and the same charge.
  // Reloading the guest stage also reclaims its existing identity. Some
  // browsers require a new gesture to enable this tab's speakers.
  const [refreshed] = await Promise.all([reply(tv, 'resume'), tv.reload()])
  assert.equal(refreshed.self, joined.self)
  assert.equal(refreshed.room.main, joined.self)
  assert.equal(refreshed.room.isHost, false)
  assert.equal(refreshed.room.devices.length, 2)
  assert.deepEqual(refreshed.room.stageTiming, { lyricsMs: 610, soundMs: 30 })
  assert.deepEqual(refreshed.room.track, stage.room.track, 'calibration must not move the playhead')
  await tv.waitForFunction(() => window.starts.length || document.querySelector('.party-tv-sound'))
  if (!await tv.evaluate(() => window.starts.length)) await button(tv, 'Enable TV sound').click()
  await tv.waitForFunction(() => window.starts.length && window.ctx.state === 'running')
  await button(tv, 'Enable TV sound').waitFor({ state: 'hidden' })
  await lyricsOnly()
  const fullscreenRequests = await tv.evaluate(() => window.fullscreenRequests)
  const resume = async (page, navigate, song, inactive) => {
    const [result] = await Promise.all([reply(page, 'resume'), navigate()])
    assert.equal(result.self, created.self)
    assert.equal(!!result.inactive, inactive)
    assert.equal(result.room.code, created.room.code)
    assert.equal(result.room.isHost, true)
    assert.equal(result.room.main, joined.self)
    assert.equal(result.room.track.playing, true)
    assert.equal(result.room.track.song, song)
    assert.deepEqual(result.room.devices.map((d) => d.name).sort(), ['My phone', 'TV'])
    await page.locator('.party-trigger[aria-label*="Main stage · TV"]').waitFor()
    await page.waitForURL('**/sing/' + song + '*')
    if (!(await button(page, 'Close mixer').isVisible())) await button(page, 'Vocal mixer').click()
    await page.getByRole('switch', { name: 'Personal sound', checked: true }).waitFor()
    assert.equal(await fader(page, 'Lead vocals').inputValue(), '100')
    assert.equal(await fader(page, 'Instruments').inputValue(), '0')
  }
  const beforeReload = await cuts(tv)
  await mobile.evaluate(async () => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
    await window.ctx.suspend()
    window.starts.length = 0
  })
  await new Promise((resolve) => setTimeout(resolve, 750))
  await resume(mobile, () => mobile.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    document.dispatchEvent(new Event('visibilitychange'))
  }), ids[0], false)
  await mobile.waitForFunction(() => window.starts.length && window.ctx.state === 'running')
  await resume(mobile, () => mobile.reload(), ids[0], false)
  await button(mobile, 'Main stage').click()
  await stageTiming(mobile, 610, 30)
  assert.equal(await cuts(tv), beforeReload, 'host reload must not restart TV audio')
  await mobile.close()
  // Keep a second control page alive but suspend its audio and long poll,
  // as in a backgrounded app. It will need a fresh ticket on the same song.
  await guest.goto(base + '/#party=' + created.room.code)
  await guest.getByLabel('Device name').fill('Sleeper')
  const [sleeping] = await Promise.all([reply(guest, 'join'), button(guest, 'Join party').click()])
  await button(guest, 'Pause').waitFor()
  await guest.evaluate(async () => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
    await window.ctx.suspend()
    window.starts.length = 0
  })
  await tv.bringToFront()
  const start = await tv.evaluate(() => window.ctx.currentTime)
  await new Promise((resolve) => setTimeout(resolve, 33000))
  assert.equal(await cuts(tv), beforeReload, 'TV audio must survive an absent host')
  assert.ok((await tv.evaluate(() => window.ctx.currentTime)) - start > 30)
  const absent = await account(context)
  assert.equal(absent.ledger.filter((e) => e.reason === 'play reserved').length, 1)
  assert.equal(absent.ledger.filter((e) => e.reason === 'play spent').length, 1)
  // The TV shows no device list or seek slider. Use its existing session
  // to check the roster and later advance near the end without opening UI.
  const tvCommand = async (command) => {
    const result = await tv.request.post(base + '/api/party', {
      headers: { 'X-Pjevo-Account': tvBefore.id },
      data: { code: created.room.code, token: joined.token, ...command },
    })
    assert.equal(result.status(), 200)
    return (await result.json()).room
  }
  const solo = await tvCommand({ action: 'watch', revision: 0 })
  assert.deepEqual(solo.devices.map((d) => d.id), [joined.self])
  await lyricsOnly()
  // The server received the first wake request, but the client never got
  // its reply. A retry should detect the expired ticket independently.
  const firstWake = await guest.request.post(base + '/api/party', {
    headers: { 'X-Pjevo-Account': guestBefore.id },
    data: { action: 'resume', code: created.room.code, token: sleeping.token },
  })
  assert.equal((await firstWake.json()).inactive, true)
  await guest.bringToFront()
  const [woken] = await Promise.all([reply(guest, 'resume'), guest.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
  })])
  assert.equal(woken.self, sleeping.self)
  assert.equal(woken.needsTicket, true)
  assert.equal(woken.room.main, joined.self)
  assert.equal(woken.room.track.song, ids[0])
  await guest.waitForFunction(() => window.starts.length && window.ctx.state === 'running')
  assert.ok(+await fader(guest, 'Seek').inputValue() > 30)
  await guest.locator('.party-trigger[aria-label*="2 devices"]').waitFor()
  await Promise.all([reply(guest, 'leave'), leave(guest)])
  await disconnected(guest)
  await guest.context().close()
  await tv.bringToFront()
  assert.equal(await cuts(tv), beforeReload, 'waking a suspended follower must not restart TV audio')
  await tv.mouse.move(150, 100)
  await lyricsOnly()
  assert.equal(woken.room.track.playing, true)
  const sought = await tvCommand({
    action: 'transport', trackRevision: woken.room.track.revision, playing: true, position: duration - 1.5,
  })
  assert.equal(sought.track.playing, true)
  assert.equal(sought.track.position, duration - 1.5)
  await tv.waitForURL((url) => ids.slice(1).some((id) => url.pathname === '/sing/' + id))
  await tv.waitForFunction(() => window.starts.some((s) => s.path === location.pathname) && window.ctx.state === 'running')
  await lyricsOnly()
  assert.equal(await tv.evaluate(() => window.fullscreenRequests), fullscreenRequests)
  const nextId = new URL(tv.url()).pathname.split('/').at(-1)
  const beforeReopen = await cuts(tv)
  const reopened = await openTab(context)
  await resume(reopened, () => reopened.goto(base), nextId, true)
  await button(reopened, 'Main stage').click()
  await stageTiming(reopened, 0, 30)
  assert.equal(await cuts(tv), beforeReopen, 'returning host must not interrupt the next song')
  await lyricsOnly()
  assert.equal((await account(context)).ledger.filter((e) => e.reason === 'play reserved').length, 2)
  assert.deepEqual((await account(tv)).ledger, tvBefore.ledger)
  await menu(reopened)
  await button(reopened, 'End party').click()
  await button(reopened, 'End for everyone').click()
  await disconnected(tv)
  await staysDisconnected(reopened)
  assert.equal((await account(context)).balance.reserved, 0)
  console.log('Host reload, 33-second absence, TV auto-advance, automatic return and explicit end passed')

  // The camera opened in a browser with no membership. Entering the
  // invite on that phone joins it, but the TV still needs approval.
  await reopened.goto(base + '/sing/' + ids[0])
  await button(reopened, 'Play').waitFor()
  await menu(reopened)
  await reopened.getByLabel('Device name').fill('Host')
  const [paused] = await Promise.all([reply(reopened, 'create'), button(reopened, 'Start a party').click()])
  await button(reopened, 'Done').click()
  const [idleTv] = await Promise.all([reply(tv, 'tvStart'), tv.goto(base + '/tv')])
  assert.equal(await qr.textContent(), 'Scan to pair this TV')
  await tv.evaluate(() => { window.allowFullscreen = true })
  await tv.keyboard.press('ArrowRight')
  const newPhone = await devices({ width: 390, height: 844 })
  const commands = partyRequests(newPhone)
  await newPhone.goto(base + '/#tv=' + idleTv.pairId)
  await newPhone.getByLabel('Invite code').fill(paused.room.code)
  const phoneLedger = (await account(newPhone)).ledger
  const [member] = await Promise.all([reply(newPhone, 'join'), button(newPhone, 'Join party').click()])
  assert.equal(member.room.main, paused.self)
  const confirm = button(newPhone, 'Make TV the main stage')
  await confirm.waitFor()
  assert.equal((await reply(tv, 'tvStatus')).code, undefined)
  assert.equal(commands.some((c) => c.action === 'tvPair'), false)
  const [idleStage] = await Promise.all([reply(tv, 'main'), reply(newPhone, 'tvPair'), confirm.click()])
  assert.equal(idleStage.room.main, idleStage.self)
  assert.equal(idleStage.room.track.playing, false)
  assert.equal(idleStage.room.devices.length, 3)
  await button(newPhone, 'Open party controls').click()
  await lyricsOnly()
  await tv.waitForFunction(() => !!document.fullscreenElement)
  for (const p of [reopened, newPhone, tv]) {
    if (p !== tv) await p.locator('.party-trigger[aria-label*="Main stage · TV"]').waitFor()
    assert.equal(await p.evaluate(() => window.starts.length), 0)
    assert.equal((await account(p)).balance.reserved, 0)
  }
  // The same song on the same TV remembers its calibration in a new party.
  // Freeze just past the first line's end (7 s). At +610 ms it should still
  // be active on the TV alone. Resetting should advance only the lyric.
  if (!(await button(newPhone, 'Close mixer').isVisible())) await button(newPhone, 'Vocal mixer').click()
  await button(newPhone, 'Main stage').click()
  await stageTiming(newPhone, 610, 30)
  await seek(newPhone, 7.3)
  await newPhone.locator('.cp-current', { hasText: 'Two' }).waitFor()
  await tvStage.locator('.cp-current', { hasText: 'One' }).waitFor()
  await Promise.all([reply(newPhone, 'timing'), button(newPhone, 'Reset stage lyric delay').click()])
  await tvStage.locator('.cp-current', { hasText: 'Two' }).waitFor()
  const [resetStage] = await Promise.all([
    reply(newPhone, 'timing'), button(newPhone, 'Reset stage sound timing').click(),
  ])
  assert.deepEqual(resetStage.room.stageTiming, { lyricsMs: 0, soundMs: 0 })
  assert.equal(resetStage.room.track.position, 7.3)
  assert.equal(resetStage.room.track.playing, false)
  await lyricsOnly()
  assert.equal(await tv.evaluate(() => !!document.fullscreenElement), true)
  console.log('Remote TV timing, local isolation, per-song lyric delay and fullscreen resets passed')
  await testSoundCheck(newPhone, tv)
  await lyricsOnly()
  assert.equal(await tv.evaluate(() => !!document.fullscreenElement), true)
  assert.equal((await account(reopened)).balance.reserved, 0)
  await button(newPhone, 'Play').click()
  await newPhone.waitForFunction(() => document.querySelector('.cp-sound-check button')?.disabled)
  for (const p of [reopened, newPhone]) await button(p, 'Pause').waitFor()
  await tv.waitForFunction(() => window.starts.some(s => s.duration) && window.ctx.state === 'running')
  await lyricsOnly()
  assert.equal(await tv.evaluate(() => window.fullscreenRequests), 1)
  assert.equal((await account(reopened)).balance.reserved, 1)
  assert.deepEqual((await account(newPhone)).ledger, phoneLedger)
  assert.deepEqual((await account(tv)).ledger, tvBefore.ledger)
  const beforeTransfer = await cuts(tv)
  await menu(newPhone)
  await button(newPhone, 'Make Host the main stage').click()
  await button(newPhone, 'Done').click()
  await tv.locator('.party-trigger[aria-label*="Main stage · Host"]').waitFor()
  await tv.waitForFunction(() => !document.fullscreenElement)
  await button(tv, 'Pause').waitFor()
  await button(reopened, 'Pause').waitFor()
  assert.equal(await cuts(tv), beforeTransfer, 'returning control to mobile must not restart TV audio')
  await leave(tv)
  await disconnected(tv)
  await leave(reopened)
  await disconnected(newPhone)
  console.log('Fresh phone invite, explicit TV pairing while paused and remote playback passed')
  await testOutputMemory({ base, song: ids[0], devices, reply, button, mockFullscreen })
  assert.deepEqual(errors, [])
  console.log('Anonymous TV, starter-only credits, handoff, solo, remote mix, transport, queue and leave passed')
} finally {
  await browser?.close()
  if (server.exitCode === null && server.pid) {
    server.kill()
    await once(server, 'exit')
  }
  rmSync(dir, { recursive: true, force: true })
}
