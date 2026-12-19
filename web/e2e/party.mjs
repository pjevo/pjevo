// Run from the repository root with a built server and web/dist.
// Generated PCM, an isolated library, two devices on one account and a guest.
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
        console.warn(r.url(), r.status(), (await r.text().catch(() => '')).slice(0, 120))
    })
    await page.addInitScript(() => {
      // Observe actual scheduled sample times rather than animation frames.
      const start = AudioBufferSourceNode.prototype.start
      window.starts = []
      window.handoffs = []
      const masters = new Set()
      const ramp = AudioParam.prototype.linearRampToValueAtTime
      AudioParam.prototype.linearRampToValueAtTime = function (value, when) {
        masters.add(this)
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
            (when - this.context.currentTime + this.context.baseLatency + (this.context.outputLatency || 0)) * 1000,
        })
        return start.call(this, when, offset, duration)
      }
    })
    return page
  }
  const phone = await devices({ width: 390, height: 844 })
  await phone.goto(base + '/sing/' + ids[0] + '?panel=mixer')
  await button(phone, 'Play').click()
  await button(phone, 'Pause').waitFor()
  const tv = await devices({ width: 1280, height: 800 }, await phone.context().storageState())
  const guest = await devices({ width: 1024, height: 768 })
  const all = [phone, tv, guest]
  const menu = (p) => p.locator('.party-trigger').click()
  await menu(phone)
  await phone.getByLabel('Device name').fill('Phone')
  await button(phone, 'Start a party').click()
  const code = (await phone.locator('strong.party-code').innerText()).replace(' ', '')
  assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/)
  assert.equal(await phone.locator('.party-invite svg title').textContent(), 'Scan to join the party')
  await button(phone, 'Done').click()
  await tv.goto(base + '/#party=' + code)
  assert.equal(await tv.getByLabel('Invite code').inputValue(), code)
  await tv.getByLabel('Device name').fill('TV')
  await button(tv, 'Join party').click()
  await button(tv, 'Pause').waitFor()
  await guest.goto(base + '/songs')
  await menu(guest)
  await guest.getByLabel('Invite code').fill(code.toLowerCase())
  await guest.getByLabel('Device name').fill('Guest')
  await button(guest, 'Join party').click()
  await button(guest, 'Pause').waitFor()
  for (const page of all) await page.locator('.party-trigger[aria-label*="3 devices"]').waitFor()
  const balance = async (p) => (await (await p.request.get(base + '/api/account')).json()).balance
  for (const page of all) assert.equal((await balance(page)).reserved, 1)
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
  await button(phone, 'Play').click()
  for (const p of all) await p.waitForFunction(() => window.starts.length > 0)
  const times = await Promise.all(all.map((p) => p.evaluate(() => {
    // Compare the same sample on each speaker. A slow output may have
    // missed the deadline and started a little farther into the track.
    const { at, offset } = window.starts[0]
    return at - offset * 1000
  })))
  const skew = Math.max(...times) - Math.min(...times)
  console.log('Scheduled Web Audio starts across three contexts, spread in ms:', skew.toFixed(1))
  assert.ok(skew < 80)
  await button(guest, 'Minimize player').click()
  await button(guest, 'Queue Second').first().click()
  await button(tv, 'Play queue').click()
  await button(tv, 'Remove Second from queue').waitFor()
  await button(tv, 'Close queue').click()
  await button(phone, 'Next song').click()
  for (const p of [phone, tv]) await p.waitForURL('**/sing/' + ids[1] + '*')
  for (const p of all) await button(p, 'Pause').waitFor()
  assert.deepEqual(await guest.evaluate(() => JSON.parse(localStorage.getItem('pjevo.queue') || '[]')), [])
  await button(guest, 'Queue Third').first().click()
  // Even while muted, the guest and TV hold their own authenticated tickets.
  // The phone and TV must settle only one charge between them.
  for (const p of [guest, tv]) {
    await p.waitForFunction(async () => {
      const account = await (await fetch('/api/account')).json()
      return account.ledger.filter((e) => e.reason === 'play spent').length === 1
    }, undefined, { timeout: 16000, polling: 500 })
    assert.equal((await balance(p)).available, 4)
  }
  await seek(guest, duration - 1.5)
  for (const p of [phone, tv]) await p.waitForURL('**/sing/' + ids[2] + '*')
  for (const p of all) await button(p, 'Pause').waitFor()
  await phone.mouse.move(40, 100)
  assert.equal(await fader(phone, 'Lead vocals').inputValue(), '100')
  await menu(tv)
  await button(tv, 'Leave party').click()
  await phone.locator('.party-trigger[aria-label*="Main stage · Phone"]').waitFor()
  await button(phone, 'Pause').waitFor()
  await menu(phone)
  await button(phone, 'Leave party').click()
  await menu(guest)
  await button(guest, 'Leave party').click()
  await guest.waitForFunction(async () => !(await (await fetch('/api/account')).json()).balance.reserved)
  // A paused creator and follower have no media leases until remote Play.
  await menu(guest)
  await button(guest, 'Start a party').click()
  const fresh = await guest.locator('strong.party-code').innerText()
  await menu(phone)
  await phone.getByLabel('Invite code').fill(fresh)
  await button(phone, 'Join party').click()
  await button(guest, 'Done').click()
  await button(phone, 'Play').click()
  for (const p of [phone, guest]) await button(p, 'Pause').waitFor()
  await menu(phone)
  await button(phone, 'Leave party').click()
  await menu(guest)
  await button(guest, 'Leave party').click()
  assert.deepEqual(errors, [])
  console.log('Party invite, shared credit, handoff, solo, remote mix, transport, queue and leave passed')
} finally {
  await browser?.close()
  if (server.exitCode === null && server.pid) {
    server.kill()
    await once(server, 'exit')
  }
  rmSync(dir, { recursive: true, force: true })
}
