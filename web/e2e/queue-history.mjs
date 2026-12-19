// [BUNDLE=/path/to/build] node e2e/queue-history.mjs
// The app and every API response are served from fixtures. No live library access.
import { chromium, webkit } from 'playwright'
import assert from 'node:assert/strict'
import path from 'node:path'
const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53296'
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
function audio() {
  const n = 480000,
    b = Buffer.alloc(44 + 2 * n)
  b.write('RIFF', 0)
  b.writeUInt32LE(36 + 2 * n, 4)
  b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(8000, 24)
  b.writeUInt32LE(16000, 28)
  b.writeUInt16LE(2, 32)
  b.writeUInt16LE(16, 34)
  b.write('data', 36)
  b.writeUInt32LE(n * 2, 40)
  return b
}
function song(i) {
  return {
    id: 'id' + i,
    title: 'Fixture ' + i,
    artist: 'Sample Artist',
    album: 'Test Album',
    externalId: 'ex' + String(i).padStart(9, '0'),
    cover: null,
    duration: 60,
    createdAt: 1000,
    playedAt: null,
    plays: 0,
    liked: false,
    hasLyrics: false,
    hasStems: false,
    status: 'ready',
    stage: 'Ready',
    error: null,
  }
}
const clip = audio()
async function run(browser, engine, width, height, embedded) {
  const mobile = width < 500
  const page = await browser.newPage({
    viewport: { width, height },
    isMobile: mobile,
    hasTouch: mobile,
    serviceWorkers: 'block',
  })
  page.setDefaultTimeout(10000)
  const report = { engine, width, embedded }
  const songs = Array.from({ length: 31 }, (_, i) => song(i))
  const seed = songs.slice(1, 20).map((s) => s.id)
  const writes = [],
    errors = [],
    unexpected = [],
    events = []
  let phase = 'open'
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => {
    if (/Encountered two children/.test(m.text())) errors.push('duplicate keys')
  })
  await page.route('**/*', async (r) => {
    const req = r.request(),
      url = new URL(req.url()),
      p = url.pathname
    const reply = (json) => r.fulfill({ json }).catch(() => {})
    if (url.origin !== origin) return r.abort()
    if (url.protocol === 'blob:') return r.continue()
    if (req.method() !== 'GET') {
      writes.push(p)
      if (p === '/api/queue/events') {
        events.push(req.postDataJSON())
        return reply({ ok: true })
      }
      if (/^\/api\/songs\/id\d+\/played$/.test(p)) {
        const record = songs.find((s) => s.id === p.split('/')[3])
        record.plays++
        record.playedAt = Date.now()
        return reply({ ok: true })
      }
      unexpected.push(p)
      return r.abort()
    }
    if (req.isNavigationRequest()) return r.fulfill({ path: path.join(root, 'index.html') })
    if (p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
      return r.fulfill({ path: path.join(root, p.slice(1)) })
    if (p === '/api/health') return reply({ offline: true })
    if (p === '/api/songs') {
      // Local history must survive a slow catalog and absent server play stats.
      if (phase === 'reload' || phase === 'stale') {
        await delay(220)
        const catalog = phase === 'stale' ? songs.filter((s) => s.id !== 'id6') : songs
        return reply(catalog.map((s) => ({ ...s, playedAt: null, plays: 0 })))
      }
      return reply(songs)
    }
    if (/^\/api\/songs\/id\d+$/.test(p)) {
      const record = songs.find((s) => s.id === p.split('/')[3])
      const lyrics = embedded && record === songs[0] ? [{ start: 0, end: 60, text: 'Verse' }] : []
      return reply({ ...record, audio: { original: '/clip.wav' }, lyrics })
    }
    if (p === '/clip.wav') return r.fulfill({ contentType: 'audio/wav', body: clip })
    if (p === '/api/repairs' || p === '/api/search') return reply([])
    if (p === '/api/suggestions')
      return reply({
        items: songs.slice(20, 28).map((s) => ({ ...s, source: 'library' })),
        source: 'library',
        nextCursor: null,
        hasMore: false,
      })
    unexpected.push(p)
    return r.abort()
  })
  await page.addInitScript((queue) => {
    // Keep silent fixtures out of the system media session. Media keys
    // and audio-focus events have their own suite in media-controls.mjs.
    Object.defineProperty(navigator, 'mediaSession', { value: undefined })
    if (!sessionStorage.getItem('seed')) {
      sessionStorage.setItem('seed', '1')
      localStorage.setItem('pjevo.current', JSON.stringify('id0'))
      localStorage.setItem('pjevo.queue', JSON.stringify(queue))
    }
    const connect = AudioNode.prototype.connect
    AudioNode.prototype.connect = function (node, ...rest) {
      if (node === this.context.destination) {
        const quiet = this.context.createGain()
        quiet.gain.value = 0
        connect.call(this, quiet)
        connect.call(quiet, node)
        return node
      }
      return connect.call(this, node, ...rest)
    }
  }, seed)
  const $ = (sel) => page.locator(sel)
  const panel = $('.sq-items'),
    current = $('.sq-now'),
    past = $('.sq-past')
  const by = (n) => page.getByRole('button', { name: n, exact: true }).first()
  const sing = $('.songQueue button[aria-label^="Sing again Fixture "]')
  // The mobile tray can still be sliding into view after reload. Measure
  // the row against its scroll container in the same frame.
  const rowTop = (row) =>
    row.evaluate(
      (el) => el.getBoundingClientRect().top - el.closest('.sq-items').getBoundingClientRect().top,
    )
  const history = () =>
    sing.evaluateAll((els) =>
      els.map((e) => Number(e.getAttribute('aria-label').match(/Fixture (\d+)/)[1])),
    )
  const queued = () =>
    $('.sq-up b').evaluateAll((els) => els.map((e) => 'id' + e.textContent.split(' ')[1]))
  const state = () =>
    page.evaluate(() =>
      Object.fromEntries(
        Object.keys(localStorage)
          .filter(
            (k) => k.startsWith('pjevo.') && /current|queue|history|previous|past/.test(k),
          )
          .map((k) => [k, JSON.parse(localStorage[k])]),
      ),
    )
  const metrics = () =>
    panel.evaluate((el) => {
      const root = el.getBoundingClientRect()
      const now = el.querySelector('.sq-now')?.getBoundingClientRect()
      const last = Array.from(el.querySelectorAll('.sq-past')).at(-1)?.getBoundingClientRect()
      return {
        top: el.scrollTop,
        tab: el.dataset.tab,
        height: el.clientHeight,
        current: now && Math.round(now.top - root.top),
        bottom: now && Math.round(now.bottom - root.top),
        pastBottom: last && Math.round(last.bottom - root.top),
        overflow: el.scrollWidth - el.clientWidth,
      }
    })
  const checkCurrent = async (i, inHistory = false) => {
    await current.filter({ has: page.getByText('Fixture ' + i, { exact: true }) }).waitFor()
    const m = await metrics()
    assert.ok(
      m.current >= -1 && m.bottom <= m.height + 1,
      'current song outside scroll view ' + JSON.stringify(m),
    )
    assert.ok(m.overflow <= 1, 'horizontal overflow')
    if (!inHistory && i === 9) {
      report.initial = m
      assert.ok(m.top > 0, 'past not above current')
      assert.ok(m.pastBottom <= m.current + 1, 'past not before current')
    }
  }
  const open = async () => {
    await $('.cp-queue:visible').first().click()
    await current.waitFor()
    await delay(280)
  }
  const checkStageQueue = async () => {
    const body = await $('.cp-stage .cp-body').boundingBox()
    const lyrics = await $('.cp-lyrics').boundingBox()
    const tray = await $('.cp-queue-tray').boundingBox()
    assert.ok(lyrics.width > 0 && lyrics.height > 0 && tray.width > 0 && tray.height > 0)
    assert.ok(tray.x >= body.x - 1 && tray.x + tray.width <= body.x + body.width + 1)
    assert.ok(tray.y >= body.y - 1 && tray.y + tray.height <= body.y + body.height + 1)
    if (mobile) {
      assert.ok(tray.y >= lyrics.y + lyrics.height - 1, 'queue should sit below the lyrics')
    } else {
      assert.ok(tray.x >= lyrics.x + lyrics.width - 1, 'queue should sit right of the lyrics')
      assert.ok(tray.width <= 520, 'queue exceeded its desktop width limit')
    }
  }
  const close = async () => {
    await by('Close queue').click()
    await panel.waitFor({ state: 'hidden' })
  }
  const reloadQueue = async () => {
    const url = new URL(page.url())
    assert.equal(url.searchParams.get('queue'), 'up')
    assert.equal(url.pathname.startsWith('/sing/'), embedded)
    await page.reload()
    await $(embedded ? '.cp-stage .cp-play:enabled' : '.cp-mini .cp-play:enabled').waitFor()
    await $(embedded ? '.sq-stage .sq-now' : '.sq-bottom .sq-now').waitFor()
    assert.equal(page.url(), url.href)
    assert.equal(await $('.sq-tabs button').first().getAttribute('aria-pressed'), 'true')
  }
  const tab = async (index) => {
    await $('.sq-tabs button').nth(index).click()
    await delay(80)
    if (index === 0) await current.waitFor()
    else {
      assert.equal(await past.count(), 0)
      assert.equal(await sing.count(), 0)
    }
  }
  const scrollUp = async () => {
    await panel.evaluate((el) => (el.scrollTop = 0))
    await delay(110)
    assert.equal((await metrics()).top, 0)
    const first = await sing.first().boundingBox(),
      box = await panel.boundingBox()
    assert.ok(first && first.y >= box.y - 1 && first.y + first.height <= box.y + box.height + 1)
  }
  try {
    await page.goto(origin)
    await by('Open karaoke player').waitFor()
    if (embedded) await by('Open karaoke player').click()
    await $('.cp-play:enabled').waitFor()
    await open()
    if (embedded) {
      phase = 'singing queue placement'
      await checkStageQueue()
      if (!mobile) {
        await page.setViewportSize({ width: 1920, height })
        await checkStageQueue()
        await page.setViewportSize({ width, height })
      }
    }
    assert.equal(await sing.count(), 0)
    assert.deepEqual(await queued(), seed)
    await close()
    phase = 'advance'
    const started = (i) =>
      page.waitForFunction(
        (i) => JSON.parse(localStorage.getItem('pjevo.started')) === 'id' + i,
        i,
      )
    if (embedded) {
      await by('Play').click()
      await started(0)
    }
    for (let i = 1; i <= 9; i++) {
      await by('Next song').click()
      await started(i)
      await page.waitForFunction(
        (i) => JSON.parse(localStorage.getItem('pjevo.current')) === 'id' + i,
        i,
      )
      await by('Pause').waitFor()
    }
    await open()
    phase = 'initial history'
    const initial = await history()
    report.order = initial
    assert.deepEqual(initial, [0, 1, 2, 3, 4, 5, 6, 7, 8].slice(embedded ? 0 : 1))
    assert.deepEqual(
      (await state())['pjevo.history'],
      initial.map((i) => 'id' + i),
    )
    await checkCurrent(9)
    assert.deepEqual(await queued(), seed.slice(9))
    phase = 'tabs'
    await scrollUp()
    await tab(1)
    await tab(2)
    await tab(0)
    assert.deepEqual(await history(), initial)
    report.afterTabs = (await metrics()).top
    phase = 'closing'
    await close()
    await open()
    assert.deepEqual(await history(), initial)
    await checkCurrent(9)
    phase = 'add past'
    await scrollUp()
    await by('Repeat Fixture 3 at end of queue').click()
    await $('.sq-up')
      .filter({ has: page.getByText('Fixture 3', { exact: true }) })
      .waitFor()
    await delay(90)
    const next = [...seed.slice(9), 'id3']
    assert.deepEqual(await queued(), next)
    assert.ok(await by('Up next Fixture 3, queue position 11').isDisabled())
    assert.equal((await state())['pjevo.current'], 'id9')
    assert.deepEqual((await state())['pjevo.queue'], next)
    phase = 'replay'
    await by('Sing again Fixture 1').click()
    await started(1)
    await current.filter({ has: page.getByText('Fixture 1', { exact: true }) }).waitFor()
    await by('Pause').waitFor()
    await delay(310)
    assert.deepEqual(await queued(), next)
    const returned = await history()
    report.onReplay = await metrics()
    report.replayed = returned
    assert.deepEqual(returned, [...initial.filter((i) => i !== 1), 9])
    const timeline = [...initial, 9].map((n) => 'id' + n)
    assert.deepEqual((await state())['pjevo.history'], timeline)
    assert.equal(await $('.sq-history .sq-now').count(), 1)
    assert.equal(await current.count(), 1)
    assert.equal((await state())['pjevo.current'], 'id1')
    assert.deepEqual((await state())['pjevo.queue'], next)
    assert.equal(events.at(-1).action, 'play')
    assert.equal(events.at(-1).songId, 'id1')
    assert.deepEqual(events.at(-1).queue, next)
    phase = 'reload'
    await reloadQueue()
    await checkCurrent(1)
    assert.deepEqual(await history(), returned)
    assert.deepEqual(await queued(), next)
    assert.equal((await state())['pjevo.current'], 'id1')
    phase = 'switch back and forth in place'
    for (const i of [9, 1, 9, 1]) {
      await by('Sing again Fixture ' + i).click()
      await started(i)
      await checkCurrent(i, true)
      assert.deepEqual(await queued(), next)
      assert.deepEqual((await state())['pjevo.history'], timeline)
      assert.equal(await current.count(), 1)
    }
    await by('Next song').click()
    await started(2)
    if (await by('Previous or restart').isVisible()) {
      await by('Previous or restart').click()
      await started(1)
    }
    assert.deepEqual(await queued(), next)
    assert.deepEqual((await state())['pjevo.history'], timeline)
    phase = 'stale'
    const remaining = await history()
    assert.ok(remaining.includes(6))
    const expectedQueue = await queued()
    await reloadQueue()
    assert.deepEqual(
      await history(),
      remaining.filter((i) => i !== 6),
    )
    assert.deepEqual(await queued(), expectedQueue)
    phase = 'long history'
    const long = Array.from({ length: 121 }, (_, i) => i % 25)
    await page.evaluate(
      (rows) => {
        localStorage.removeItem('pjevo.historyIndex')
        localStorage.setItem('pjevo.history', JSON.stringify(rows.map((i) => 'id' + i)))
      },
      long,
    )
    await reloadQueue()
    assert.deepEqual(await history(), long.slice(-50))
    for (const [before, total] of [
      [50, 100],
      [100, 121],
    ]) {
      await scrollUp()
      const top = await rowTop(sing.first())
      await by('Show earlier songs').click()
      await delay(110)
      assert.deepEqual(await history(), long.slice(-total))
      const restored = await rowTop(sing.nth(total - before))
      assert.ok(
        Math.abs(restored - top) <= 1,
        'earlier song page changed scroll anchor by ' + (restored - top),
      )
    }
    assert.equal(await by('Show earlier songs').count(), 0)
    assert.deepEqual(await queued(), expectedQueue)
    report.long = await sing.count()
    phase = 'older repeated occurrence'
    const activeId = (await state())['pjevo.current']
    await sing.nth(4).click()
    await started(4)
    await reloadQueue()
    assert.equal((await state())['pjevo.historyIndex'], 4)
    assert.deepEqual((await state())['pjevo.history'], [...long.map((i) => 'id' + i), activeId])
    await checkCurrent(4, true)
    assert.deepEqual(await queued(), expectedQueue)
    {
      phase = 'migrate'
      for (const [i, s] of songs.entries()) s.playedAt = i < 5 ? 5000 + i : null
      await page.evaluate(() => {
        localStorage.removeItem('pjevo.started')
        localStorage.removeItem('pjevo.history')
        localStorage.removeItem('pjevo.historyIndex')
        localStorage.setItem('pjevo.current', JSON.stringify('id4'))
        localStorage.setItem('pjevo.queue', JSON.stringify(['id10', 'id11']))
      })
      // Older installs had no tab-local checkpoint. Simulate a fresh visit
      // with the migrated song selected, not a reload of the prior recording.
      await page.goto(origin + (embedded ? '/sing/id4' : '/') + '?queue=up')
      await current.filter({ has: page.getByText('Fixture 4', { exact: true }) }).waitFor()
      assert.deepEqual(await history(), [0, 1, 2, 3])
      phase = 'migrate second reload'
      await reloadQueue()
      await by('Next song').click()
      await started(10)
      await current.filter({ has: page.getByText('Fixture 10', { exact: true }) }).waitFor()
      report.migrated = await history()
      assert.deepEqual(report.migrated, [0, 1, 2, 3, 4])
      phase = 'replay a queued song'
      await by('Repeat Fixture 3 at end of queue').click()
      await by('Sing again Fixture 3').click()
      await started(3)
      await delay(240)
      assert.deepEqual(await queued(), ['id11', 'id3'])
      assert.deepEqual(await history(), [0, 1, 2, 4, 10])
      await by('Clear queue').click()
      await delay(200)
      assert.deepEqual(await queued(), [])
      assert.deepEqual(await history(), [0, 1, 2, 4, 10])
    }
    assert.deepEqual(errors, [])
    assert.deepEqual(unexpected, [])
    console.log(JSON.stringify({ ...report, pass: true, mockedWrites: writes.length }))
  } catch (error) {
    process.exitCode = 1
    console.log(
      JSON.stringify({
        ...report,
        phase,
        error: error.message.slice(0, 320),
        state: await state().catch(() => null),
        position: await metrics().catch(() => null),
        errors,
        unexpected,
        writes: writes.length,
      }),
    )
  } finally {
    await page.close()
  }
}
// Keep one active audio session. Some platforms pause another browser's
// player when a new tab starts playing, even with synthetic silent clips.
for (const engine of [chromium, webkit]) {
  if (process.env.ENGINE && engine.name() !== process.env.ENGINE) continue
  const browser = await engine.launch({
    headless: true,
    args: engine === chromium ? ['--mute-audio'] : [],
  })
  try {
    const mobile = engine === webkit
    for (const embedded of [true, false]) {
      await run(browser, engine.name(), mobile ? 390 : 1280, mobile ? 820 : 842, embedded)
    }
  } finally {
    await browser.close()
  }
}
