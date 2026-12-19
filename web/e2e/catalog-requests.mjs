// [BUNDLE=/path/to/build] node e2e/catalog-requests.mjs
// All HTTP is intercepted, including the catalog, library and write endpoints.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53297'
const tracks = Array.from({ length: 22 }, (_, i) => ({
  externalId: 'fixture-' + i,
  title: 'Track ' + i,
  artist: 'Fixture',
  cover: null,
  duration: 180,
  ...(i === 10 && { viewCount: 6900000 }),
  ...(i === 8 && { viewCount: 6900000, countKind: 'views' }),
}))

async function run(browser, mobile) {
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 820 } : { width: 1280, height: 840 },
    isMobile: mobile,
    hasTouch: mobile,
    locale: 'en-US',
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  })
  const songs = [],
    posts = [],
    cancellations = [],
    errors = []
  let release
  const first = new Promise((resolve) => {
    release = resolve
  })
  page.setDefaultTimeout(6000)
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('dialog', (dialog) => {
    errors.push(dialog.message())
    return dialog.dismiss()
  })
  await page.route('**/*', async (route) => {
    const req = route.request()
    const { origin: host, pathname: p, searchParams } = new URL(req.url())
    if (host !== origin) return route.abort()
    const reply = (json) => route.fulfill({ json })
    if (req.method() === 'GET') {
      if (p === '/' || p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
        return route.fulfill({ path: path.join(root, p === '/' ? 'index.html' : p.slice(1)) })
      if (p === '/api/health') return reply({ offline: false, hosted: true, provider: { mode: 'service' } })
      if (p === '/api/repairs') return reply([])
      if (p === '/api/songs') return reply(songs)
      if (p === '/api/search') return reply(searchParams.get('q') === 'Queen' ? tracks : [])
      if (p === '/api/suggestions') return reply({ items: [], nextCursor: null })
    }
    if (req.method() === 'POST' && p === '/api/queue/events') return reply({ ok: true })
    if (req.method() === 'POST' && p.endsWith('/cancel')) {
      const index = songs.findIndex((s) => p === '/api/songs/' + s.id + '/cancel')
      const song = songs[index]
      cancellations.push(song?.id)
      if (song?.id === 'song9') {
        Object.assign(song, { stage: 'Retrieving audio', canCancel: false })
        return route.fulfill({ status: 409, json: { error: 'This request can no longer be canceled.' } })
      }
      if (!song?.canCancel) errors.push('Unexpected cancellation')
      else songs.splice(index, 1)
      return reply({})
    }
    if (req.method() === 'POST' && p === '/api/requests') {
      const body = req.postDataJSON()
      const i = tracks.findIndex((r) => body.externalId === r.externalId)
      posts.push(i)
      if (i < 0 || !body.acquire || 'url' in body || 'cover' in body) errors.push('Invalid request')
      if (i === 10) await first
      if (i === 11)
        return route.fulfill({ status: 503, json: { error: 'Fixture unavailable' } })
      const song = {
        ...tracks[i],
        id: 'song' + i,
        status: 'processing',
        stage: 'Queued',
        canCancel: i !== 10,
        canPrioritize: i === 12,
        etaSeconds: 30,
      }
      songs.push(song)
      return reply(song)
    }
    errors.push(req.method() + ' ' + p)
    return route.abort()
  })
  const button = (name) => page.getByRole('button', { name, exact: true })
  const row = (i) => page.locator('[data-video-id="' + tracks[i].externalId + '"]')
  const action = (i) => row(i).getByRole('button')
  const processing = (i) =>
    action(i)
      .filter({ hasText: /Processing|Queued/ })
      .waitFor()
  try {
    await page.goto(origin)
    if (mobile) await button('Open menu').click()
    await page.getByRole('link', { name: 'Explore', exact: true }).click()
    await button('Queen').click()
    await row(10).waitFor()
    assert.equal(await page.locator('.search input').getAttribute('placeholder'), 'Search songs and artists')
    await page.evaluate(() => document.fonts.ready)
    const scroll = await row(10).evaluate((el) => {
      el.scrollIntoView({ block: 'center' })
      return window.scrollY
    })
    assert.ok(scroll > 200)
    const stillExploring = async () => {
      assert.equal(await page.locator('main h1').innerText(), 'Explore')
      assert.equal(await page.locator('.pills .chosen').innerText(), 'Queen')
      assert.ok(Math.abs((await page.evaluate(() => window.scrollY)) - scroll) <= 1)
      assert.equal(await page.getByRole('dialog').count(), 0)
      const disclaimer = /Request downloads the track|use only recordings|rights holders/i
      assert.equal(await page.getByText(disclaimer).count(), 0)
    }
    await stillExploring()
    assert.match(await row(10).innerText(), /6\.9M\s+plays\b/)
    assert.match(await row(8).innerText(), /6\.9M\s+views\b/)
    assert.doesNotMatch(await row(9).innerText(), /views|plays/i)

    // Click in reverse display order, then complete the POSTs out of order.
    // Keep the first row locked even after the second response arrives.
    await action(10).click()
    const [second] = await Promise.all([
      page.waitForResponse(
        (r) =>
          r.url() === origin + '/api/requests' &&
          r.request().postDataJSON().externalId === tracks[9].externalId,
      ),
      action(9).click(),
    ])
    await second.finished()
    assert.deepEqual(posts, [10, 9])
    for (const i of [10, 9]) {
      assert.ok(await action(i).isDisabled())
      assert.match(await action(i).innerText(), /Requesting/)
    }
    await action(10).evaluate((el) => el.click())
    await stillExploring()
    release()
    await Promise.all([processing(10), processing(9)])
    await stillExploring()

    await action(11).click()
    await page.getByText('Fixture unavailable', { exact: true }).first().waitFor()
    assert.ok(await action(11).isEnabled())
    await action(12).click()
    await processing(12)
    await stillExploring()
    await button('Play queue').click()
    const queued = page.locator('.sq-up .sq-song b')
    await queued.nth(2).waitFor()
    assert.deepEqual(await queued.allTextContents(), ['Track 10', 'Track 9', 'Track 12'])
    assert.deepEqual(posts, [10, 9, 11, 12])
    await button('Close queue').click()
    if (mobile) await button('Open menu').click()
    await page.getByRole('link', { name: /^Requests/ }).click()
    const cancel = (i) => button('Cancel request · Track ' + i)
    await cancel(12).waitFor()
    assert.equal(await cancel(10).count(), 0)
    await cancel(12).click()
    await button('Keep request').click()
    assert.deepEqual(cancellations, [])
    await cancel(12).click()
    await button('Cancel request').click()
    await page.getByText('Request canceled', { exact: true }).waitFor()
    await cancel(12).waitFor({ state: 'detached' })
    assert.equal(await page.locator('.requestEntry').count(), 2)
    await cancel(9).click()
    await button('Cancel request').click()
    await page.getByRole('alert').filter({ hasText: 'This request can no longer be canceled.' }).waitFor()
    await button('Close dialog').click()
    assert.equal(await cancel(9).count(), 0)
    assert.deepEqual(cancellations, ['song12', 'song9'])
    await button('Play queue').click()
    await queued.nth(1).waitFor()
    assert.deepEqual(await queued.allTextContents(), ['Track 10', 'Track 9'])
    await button('Close queue').click()

    // Let polling replace both progress meters with the hosted failure states.
    for (const song of songs) {
      const hasSource = song.id === 'song10'
      Object.assign(song, {
        status: 'failed',
        stage: 'Failed',
        hasSource,
        error: hasSource
          ? 'Processing failed. Retry this recording.'
          : 'Audio unavailable. Attach an authorized recording.',
      })
    }
    const missing = page.getByRole('group', { name: 'Track 9' })
    const saved = page.getByRole('group', { name: 'Track 10' })
    await missing.getByText('Audio unavailable').waitFor()
    await saved.getByText('Processing failed').waitFor()
    if (mobile) {
      await page.setViewportSize({ width: 320, height: 820 })
      await button('Open menu').click()
    }
    await page.getByLabel('App language').selectOption('hr')
    if (mobile) await page.getByRole('link', { name: /^Zahtjevi/ }).click()
    await missing.getByText('Zvuk nije dostupan').waitFor()
    await missing.getByText('Priloži snimku koju smiješ koristiti.').waitFor()
    await saved.getByText('Obrada nije uspjela').waitFor()
    await saved.getByText('Ponovno pokreni obradu s postojećom zvučnom datotekom.').waitFor()
    assert.equal(await page.locator('.requestEntry .err').count(), 0)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    const attach = missing.getByRole('button', { name: 'Priloži snimku' })
    const retry = missing.getByRole('button', { name: 'Pokušaj ponovno' })
    assert.equal((await attach.boundingBox()).y, (await retry.boundingBox()).y)
    await attach.click()
    const dialog = page.getByRole('dialog')
    assert.equal(await dialog.getByLabel('Naslov', { exact: true }).inputValue(), 'Track 9')
    await button('Zatvori dijalog').click()
    await retry.click()
    await dialog.getByText('Track 9').waitFor()
    assert.ok(await button('Dohvati i obradi').isDisabled())
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ engine: browser.browserType().name(), mobile, pass: true }))
  } finally {
    release()
    await page.close()
  }
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true })
  try {
    await Promise.all([run(browser, true), run(browser, false)])
  } finally {
    await browser.close()
  }
}
