// Run from the repository root with a built server and web/dist.
// Generated PCM, an isolated library, an anonymous TV and a second visitor.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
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
  browser = await (process.env.ENGINE === 'webkit' ? webkit : chromium).launch()
  const errors = []
  const button = (page, name) => page.getByRole('button', { name, exact: true })
  const devices = async (viewport, storageState) => {
    const page = await browser.newPage({ viewport, storageState, reducedMotion: 'reduce' })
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
          when, offset, duration, now: this.context.currentTime,
          at: performance.timeOrigin + performance.now() +
            (when - this.context.currentTime + this.context.baseLatency +
              (this.context.outputLatency || 0) + (window.monitor?.value || 0)) * 1000,
        })
        return start.call(this, when, offset, duration)
      }
    })
    return page
  }
  const account = async (p) => (await p.request.get(base + '/api/account')).json()
  const menu = (p) => p.locator('.party-trigger').click()
  const leave = async (p) => {
    await menu(p)
    await button(p, /^(Leave|End) party$/).click()
  }
  const disconnected = (p) => p.locator('.party-trigger:not([data-active])').waitFor()
  // Give the TV its own anonymous cookie and exhaust its allowance before
  // opening the link. A zero balance must not prevent joining or advancing.
  const tv = await devices({ width: 1280, height: 800 })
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
  await phone.getByLabel('Device name').fill('Phone')
  await button(phone, 'Start a party').click()
  const code = (await phone.locator('strong.party-code').innerText()).replace(' ', '')
  assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/)
  assert.equal(await phone.locator('.party-invite svg title').textContent(), 'Scan to join the party')
  await button(phone, 'Done').click()
  assert.equal(await cuts(phone), beforeParty, 'starting a party keeps the live graph')
  await tv.goto(base + '/#party=' + code)
  assert.equal(await tv.getByLabel('Invite code').inputValue(), code)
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
  await menu(phone)
  await button(phone, 'Make TV the main stage').click()
  await button(phone, 'Done').click()
  await tv.locator('.party-trigger[aria-label*="Main stage · TV"]').waitFor()
  await phone.getByRole('switch', { name: 'Personal sound', checked: false }).waitFor()
  const handoffs = await Promise.all([phone, tv].map((page) => page.evaluate(() => window.handoffs.at(-1))))
  assert.equal(handoffs[0]?.value, 0)
  assert.ok(handoffs[1]?.value > 0)
  assert.ok(Math.abs(handoffs[0].at - handoffs[1].at) < 70)
  console.log('Scheduled stage handoff spread in ms:', Math.abs(handoffs[0].at - handoffs[1].at).toFixed(1))
  await button(phone, 'Solo lead vocals').click()
  await phone.getByRole('switch', { name: 'Personal sound', checked: true }).waitFor()
  const fader = (page, channel) => page.getByRole('slider', { name: channel, exact: true })
  assert.equal(await fader(phone, 'Lead vocals').inputValue(), '100')
  assert.equal(await fader(phone, 'Instruments').inputValue(), '0')
  await button(phone, 'Main stage').click()
  await button(phone, 'Guide').click()
  await tv.locator('#cp-fader-0[value="25"]').waitFor()
  await button(phone, 'This device').click()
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
  await leave(phone)
  await disconnected(guest)
  await unchangedGuests()
  assert.equal((await account(phone)).balance.reserved, 0)
  // A paused creator and followers have no media leases until remote Play.
  // Another device on the starter's account can keep the party alive.
  await menu(guest)
  await button(guest, 'Start a party').click()
  const fresh = await guest.locator('strong.party-code').innerText()
  const mirror = await devices({ width: 1024, height: 768 }, await guest.context().storageState())
  await mirror.goto(base + '/#party=' + fresh.replace(' ', ''))
  await button(mirror, 'Join party').click()
  await menu(phone)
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
  await button(tv, 'Start a party').click()
  const emptyCode = await tv.locator('strong.party-code').innerText()
  await button(tv, 'Done').click()
  await menu(phone)
  await phone.getByLabel('Invite code').fill(emptyCode)
  await button(phone, 'Join party').click()
  await button(phone, 'Play').click()
  await phone.locator('.cp-feedback-receipt').filter({ hasText: 'The party host is out of credits.' }).waitFor()
  assert.deepEqual((await account(phone)).ledger, phoneBefore.ledger)
  await leave(tv)
  await disconnected(phone)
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
