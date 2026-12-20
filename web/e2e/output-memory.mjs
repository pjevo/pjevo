import assert from 'node:assert/strict'

// Both TVs deliberately expose identical names and device IDs. The "default"
// alias shares a group with the real output, but groups rotate across reloads.
function mockOutputs() {
  const outputs = ['Built-in speaker', 'Bluetooth headset']
  const group = crypto.randomUUID()
  let selected = 0
  Object.defineProperty(navigator, 'mediaDevices', { value: new EventTarget() })
  navigator.mediaDevices.enumerateDevices = async () => {
    const devices = outputs.map((label, index) => ({
      kind: 'audiooutput', label, deviceId: 'private-sink-' + index, groupId: group + index,
    }))
    const active = devices[selected]
    return [{ ...active, deviceId: 'default', label: 'Default - ' + active.label }, ...devices]
  }
  window.switchDefault = (index) => {
    selected = index
    navigator.mediaDevices.dispatchEvent(new Event('devicechange'))
  }
  AudioContext.prototype.setSinkId = async function (id) {
    Object.defineProperty(this, 'sinkId', { value: id, configurable: true })
    this.dispatchEvent(new Event('sinkchange'))
  }
  navigator.mediaDevices.getUserMedia = () => {
    sessionStorage.setItem('test.micRequested', 'yes')
    throw new Error('Restoring calibration must not open the microphone')
  }
}

export async function testOutputMemory({ base, song, devices, reply, button, mockFullscreen }) {
  const phone = await devices({ width: 390, height: 844 })
  const tv = await devices({ width: 1280, height: 720 })
  const other = await devices({ width: 1280, height: 720 })
  const unexpected = []
  for (const page of [phone, tv, other]) {
    await page.addInitScript(mockOutputs)
    if (page !== phone) await page.addInitScript(mockFullscreen)
    page.on('request', (req) => {
      const body = req.postData() || ''
      if (/private-sink-|Built-in speaker|Bluetooth headset|soundCheck/.test(body)) unexpected.push(req.url())
    })
  }
  const menu = (p) => p.locator('.party-trigger').click()
  const timing = phone.getByRole('slider', { name: 'Sound timing', exact: true })
  const expectTiming = (value) => timing.and(phone.locator('input[value="' + value + '"]')).waitFor()
  const switchDefault = (page, index) => page.evaluate((i) => window.switchDefault(i), index)
  const connect = async (stage) => {
    await stage.goto(base + '/sing/' + song)
    await stage.evaluate(() => { window.allowFullscreen = true })
    await menu(stage)
    await stage.getByLabel('Device name').fill('TV')
    const announced = reply(stage, 'output')
    await button(stage, 'Start a party').click()
    await button(stage, 'Done').click()
    const { room } = await announced
    assert.match(room.stageOutput, /^[a-f0-9]{32}$/)
    await stage.waitForFunction(() => !!document.fullscreenElement)
    await phone.goto(base + '/#party=' + room.code)
    await button(phone, 'Join party').click()
    await phone.locator('.party-trigger[data-active]').waitFor()
    await menu(phone)
    return room.stageOutput
  }
  const end = async (stage) => {
    await button(phone, 'Done').click()
    await stage.keyboard.press('Escape')
    await menu(stage)
    await button(stage, 'End party').click()
    await button(stage, 'End for everyone').click()
    for (const p of [stage, phone]) await p.locator('.party-trigger:not([data-active])').waitFor()
  }
  const choose = async (id) => {
    await button(phone, 'Done').click()
    if (!await button(phone, 'Close mixer').isVisible()) await button(phone, 'Vocal mixer').click()
    await button(phone, 'Audio devices').click()
    await phone.locator('#dv-out').selectOption(id)
    await button(phone, 'Close audio devices').click()
    await menu(phone)
  }

  const original = await connect(tv)
  await expectTiming(0)
  await timing.fill('110')
  await switchDefault(phone, 1)
  await expectTiming(0)
  await timing.fill('-90')
  await switchDefault(phone, 0)
  await expectTiming(110)
  await choose('private-sink-1')
  await expectTiming(-90)
  await phone.reload()
  await phone.locator('.party-trigger[data-active]').waitFor()
  await menu(phone)
  await expectTiming(-90)

  await switchDefault(tv, 1)
  await expectTiming(0)
  await timing.fill('210')
  await switchDefault(tv, 0)
  await expectTiming(-90)
  await switchDefault(tv, 1)
  await expectTiming(210)
  await switchDefault(tv, 0)
  await expectTiming(-90)
  await choose('')
  await expectTiming(110)
  // Browsers that expose a single system route can reuse saved manual
  // profiles without asking the microphone to measure a second time.
  const profile = phone.getByLabel('Timing profile')
  await profile.selectOption('speaker')
  await expectTiming(0)
  await timing.fill('30')
  await profile.selectOption('bluetooth')
  await expectTiming(0)
  await timing.fill('-140')
  await profile.selectOption('speaker')
  await expectTiming(30)
  await profile.selectOption('bluetooth')
  await expectTiming(-140)
  await profile.selectOption('auto')
  await expectTiming(110)
  assert.equal(await tv.evaluate(() => !!document.fullscreenElement && window.fullscreenRequests), 1)
  await end(tv)

  assert.notEqual(await connect(other), original)
  await expectTiming(0)
  await timing.fill('-130')
  await end(other)
  assert.equal(await connect(tv), original)
  await expectTiming(110)
  await end(tv)
  for (const p of [phone, tv, other]) {
    assert.equal(await p.evaluate(() => sessionStorage.getItem('test.micRequested')), null)
    await p.context().close()
  }
  assert.deepEqual(unexpected, [])
  console.log('Per-output timing across routing changes, refresh, same-named TVs and new parties passed')
}
