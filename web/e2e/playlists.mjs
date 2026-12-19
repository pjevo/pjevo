// [BUNDLE=/path/to/build] [PJEVO_BIN=/path/to/pjevo] node e2e/playlists.mjs
// Test the real HTTP and SQLite implementation in a separate offline library.
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const base = path.resolve(import.meta.dirname, '..')
const bundle = path.resolve(process.env.BUNDLE || path.join(base, 'dist'))
const binary = path.resolve(
  process.env.PJEVO_BIN || path.join(base, '../server/target/debug/pjevo'),
)
const dir = await mkdtemp(path.join(os.tmpdir(), 'pjevo-playlists-'))
let server

async function start() {
  await mkdir(path.join(dir, 'web'))
  await symlink(bundle, path.join(dir, 'web/dist'))
  const audio = Buffer.alloc(44 + 16000 * 45)
  audio.write('RIFF')
  audio.writeUInt32LE(audio.length - 8, 4)
  audio.write('WAVEfmt ', 8)
  for (const [at, n] of [
    [16, 16],
    [24, 8000],
    [28, 16000],
    [40, audio.length - 44],
  ])
    audio.writeUInt32LE(n, at)
  for (const [at, n] of [
    [20, 1],
    [22, 1],
    [32, 2],
    [34, 16],
  ])
    audio.writeUInt16LE(n, at)
  audio.write('data', 36)
  for (const id of ['Dawn', 'Harbor', 'Dream', 'River']) {
    const folder = path.join(dir, 'data/songs', id)
    await mkdir(folder, { recursive: true })
    await writeFile(
      path.join(folder, 'song.json'),
      JSON.stringify({
        id,
        title: id,
        artist: 'The Testers',
        duration: 45,
        lyrics: id === 'River' ? [] : [{ start: 1, end: 30, text: 'The first line' }],
        lyricsDraft: id === 'Dream',
        audio: { original: '/media/' + id + '/original.wav' },
      }),
    )
    await writeFile(path.join(folder, 'original.wav'), audio)
  }
  server = spawn(binary, [], {
    cwd: dir,
    env: { ...process.env, PJEVO_DATA: path.join(dir, 'data'), PORT: '0', PJEVO_OFFLINE: '1' },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let log = ''
  for await (const chunk of server.stderr.iterator({ destroyOnReturn: false })) {
    log += chunk
    const origin = log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
    if (origin) {
      server.stderr.resume()
      return origin
    }
  }
  throw new Error(log)
}

async function test(browser, origin, width) {
  const page = await browser.newPage({
    viewport: { width, height: 855 },
    hasTouch: width < 600,
    reducedMotion: 'reduce',
  })
  const errors = []
  page.setDefaultTimeout(5000)
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('response', (r) => {
    if (r.status() >= 400 && r.url().includes('/api/')) errors.push([r.status(), r.url()])
  })
  const button = (name, within = page) => within.getByRole('button', { name, exact: true })
  const menu = async () => {
    if (width < 861) await button('Open menu').click()
  }
  const dialog = page.getByRole('dialog')
  const rows = page.locator('main .songRow')
  const playlistLinks = page.locator('.sidebar a[href^="/playlists/"]')
  const shot = async (label) => {
    if (process.env.SHOTS)
      await page.screenshot({ path: path.join(process.env.SHOTS, label + '-' + width + '.png') })
  }
  const list = async () => await (await page.request.get(origin + '/api/playlists')).json()
  const check = async (ids) => {
    await page.locator('.pl-tracks[aria-busy="false"]').waitFor()
    assert.deepEqual((await list())[0].songIds, ids)
    assert.deepEqual(await rows.locator('strong').allTextContents(), ids)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
  }
  try {
    await page.goto(origin + '/playlists/crno-bijeli-svijet')
    await page.getByRole('heading', { name: 'This playlist is no longer available' }).waitFor()
    assert.deepEqual(await list(), [])
    assert.equal(await playlistLinks.count(), 0)
    await button('Browse songs').click()
    await button('Save to playlist · Dawn').waitFor()
    assert.equal(await rows.locator('.songMeta span').count(), 0)
    assert.equal(await rows.filter({ hasText: 'Dawn' }).locator('.songMeta').count(), 0)
    assert.deepEqual((await rows.locator('.songMeta').allTextContents()).sort(), [
      'Draft lyrics',
      'No lyrics',
    ])
    await menu()
    await button('Create playlist').click()
    await dialog.getByLabel('Playlist name').fill('Evening')
    await button('Create playlist', dialog).click()
    await page.waitForURL(/\/playlists\/[a-f0-9]{32}$/)
    const playlistUrl = page.url()
    await button('Browse songs').click()
    for (const id of ['Dawn', 'Harbor']) {
      await button('Save to playlist · ' + id).click()
      await button('Evening', dialog).click()
      await dialog.locator('[aria-pressed=true]').waitFor()
      await button('Close dialog').click()
    }
    await menu()
    assert.deepEqual(await playlistLinks.allTextContents(), ['Evening'])
    await page.getByRole('link', { name: 'Evening', exact: true }).click()
    await check(['Dawn', 'Harbor'])
    await button('Reorder Harbor, position 2 of 2').press('ArrowUp')
    await button('Reorder Harbor, position 1 of 2').waitFor()
    await check(['Harbor', 'Dawn'])
    const grip = button('Reorder Harbor, position 1 of 2')
    const box = await grip.boundingBox()
    const to = await button('Reorder Dawn, position 2 of 2').boundingBox()
    await page.mouse.move(box.x + 10, box.y + 10)
    await page.mouse.down()
    await page.mouse.move(to.x + 10, to.y + 10, { steps: 10 })
    await page.mouse.up()
    await button('Reorder Harbor, position 2 of 2').waitFor()
    await check(['Dawn', 'Harbor'])
    await button('Rename playlist').click()
    await dialog.getByLabel('Playlist name').fill('Night songs')
    await button('Save', dialog).click()
    await page.getByRole('heading', { name: 'Night songs' }).waitFor()
    await page.reload()
    await check(['Dawn', 'Harbor'])
    await shot('list')
    await button('Add to queue', page.locator('.pl-actions')).click()
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage['pjevo.queue'])), [
      'Dawn',
      'Harbor',
    ])
    await button('Play', page.locator('.pl-actions')).click()
    await page.waitForURL(/\/sing\/Dawn/)
    await button('Save to playlist').click()
    const dock = page.locator('#cp-playlist-dock')
    await dock.waitFor()
    assert.equal(await button('Night songs', dock).getAttribute('aria-pressed'), 'true')
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage['pjevo.queue'])), [
      'Harbor',
    ])
    await button('Night songs', dock).click()
    await dock.locator('[aria-pressed=false]').waitFor()
    assert.deepEqual((await list())[0].songIds, ['Harbor'])
    await button('Night songs', dock).click()
    await dock.locator('[aria-pressed=true]').waitFor()
    assert.deepEqual((await list())[0].songIds, ['Harbor', 'Dawn'])
    await shot('playing')
    await button('Close playlist picker').click()
    await page.goto(playlistUrl)
    await check(['Harbor', 'Dawn'])
    await button('Remove Harbor from playlist').click()
    await rows.filter({ hasText: 'Harbor' }).waitFor({ state: 'detached' })
    await check(['Dawn'])
    await button('Delete playlist').click()
    await button('Delete playlist', dialog).click()
    await page.waitForURL(origin + '/songs')
    assert.deepEqual(await list(), [])
    assert.equal(await playlistLinks.count(), 0)
    await button('Save to playlist · Dawn').waitFor()
    assert.equal(await rows.count(), 4)
    assert.deepEqual(errors, [])
    console.log(
      'Playlist lifecycle, exceptions, keyboard + pointer reorder, Sing and queue passed at',
      width,
    )
  } catch (e) {
    await shot('failed')
    console.log(page.url(), errors, (await page.locator('body').innerText()).slice(0, 600))
    throw e
  } finally {
    await page.close()
  }
}
try {
  const origin = await start()
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch({ headless: true })
    try {
      for (const width of [1280, 390]) await test(browser, origin, width)
    } finally {
      await browser.close()
    }
  }
} finally {
  if (server && server.exitCode === null) {
    const exited = once(server, 'exit')
    server.kill('SIGTERM')
    await exited
  }
  await rm(dir, { recursive: true, force: true })
}
