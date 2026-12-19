// Run from the repository root with a built server and web/dist.
// Always launch our own offline server with temporary media and database.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
const { chromium } = await import(process.env.PLAYWRIGHT || 'playwright')
const root = process.env.PJEVO_TEST_ROOT || process.cwd()
const executable = resolve(process.env.PJEVO_TEST_BINARY || 'server/target/debug/pjevo')
const fixture = mkdtempSync(join(tmpdir(), 'pjevo-accounts-'))
const [song, second] = ['a'.repeat(32), 'b'.repeat(32)]
const wav = Buffer.alloc(44 + 8000 * 30, 128)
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
for (const id of [song, second]) {
  const dir = join(fixture, 'songs', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'track.wav'), wav)
  writeFileSync(
    join(dir, 'song.json'),
    JSON.stringify({
      id,
      title: id === song ? 'First' : 'Second',
      artist: 'Test',
      duration: 30,
      audio: { original: '/media/' + id + '/track.wav' },
      lyrics: [
        { text: 'One', start: 3, end: 7 },
        { text: 'Two', start: 11, end: 13 },
      ],
    }),
  )
}
let child, browser
async function start(port = '0', reviewer = '') {
  child = spawn(executable, [], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PORT: port,
      PJEVO_REVIEWER_ID: reviewer,
      PJEVO_ALLOW_SELF_REVIEW: reviewer ? '1' : '0',
      PJEVO_OFFLINE: '1',
      PJEVO_TRANSCRIBE: '0',
      PJEVO_ACCOUNTS: '1',
      PJEVO_DATA: fixture,
    },
  })
  return await new Promise((ok, fail) => {
    let output = ''
    child.stderr.on('data', (data) => {
      output += data
      const match = output.match(/http:\/\/127\.0\.0\.1:(\d+)/)
      if (match) ok('http://localhost:' + match[1])
    })
    child.on('error', fail)
    child.on('exit', () => fail(new Error(output)))
  })
}
try {
  const url = await start()
  browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
  // Use a real HTTP cache. Request interception disables it, and fetch sees
  // the reconstructed 206 even when only a 304 crossed the network.
  const replay = await browser.newPage()
  replay.setDefaultTimeout(7500)
  const network = await replay.context().newCDPSession(replay)
  const ranges = new Set()
  const statuses = []
  await network.send('Network.enable')
  network.on('Network.requestWillBeSent', ({ requestId, request }) => {
    if (
      request.url === url + '/media/' + song + '/track.wav' &&
      new Headers(request.headers).get('Range') === 'bytes=0-8191'
    )
      ranges.add(requestId)
  })
  network.on('Network.responseReceivedExtraInfo', ({ requestId, statusCode }) => {
    if (ranges.has(requestId)) statuses.push(statusCode)
  })
  await replay.goto(url + '/sing/' + song)
  for (const [action, id] of [
    ['Play', song],
    ['Next song', second],
    ['Previous or restart', song],
  ]) {
    const opening = replay.waitForResponse(
      (r) => r.url() === url + '/media/' + id + '/track.wav' && r.ok(),
    )
    await replay.getByRole('button', { name: action, exact: true }).click()
    await opening
    await replay.waitForURL('**/sing/' + id + '*')
    await replay.locator('.cp-play[aria-label="Pause"]').waitFor()
  }
  assert.deepEqual(statuses, [206, 304])
  await replay.close()
  console.log('Next and Previous revalidate cached audio with a new play grant')
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } })
  page.setDefaultTimeout(7500)
  const errors = []
  page.on('pageerror', (err) => errors.push(err.message))
  page.on('response', async (r) => {
    if (r.status() >= 400 && r.url().startsWith(url + '/api'))
      console.warn(r.url(), r.status(), (await r.text().catch(() => '')).slice(0, 200))
  })
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
  const button = (name) => page.getByRole('button', { name, exact: typeof name === 'string' })
  const open = () => button(/^Account and credits/).click()
  const profile = async () => (await page.request.get(url + '/api/account')).json()
  const account = async () => (await profile()).balance
  // Existing local installs have numeric loopback bookmarks. Follow the
  // redirect to the localhost passkey origin, including the original path.
  await page.goto(url.replace('localhost', '127.0.0.1') + '/songs')
  await page.waitForURL(url + '/songs')
  await button(/Account and credits, 5/).waitFor()
  const crossSite = {
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Site': 'cross-site',
  }
  for (const path of ['/api/health', '/api/songs', '/media/' + song + '/track.wav']) {
    assert.equal((await page.request.get(url + path, { headers: crossSite })).status(), 403)
  }
  assert.equal(
    (await page.request.post(url + '/api/account/session', { headers: crossSite })).status(),
    403,
  )
  const guest = await profile()
  assert.equal(guest.registered, false)
  assert.equal((await page.request.get(url + '/media/' + song + '/track.wav')).status(), 403)
  const api = (path, data, method = 'POST', owner = guest.id) =>
    page.request.fetch(url + '/api/' + path, {
      method,
      headers: { 'X-Pjevo-Account': owner },
      data,
    })
  assert.equal((await api('songs/' + song, { liked: true }, 'PATCH')).status(), 200)
  const saved = await (await api('requests', { externalId: 'private-test', title: 'Guest request' })).json()
  await page.goto(url + '/requests')
  await page.getByRole('link', { name: 'Requests 1', exact: true }).waitFor()
  await page.getByRole('link', { name: 'Active 1', exact: true }).waitFor()
  await page.getByRole('link', { name: 'Completed 0', exact: true }).waitFor()
  await page.locator('main').getByText('Guest request', { exact: true }).waitFor()
  const visitor = await browser.newPage()
  await visitor.goto(url + '/requests/completed')
  await visitor.getByRole('link', { name: 'Active 0', exact: true }).waitFor()
  await visitor.getByRole('link', { name: 'Completed 0', exact: true }).waitFor()
  assert.equal((await visitor.request.get(url + '/api/songs/' + saved.id)).status(), 404)
  assert.equal((await visitor.request.get(url + '/api/songs/' + song)).status(), 200)
  assert.deepEqual(await (await visitor.request.get(url + '/api/requests')).json(), {
    songs: [], repairs: [],
  })
  const visitorId = (await (await visitor.request.get(url + '/api/account')).json()).id
  const denied = await visitor.request.post(url + '/api/songs/' + saved.id + '/cancel', {
    headers: { 'X-Pjevo-Account': visitorId },
    data: {},
  })
  assert.equal(denied.status(), 404)
  const submitted = await visitor.request.post(url + '/api/requests', {
    headers: { 'X-Pjevo-Account': visitorId },
    data: { externalId: 'visitor-only', title: 'Visitor request' },
  })
  const visitorSong = (await submitted.json()).id
  assert.deepEqual(await (await page.request.get(url + '/api/requests')).json(), {
    songs: [saved.id], repairs: [],
  })
  await visitor.close()
  console.log('Guests have separate request lists and counts while the playable library stays shared')
  const list = await (await api('playlists', { name: 'My playlist', songIds: [song] })).json()
  assert.equal(list.name, 'My playlist')
  await page.goto(url + '/sing/' + song)
  await button('Play').click()
  await button('Pause').waitFor()
  assert.equal((await account()).reserved, 1)
  await button('Pause').click()
  await open()
  await page.locator('.ac-wallet').waitFor()
  await page.waitForURL('**/sing/*?panel=account')
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 820 })
    const panel = await page.locator('.cp-body > .ac-panel').boundingBox()
    const singing = await page.locator('.cp-body > :first-child').boundingBox()
    assert.ok(
      panel &&
        singing &&
        (panel.x >= singing.x + singing.width || panel.y >= singing.y + singing.height),
    )
  }
  if (process.env.PREVIEW) await page.screenshot({ path: join(root, 'stage.png') })
  await button('Close account').click()
  await button('Play').click()
  await button('Pause').waitFor()
  assert.equal((await account()).reserved, 1)
  const media = page.waitForResponse(
    (r) => r.url().includes('/media/' + second + '/track.wav') && r.ok(),
  )
  await button('Next song').click()
  await media
  await page.waitForURL('**/sing/' + second + '*')
  await button('Pause').waitFor()
  assert.equal((await account()).available, 4)
  await page.waitForTimeout(300)
  assert.equal((await profile()).ledger.filter((l) => l.reason === 'play released').length, 1)
  await page.waitForTimeout(2200)
  await page.reload()
  await button('Pause').waitFor()
  await page.waitForTimeout(9200)
  await page.mouse.move(640, 765)
  await button('Pause').click()
  assert.equal((await account()).reserved, 0)
  assert.equal((await profile()).ledger.filter((l) => l.reason === 'play spent').length, 1)
  console.log('Guest, protected audio, skip, reload and settlement passed')
  await page.goto(url + '/songs')
  await open()
  await page.locator('.ac-wallet').waitFor()
  if (process.env.PREVIEW) await page.screenshot({ path: join(root, 'panel.png') })
  await page.setViewportSize({ width: 390, height: 812 })
  if (process.env.PREVIEW) await page.screenshot({ path: join(root, 'small.png') })
  assert.equal(
    await page
      .locator('.ac-panel:popover-open')
      .evaluate((e) => e.scrollWidth <= e.clientWidth),
    true,
  )
  await page.setViewportSize({ width: 1280, height: 820 })
  await button('Create account with passkey').click()
  await page.locator('.ac-codes code').first().waitFor()
  const codes = await page.locator('.ac-codes code').allTextContents()
  assert.equal(codes.length, 6)
  await button('I’ve saved my codes').click()
  const member = await profile()
  assert.equal(member.id, guest.id)
  assert.equal(member.balance.available, 100)
  assert.equal(member.registered, true)
  await button('Profile').click()
  await page.getByLabel('Display name').fill('Singer 1')
  await button('Save profile').click()
  await button('Sign out').click()
  await button(/Account and credits, 5/).waitFor()
  const other = await profile()
  assert.notEqual(other.id, member.id)
  assert.equal((await api('songs/' + song, { liked: false }, 'PATCH')).status(), 401)
  assert.equal(
    (
      await api(
        'playlists/' + list.id,
        { revision: 1, name: 'Unauthorized' },
        'PATCH',
        other.id,
      )
    ).status(),
    404,
  )
  assert.equal((await (await page.request.get(url + '/api/playlists')).json()).length, 0)
  assert.equal(
    (await (await page.request.get(url + '/api/songs/' + song)).json()).liked,
    false,
  )
  await open()
  await button('Sign in with a passkey').click()
  await button(/Account and credits, 100/).waitFor()
  assert.equal((await profile()).id, member.id)
  assert.equal((await profile()).name, 'Singer 1')
  await page.evaluate((id) => localStorage.setItem('pjevo.queue', JSON.stringify([id])), song)
  await page.evaluate(() => localStorage.setItem('pjevo.level.0', '27'))
  await page.waitForTimeout(1700)
  assert.equal((await (await page.request.get(url + '/api/playlists')).json())[0].id, list.id)
  assert.equal((await (await page.request.get(url + '/api/songs/' + song)).json()).liked, true)
  console.log('Passkey upgrade, guest isolation and existing account sign-in passed')
  const client = await browser.newContext()
  const session = async () => (await client.request.post(url + '/api/account/session')).json()
  const recovery = async (id) =>
    client.request.post(url + '/api/account/recover', {
      headers: { 'X-Pjevo-Account': id },
      data: { code: codes[0] },
    })
  assert.equal((await recovery((await session()).id)).status(), 200)
  assert.equal((await recovery(member.id)).status(), 400)
  const device = await session()
  assert.equal(device.id, member.id)
  assert.equal(device.preferences.queue, JSON.stringify([song]))
  assert.equal(device.preferences['level.0'], '27')
  const stale = await client.request.post(url + '/api/account/preferences', {
    headers: { 'X-Pjevo-Account': device.id },
    data: { base: { queue: null }, values: { queue: '[]' } },
  })
  assert.equal((await stale.json()).conflicts.queue, JSON.stringify([song]))
  assert.equal(
    (await api('account/security', { action: 'revoke', id: device.session })).status(),
    200,
  )
  assert.equal((await client.request.get(url + '/api/account')).status(), 401)
  assert.equal((await api('account/review', { id: song, approve: true })).status(), 403)
  const exported = await (await page.request.get(url + '/api/account/export')).json()
  assert.equal(exported.playlists.length, 1)
  assert.equal((await api('account/security', { action: 'delete' })).status(), 200)
  assert.equal((await page.request.get(url + '/api/account')).status(), 401)
  console.log('Recovery, remote sign-out, role check, export and deletion passed')

  // Spend four guest credits before starting the final performance. Check
  // both a paused reload and the boundary where autoplay should stop.
  const finalGuest = await (await page.request.post(url + '/api/account/session')).json()
  const send = async (path, data) => {
    const result = await api(path, data, 'POST', finalGuest.id)
    assert.equal(result.status(), 200)
    return result.json()
  }
  for (let i = 0; i < 4; i++) {
    const id = crypto.randomUUID().replaceAll('-', '')
    await send('playback', { id, song, action: 'start' })
    await send('playback', { id, song, action: 'end', elapsed: 10000 })
  }
  await send('account/preferences', {
    base: { queue: null },
    values: { queue: JSON.stringify([second]) },
  })
  await page.goto(url + '/sing/' + song)
  await button(/Account and credits, 1/).waitFor()
  await button('Play').click()
  await button('Pause').waitFor()
  await page.waitForTimeout(11000)
  await page.mouse.move(640, 765)
  await button('Pause').click()
  assert.equal((await account()).available, 0)
  assert.equal((await account()).reserved, 0)
  await page.reload()
  await button('Play').click()
  await button('Pause').waitFor()
  await button('Next song').click()
  await page.getByText(/^No credits available/).waitFor()
  assert.equal(new URL(page.url()).pathname, '/sing/' + song)
  assert.equal(
    await page.evaluate(() => localStorage.getItem('pjevo.queue')),
    JSON.stringify([second]),
  )
  assert.equal((await profile()).ledger.filter((l) => l.reason === 'play spent').length, 5)
  assert.deepEqual(errors, [])
  console.log('Fifth play resumes for free, then the next song stays queued')

  await page.goto(url + '/songs')
  await open()
  await button('Create account with passkey').click()
  await page.locator('.ac-codes code').first().waitFor()
  await button('I’ve saved my codes').click()
  await send('songs/' + song + '/feedback', {
    rating: 'bad',
    reasons: ['lead_bleed'],
    position: 5.25,
    note: 'Compare this vocal',
  })
  const pending = (await profile()).reports[0]
  const previewURL = url + '/api/account/review/' + pending.id
  assert.equal((await page.request.get(previewURL)).status(), 403)
  await page.goto('about:blank')
  child.kill('SIGTERM')
  await once(child, 'exit')
  // Simulate a completed repair in this disposable fixture. Give it distinct
  // stems and timed lyrics, then leave a newer edit in the live song.
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(fixture, 'library.sqlite3'))
  const row = db.prepare('SELECT body FROM repairs WHERE song=?').get(song)
  const repair = JSON.parse(row.body)
  repair.job.status = 'applied'
  repair.job.previewAudio = repair.job.previewLyrics = true
  repair.proposal = structuredClone(repair.base)
  repair.proposal.lyrics[0].text = 'Corrected'
  for (const stem of ['instrumental', 'backing', 'lead']) {
    const file = 'repair-test-' + stem + '.wav'
    writeFileSync(join(fixture, 'songs', song, file), wav)
    repair.proposal.audio[stem] = '/media/' + song + '/' + file
  }
  db.prepare("UPDATE repairs SET body=?, status='applied' WHERE song=?").run(
    JSON.stringify(repair),
    song,
  )
  db.prepare(
    "UPDATE songs SET body=json_set(body,'$.lyrics[0].text','Later edit') WHERE id=?",
  ).run(song)
  db.close()
  assert.equal(await start(new URL(url).port, finalGuest.id), url)
  await page.goto(url + '/songs')
  await button('Account and credits, Unlimited credits').waitFor()
  const reviewer = await profile()
  assert.equal(reviewer.balance.unlimited, true)
  const overview = await (await page.request.get(url + '/api/requests')).json()
  assert.deepEqual(overview.requesters[visitorSong], [{ id: visitorId, name: 'Guest' }])
  assert.deepEqual(overview.repairs[0].requesters, [{ id: reviewer.id, name: reviewer.name }])
  await page.goto(url + '/requests')
  await page.getByRole('link', { name: 'Active 2', exact: true }).waitFor()
  await page.getByText('Requested by Guest #' + visitorId.slice(0, 8)).waitFor()
  await page.getByText('Unknown requester').waitFor()
  await button('Cancel request · Visitor request').click()
  await button('Cancel request').click()
  await page.getByRole('link', { name: 'Active 1', exact: true }).waitFor()
  assert.equal((await page.request.get(url + '/api/songs/' + visitorSong)).status(), 404)
  const remaining = await (await page.request.get(url + '/api/requests')).json()
  assert.ok(!remaining.songs.includes(visitorSong))
  assert.equal(remaining.requesters[visitorSong], undefined)
  await page.getByRole('link', { name: 'Completed 2', exact: true }).click()
  await page.getByText('Reported by ' + reviewer.name + ' #' + reviewer.id.slice(0, 8)).waitFor()
  await page.goto(url + '/sing/' + second)
  await button('Play').click()
  await button('Pause').waitFor()
  assert.equal((await account()).reserved, 0)
  const header = { headers: { 'X-Pjevo-Review': pending.id } }
  const backing = url + repair.proposal.audio.backing
  const stranger = await browser.newContext()
  await stranger.request.post(url + '/api/account/session')
  assert.equal((await stranger.request.get(previewURL)).status(), 403)
  assert.equal((await stranger.request.get(backing, header)).status(), 403)
  assert.equal(
    (await page.request.get(url + '/media/' + second + '/track.wav', header)).status(),
    404,
  )
  assert.equal((await page.request.get(backing)).status(), 404)
  await open()
  await button('Review reports').click()
  await button(/^Play at 0:05/).click()
  await button('Play').waitFor()
  assert.equal(new URL(page.url()).pathname, '/sing/' + second)
  const progress = page.getByRole('slider', { name: 'Preview position' })
  await page.waitForFunction(
    () => Number(document.querySelector('.ac-audition input')?.value) > 5.3,
  )
  await button('Pause preview').click()
  const time = Number(await progress.inputValue())
  assert.ok(time >= 5.25 && time < 7)
  await page.locator('.ac-line').getByText('One').waitFor()
  const fixedMedia = page.waitForResponse((r) => r.url() === backing && r.ok())
  await button('Fixed').click()
  await page.locator('.ac-line').getByText('Corrected').waitFor()
  assert.equal(Number(await progress.inputValue()), time)
  await button('Play preview').click()
  await fixedMedia
  await page.waitForFunction(
    (t) => Number(document.querySelector('.ac-audition input').value) > t + 0.1,
    time,
  )
  await button('Original').click()
  await button('Replay from report').click()
  await page.locator('.ac-line').getByText('One').waitFor()
  assert.deepEqual((await profile()).ledger, reviewer.ledger)
  assert.equal((await account()).reserved, 0)
  if (process.env.PREVIEW)
    await page.locator('.ac-singing').screenshot({ path: join(root, 'review.png') })
  await button('Approve').click()
  await page.getByText('No reports yet').waitFor()
  assert.equal((await account()).earned, 2)
  assert.equal((await page.request.get(backing, header)).status(), 404)
  assert.equal((await page.request.get(previewURL)).status(), 404)
  assert.deepEqual(errors, [])
  console.log(
    'Reviewer preview, protected A/B media, timestamp, unlimited credits and approval passed',
  )
} finally {
  await browser?.close()
  if (child?.exitCode === null && child.pid) {
    child.kill('SIGTERM')
    await once(child, 'exit')
  }
  rmSync(fixture, { recursive: true, force: true })
}
