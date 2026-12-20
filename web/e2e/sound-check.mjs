import assert from 'node:assert/strict'

// Use the actual tones scheduled on both pages. Feed them to the phone's
// capture worklet with a known speaker offset instead of opening a real mic.
export async function testSoundCheck(phone, tv) {
  const panel = phone.locator('.cp-sound-check')
  const check = panel.getByRole('button', { name: 'Check sound' })
  const status = panel.getByRole('status')
  const advance = () => phone.evaluate(() => localStorage.getItem('pjevo.partyAdvance'))
  const before = (await advance()) || '0'
  const commands = []
  const record = (request) => {
    if (request.url().endsWith('/api/party') && request.postDataJSON().action === 'soundCheck')
      commands.push(request.postDataJSON())
  }
  phone.on('request', record)
  for (const page of [phone, tv]) await page.evaluate((mobile) => {
    const start = AudioBufferSourceNode.prototype.start
    AudioBufferSourceNode.prototype.start = function (when, ...rest) {
      if (this !== window.injectedTone && Math.abs(this.buffer?.duration - 1.95) < 0.001) {
        this.disconnect()
        const ctx = this.context
        window.tone = { when, buffer: this.buffer, at: performance.timeOrigin + performance.now() +
          (when - ctx.currentTime + ctx.baseLatency + (ctx.outputLatency || 0)) * 1000 }
        if (mobile) {
          const local = window.fakeContext.createBufferSource()
          local.buffer = this.buffer
          local.connect(window.mic)
          window.tone.when = window.fakeContext.currentTime + when - ctx.currentTime
          start.call(local, window.tone.when)
        }
      }
      return start.call(this, when, ...rest)
    }
    window.micCalls = 0
    navigator.mediaDevices.getUserMedia = async () => {
      window.micCalls++
      if (!mobile || window.deny) throw new DOMException('Denied', 'NotAllowedError')
      // Some browsers expose outputs only after the first mic permission.
      navigator.mediaDevices.enumerateDevices = async () => [{
        kind: 'audiooutput', deviceId: window.headset ? 'test-bt' : 'test-speaker',
        label: window.headset ? 'Test headphones' : 'Test speaker', groupId: '',
      }]
      window.fakeContext ??= new AudioContext()
      window.mic = window.fakeContext.createMediaStreamDestination()
      // Keep frames flowing between and after tones, just like a real mic.
      // WebKit can truncate the last packet if all sources end together.
      const floor = window.fakeContext.createConstantSource()
      floor.offset.value = 0.00005
      floor.connect(window.mic)
      floor.start()
      await window.fakeContext.resume()
      const stream = window.mic.stream
      window.track = stream.getTracks()[0]
      return stream
    }
  }, page === phone)

  await phone.evaluate(() => { window.deny = true })
  await check.click()
  await status.getByText(/Microphone blocked/).waitFor()
  assert.equal(commands.length, 0)
  await phone.evaluate(() => { window.deny = false })
  await check.click()
  await phone.waitForFunction(() => window.tone)
  await tv.waitForFunction(() => window.tone)
  const stage = await tv.evaluate(() => {
    const { at, buffer } = window.tone
    const bytes = Array.from(buffer.getChannelData(0), v => String.fromCharCode(Math.round(100 * v) + 128))
    return { at, rate: buffer.sampleRate, samples: btoa(bytes.join('')) }
  })
  const spread = await phone.evaluate(({ at, rate, samples }) => {
    const ctx = window.mic.context
    const data = Float32Array.from(atob(samples), c => (c.charCodeAt(0) - 128) / 400)
    const source = ctx.createBufferSource()
    window.injectedTone = source
    source.buffer = ctx.createBuffer(1, data.length, rate)
    source.buffer.getChannelData(0).set(data)
    source.connect(window.mic)
    source.start(window.tone.when + 0.12)
    return Math.abs(window.tone.at - at)
  }, stage)
  assert.ok(spread < 100, 'Both outputs scheduled together, spread ' + spread)
  await status.getByText('This device · +120 ms').waitFor({ timeout: 10000 })
  assert.equal(await advance(), '-120')
  const released = async () => assert.equal(await phone.evaluate(() => window.track.readyState), 'ended')
  await released()
  assert.equal(await tv.evaluate(() => window.micCalls), 0)
  assert.equal(commands.length, 2)
  assert.equal(commands[1].cancel, true)
  assert.ok(commands.every((body) => JSON.stringify(body).length < 512))
  assert.equal(await tv.evaluate(() => localStorage.getItem('pjevo.partyAdvance') || '0'), '0')

  const switchOutput = (headset) => phone.evaluate((value) => {
    window.headset = value
    navigator.mediaDevices.dispatchEvent(new Event('devicechange'))
  }, headset)
  await switchOutput(true)
  await status.getByText(/The mic compares short tones/).waitFor()
  assert.equal(await panel.getByRole('button', { name: 'Undo' }).count(), 0)
  await switchOutput(false)
  await status.getByText('This device · +120 ms').waitFor()
  assert.equal(await phone.evaluate(() => window.micCalls), 2)
  await panel.getByRole('button', { name: 'Undo' }).click()
  assert.equal(await advance(), before)

  // Only the phone's own chirps are routed this time.
  await check.click()
  await status.getByText(/Could not hear both/).waitFor({ timeout: 10000 })
  await released()
  assert.equal(await advance(), before)
  await check.click()
  await status.getByText(/Listening for/).waitFor()
  const done = phone.waitForResponse(r => r.url().endsWith('/api/party') &&
    r.request().postDataJSON().action === 'soundCheck' && r.request().postDataJSON().cancel)
  await panel.getByRole('button', { name: 'Cancel' }).click()
  assert.equal((await done).status(), 200)
  await released()
  assert.equal(await advance(), before)
  await phone.evaluate(() => window.fakeContext.close())
  phone.off('request', record)
  console.log('Acoustic check passed, simulated +120 ms, denial, undo, missing TV and cancel')
}
