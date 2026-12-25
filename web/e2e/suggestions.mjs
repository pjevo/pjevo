// The app and every API response are served from fixtures. No live library access.
import { chromium, webkit } from 'playwright'
import assert from 'node:assert/strict'
import path from 'node:path'
const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const sparse = !!process.env.SPARSE
const origin = 'http://127.0.0.1:53297'
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
function gate() {
  let release
  const wait = new Promise((resolve) => {
    release = resolve
  })
  return { wait, release }
}
function audio() {
  const n = 16000,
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
    externalId: 'ex-' + i,
    cover: null,
    duration: 2,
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
function result(source, first, count, nextCursor = null) {
  const items = Array.from({ length: count }, (_, i) => {
    const { id, title, artist, externalId, cover, duration } = song(first + i)
    return {
      source,
      title,
      artist,
      externalId,
      cover,
      duration,
      ...(source !== 'catalog' ? { id } : {}),
      ...(source === 'local' ? { count: 3 } : {}),
    }
  })
  return { items, source, nextCursor, hasMore: !!nextCursor }
}
async function run(browser, engine, width, height, embedded, tab) {
  const mobile = width < 500
  const page = await browser.newPage({
    viewport: { width, height },
    isMobile: mobile,
    hasTouch: mobile,
    serviceWorkers: 'block',
  })
  page.setDefaultTimeout(3600)
  const report = { engine, width, embedded, tab, sparse }
  const songs = Array.from({ length: 52 }, (_, i) => song(i)),
    seed = songs.slice(1, 9).map((s) => s.id)
  const writes = [],
    errors = [],
    unexpected = [],
    calls = []
  const second = gate(),
    slow = gate()
  let generation = 0,
    attempt = 0,
    phase = 'startup',
    saved
  const cursor = 'p2+/=id'
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => {
    if (/Encountered two children/.test(m.text())) errors.push('duplicate keys')
  })
  await page.route('**/*', async (r) => {
    const req = r.request(),
      url = new URL(req.url()),
      p = url.pathname,
      q = url.searchParams
    const reply = (json, status = 200) => r.fulfill({ json, status }).catch(() => {})
    if (url.origin !== origin) return r.abort()
    if (url.protocol === 'blob:') return r.continue()
    if (req.method() !== 'GET') {
      writes.push(p)
      if (p === '/api/requests') {
        const data = req.postDataJSON()
        saved = { ...song(101), status: 'processing', stage: 'Queued', progress: 5 }
        if (data.title !== saved.title) errors.push('unexpected request')
        songs.push(saved)
        return reply(saved)
      }
      if (p === '/api/queue/events') return reply({ ok: true })
      unexpected.push(p)
      return r.abort()
    }
    if (p === '/' || p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
      return r.fulfill({ path: path.join(root, p === '/' ? 'index.html' : p.slice(1)) })
    if (p === '/api/health') return reply({ offline: false })
    if (p === '/api/songs') return reply(songs)
    if (p === '/api/songs/id0')
      return reply({ ...songs[0], audio: { original: '/clip.wav' }, lyrics: [] })
    if (p === '/clip.wav') return r.fulfill({ contentType: 'audio/wav', body: audio() })
    if (p === '/api/repairs' || p === '/api/search') return reply([])
    if (p === '/api/suggestions') {
      const c = q.get('cursor')
      calls.push({ c, after: q.get('after'), exclude: q.get('exclude'), limit: q.get('limit') })
      if (!c) {
        generation++
        if (generation === 1) return reply(result('local', 10, 8, cursor))
        if (generation === 2) return reply(result('catalog', 201, 8, 'stale'))
        if (generation === 3) return reply(result('library', 40, 8, 'expired'))
        if (generation === 5) return reply({ ...result('library', 30, 4), catalogUnavailable: true })
        if (generation === 6) return reply(result('catalog', 201, 4))
        return sparse
          ? reply(result('library', 30, 1, 'tiny'))
          : reply(result('library', 30, 4))
      }
      if (c === cursor) {
        await second.wait
        return reply(result('catalog', 100, 6, 'p3'))
      }
      if (c === 'p3') {
        if (!attempt++) return reply({ error: 'Temporary fixture failure' }, 503)
        return reply(result('library', 30, 4))
      }
      if (c === 'stale') {
        await slow.wait
        return reply(result('catalog', 301, 8))
      }
      if (c === 'expired') return reply({ error: 'Expired cursor' }, 409)
      if (c === 'tiny') {
        const page = result('library', 30, 4, 'tiny')
        page.items.push({ ...page.items[0], id: 'alternate-id' })
        return reply(page)
      }
    }
    unexpected.push(p)
    return r.abort()
  })
  await page.addInitScript((queue) => {
    localStorage.setItem('pjevo.current', JSON.stringify('id0'))
    localStorage.setItem('pjevo.queue', JSON.stringify(queue))
  }, seed)
  const $ = (sel) => page.locator(sel)
  const panel = $('.sq-items'),
    rows = $('.sq-recs .sq-row')
  const button = (n) => page.getByRole('button', { name: n, exact: true }).first()
  const refresh = button('Refresh suggestions'),
    retry = button('Retry suggestions')
  const item = (i) =>
    $('.sq-recs .sq-row')
      .filter({ has: page.getByText('Fixture ' + i, { exact: true }) })
      .locator('.sq-add')
  const metrics = () =>
    panel.evaluate((el) => ({
      top: el.scrollTop,
      max: el.scrollHeight - el.clientHeight,
      tab: el.dataset.tab,
    }))
  const y = async (i) => Math.round((await item(i).boundingBox()).y)
  const near = async (i, n) =>
    assert.ok(
      Math.abs((await y(i)) - n) < 2,
      'Moved fixture ' + i + ' from ' + n + ' to ' + (await y(i)),
    )
  const tabTo = async (name) => {
    await $('.sq-tabs button')
      .nth(name === 'up' ? 0 : name === 'suggestions' ? 1 : 2)
      .click()
    await delay(65)
    assert.equal((await metrics()).tab, name)
  }
  const scroll = async (top = 1e5) => {
    await panel.evaluate((el, top) => (el.scrollTop = top), top)
    await delay(70)
  }
  const repeatScroll = async () => {
    await panel.evaluate((el) => {
      for (let i = 0; i < 15; i++) el.dispatchEvent(new Event('scroll'))
    })
    await delay(160)
  }
  const waitCalls = async (n) => {
    for (let i = 0; i < 40 && calls.length < n; i++) await delay(60)
    assert.equal(calls.length, n, 'suggestion requests expected ' + n)
  }
  const badge = async (i, text) => {
    await item(i).filter({ hasText: text }).waitFor()
    assert.ok(await item(i).isDisabled())
  }
  const stable = async (i) => {
    await item(i).evaluate((el) => el.scrollIntoView({ block: 'center' }))
    await delay(95)
    const was = await y(i)
    await item(i).click()
    await badge(i, i === 101 ? 'Requested' : 'Up next')
    await delay(150)
    await near(i, was)
    assert.equal((await metrics()).tab, tab)
  }
  const expectCalls = (seq) =>
    assert.deepEqual(
      calls.map((c) => c.c),
      seq,
    )
  try {
    await page.goto(origin)
    await button('Open karaoke player').waitFor()
    if (embedded) await button('Open karaoke player').click()
    await $('.cp-queue:visible').first().click()
    if (tab === 'suggestions') await tabTo(tab)
    await item(17).waitFor()
    phase = 'initial'
    assert.equal(await rows.count(), 8)
    await delay(200)
    expectCalls([null])
    assert.equal(calls[0].after, 'id8')
    assert.equal(calls[0].limit, '8')
    assert.equal((await metrics()).tab, tab)
    await stable(12)
    phase = 'scroll one'
    await scroll()
    await waitCalls(2)
    const old = await metrics(),
      last = await y(17)
    assert.ok(old.top > 0)
    await repeatScroll()
    expectCalls([null, cursor])
    second.release()
    await item(105).waitFor()
    await delay(180)
    assert.equal((await metrics()).tab, tab)
    assert.equal((await metrics()).top, old.top)
    await near(17, last)
    assert.equal(await rows.count(), 14)
    await badge(12, 'Up next')
    phase = 'request'
    await stable(101)
    await badge(12, 'Up next')
    phase = 'scroll two and retry'
    await scroll()
    await retry.waitFor()
    await repeatScroll()
    expectCalls([null, cursor, 'p3'])
    assert.equal(await rows.count(), 14)
    await badge(12, 'Up next')
    await badge(101, 'Requested')
    await retry.click()
    await item(33).waitFor()
    await delay(220)
    assert.equal(await rows.count(), 18)
    assert.equal((await metrics()).tab, tab)
    await badge(12, 'Up next')
    await badge(101, 'Requested')
    assert.ok(calls.slice(0, 4).every((c) => c.after === 'id8'))
    phase = 'terminal'
    await scroll()
    await repeatScroll()
    expectCalls([null, cursor, 'p3', 'p3'])
    assert.ok(!(await retry.isVisible()))
    assert.ok(!(await button('Load more suggestions').isVisible()))
    const end = await metrics()
    await tabTo(tab === 'up' ? 'suggestions' : 'up')
    assert.equal(await rows.count(), 18)
    await scroll(130)
    await tabTo('search')
    await tabTo(tab)
    assert.equal((await metrics()).top, end.top)
    await badge(12, 'Up next')
    await badge(101, 'Requested')
    expectCalls([null, cursor, 'p3', 'p3'])
    phase = 'ready'
    saved.status = 'ready'
    saved.progress = 100
    saved.stage = 'Ready'
    await badge(101, 'Up next')
    assert.equal((await metrics()).top, end.top)
    phase = 'refresh'
    await refresh.click()
    await item(201).waitFor()
    assert.equal(await rows.count(), 8)
    assert.equal(calls[4].after, 'id101')
    phase = 'cancel'
    await scroll()
    await waitCalls(6)
    assert.equal(calls[5].c, 'stale')
    await refresh.click()
    await item(40).waitFor()
    slow.release()
    await delay(360)
    assert.equal(await rows.count(), 8)
    assert.equal(await item(301).count(), 0)
    assert.equal((await metrics()).tab, tab)
    expectCalls([null, cursor, 'p3', 'p3', null, 'stale', null])
    phase = 'expired cursor'
    await stable(42)
    await button('Load more suggestions').evaluate((b) => {
      b.focus({ preventScroll: true })
      b.click()
    })
    await button('Refresh list').waitFor()
    await repeatScroll()
    expectCalls([null, cursor, 'p3', 'p3', null, 'stale', null, 'expired'])
    assert.equal(await rows.count(), 8)
    await badge(42, 'Up next')
    await button('Refresh list').click()
    await item(30).waitFor()
    await delay(240)
    assert.equal(await rows.count(), 4)
    assert.equal(calls[8].after, 'id42')
    assert.equal(calls[8].c, null)
    assert.equal((await metrics()).tab, tab)
    if (sparse) {
      assert.equal(calls[9]?.c, 'tiny')
      await scroll()
      await repeatScroll()
      assert.equal(await item(30).count(), 1)
      assert.ok(!(await button('Load more suggestions').isVisible()))
    }
    assert.equal(calls.length, sparse ? 10 : 9)
    phase = 'catalog unavailable'
    await refresh.click()
    const notice = page.getByText('Online suggestions are unavailable. Showing library songs only.')
    await notice.waitFor()
    assert.equal(await rows.count(), 4)
    await refresh.click()
    await item(201).waitFor()
    assert.ok(!(await notice.isVisible()))
    assert.deepEqual(errors, [])
    assert.deepEqual(unexpected, [])
    assert.equal(writes.filter((p) => p === '/api/requests').length, 1)
    assert.equal(writes.filter((p) => p === '/api/queue/events').length, 3)
    console.log(
      JSON.stringify({
        ...report,
        pass: true,
        requestCount: calls.length,
        mockedWrites: writes.length,
        scrollBefore: old.top,
        terminal: end.top,
      }),
    )
  } catch (error) {
    process.exitCode = 1
    console.log(
      JSON.stringify({
        ...report,
        phase,
        error: error.message.slice(0, 350),
        calls,
        rows: await rows.count(),
        position: await metrics().catch(() => null),
        errors,
        unexpected,
        writes,
        states: await page.locator('.sq-recs .sq-add').allTextContents(),
      }),
    )
  } finally {
    second.release()
    slow.release()
    await page.close()
  }
}
await Promise.all(
  [chromium, webkit].map(async (engine) => {
    if (process.env.ENGINE && engine.name() !== process.env.ENGINE) return
    const browser = await engine.launch({
      headless: true,
      args: engine === chromium ? ['--mute-audio'] : [],
    })
    try {
      await Promise.all(
        ['up', 'suggestions'].map(async (tab) => {
          const mobile = engine === webkit
          const embedded = (tab === 'up') === mobile
          await run(
            browser,
            engine.name(),
            mobile ? 390 : 1280,
            // Keep the second page outside the preload margin until this test scrolls.
            mobile ? 660 : embedded ? 550 : 650,
            embedded,
            tab,
          )
        }),
      )
    } finally {
      await browser.close()
    }
  }),
)
