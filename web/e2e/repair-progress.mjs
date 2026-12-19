// [BUNDLE=/path/to/build] node e2e/repair-progress.mjs
// All requests, including playback and progress polls, stay inside the fixture.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53294'
const songs = ['Dawn', 'Solo', 'New', 'Old', 'Next', 'Drift', 'Duet', 'Echo', 'Fixed'].map(
  (title, i) => ({
    id: title,
    title,
    artist: 'Fixture',
    duration: 10,
    cover: null,
    externalId: title === 'Dawn' ? null : title,
    createdAt: i + 1,
    completedAt: title === 'Dawn' ? 45 : undefined,
    status: 'ready',
    stage: 'Ready',
  }),
)
for (const [i, id] of ['Solo', 'Next', 'Drift'].entries())
  Object.assign(
    songs.find((s) => s.id === id),
    {
      status: 'processing',
      stage: i ? 'Queued' : 'Separating vocals · 42%',
      processingPosition: i + 1,
      canPrioritize: i === 2,
      progress: i ? 0 : 42,
    },
  )

async function run(browser, width) {
  const page = await browser.newPage({
    viewport: { width, height: 830 },
    isMobile: width < 500,
    hasTouch: width < 500,
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  })
  page.setDefaultTimeout(6000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'mediaSession', { value: undefined })
    localStorage.setItem('pjevo.queue', JSON.stringify(['Drift', 'Next']))
  })
  const tracks = songs.map((song) => ({ ...song }))
  const job = (songId, status, createdAt, reasons) => ({
    id: songId + 'Job',
    songId,
    status,
    createdAt,
    reasons,
    stage: 'Waiting for a background check',
  })
  const live = {
    ...job('Duet', 'processing', 26, ['wrong_part', 'late', 'backing']),
    progress: 44,
    repairStep: 'lyrics',
    stepProgress: 65,
    stage: 'Aligning vocal timing',
  }
  const repairs = [
    job('New', 'queued', 30, ['wrong_part']),
    live,
    job('Echo', 'unchanged', 23, ['drift']),
    job('Old', 'queued', 20, ['lead_bleed']),
    { ...job('Fixed', 'applied', 13, ['wrong_words']), completedAt: 52 },
  ]
  await page.route('**/*', (route) => {
    const req = route.request()
    const { origin: host, pathname: p } = new URL(req.url())
    if (host !== origin) return route.abort()
    const reply = (json) => route.fulfill({ json })
    if (req.method() === 'GET') {
      if (req.isNavigationRequest())
        return route.fulfill({ path: path.join(root, 'index.html') })
      if (p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
        return route.fulfill({ path: path.join(root, p.slice(1)) })
      if (p === '/api/health') return reply({ offline: true })
      if (p === '/api/suggestions') return reply({ items: [], source: 'library' })
      if (p === '/api/songs') return reply(tracks)
      if (p === '/api/repairs') return reply(repairs)
      if (p.endsWith('/feedback')) return reply({ job: live, good: 0, bad: 1 })
      const song = tracks.find((s) => p === '/api/songs/' + s.id)
      if (song) return reply({ ...song, audio: { original: '/clip.wav' }, lyrics: [] })
      if (p === '/clip.wav') {
        const clip = Buffer.alloc(80044, 128)
        Buffer.from(
          '52494646a438010057415645666d74201000000001000100401f0000401f0000010008006461746180380100',
          'hex',
        ).copy(clip)
        return route.fulfill({ body: clip, contentType: 'audio/wav' })
      }
    }
    if (req.method() === 'POST' && (p === '/api/queue/events' || p.endsWith('/played')))
      return reply({ ok: true })
    errors.push(req.method() + ' ' + p)
    return route.abort()
  })
  const button = (name) => page.getByRole('button', { name, exact: true })
  const link = (name) => page.getByRole('link', { name, exact: true })
  const entries = page.locator('main .requestEntry.preparing')
  const row = (id) => entries.filter({ hasText: id })
  const titles = () => page.locator('main .info strong').allTextContents()
  const checkFit = async () =>
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  try {
    await page.goto(origin + '/requests')
    await link('Active 6').waitFor()
    assert.equal(await link('Active 6').getAttribute('aria-current'), 'page')
    assert.deepEqual(await titles(), ['Duet', 'Solo', 'Old', 'New', 'Next', 'Drift'])
    assert.equal(await page.getByText('Song repairs').count(), 0)
    assert.ok(await button('Process next · Drift').isEnabled())
    await checkFit()
    assert.equal(await row('Duet').getByRole('progressbar').getAttribute('aria-valuenow'), '44')
    assert.match(await row('Duet').innerText(), /Wrong vocal part/)
    assert.equal(await row('Old').getByRole('progressbar').getAttribute('aria-valuenow'), '0')
    assert.equal(await row('Old').locator('.prepSteps li').count(), 3)
    assert.deepEqual(await row('Duet').locator('.prepSteps small').allTextContents(), [
      'Done',
      'Done',
      '65%',
      'Waiting',
      'Waiting',
    ])
    await row('Duet').getByRole('button', { name: 'View', exact: true }).click()
    const feedback = page.locator('.fb-job')
    await feedback.getByText(live.stage).waitFor()
    await button('Bad').click()
    await button('Wrong words').click()
    await page.getByLabel('Feedback note').fill('Still editing')
    Object.assign(live, {
      stage: 'Checking the vocal mix',
      repairStep: 'audio',
      stepProgress: 25,
      progress: 62,
    })
    await feedback.getByText(live.stage).waitFor()
    assert.equal(await feedback.getByRole('progressbar').getAttribute('aria-valuenow'), '62')
    assert.equal(await button('Wrong words').getAttribute('aria-pressed'), 'true')
    assert.equal(await page.getByLabel('Feedback note').inputValue(), 'Still editing')
    await page.keyboard.press('Escape')
    await page.locator('dialog').waitFor({ state: 'hidden' })
    await row('Duet').getByText('25%').waitFor()
    // Repairs have no ETA. Learn from the second milestone within this step.
    Object.assign(live, { stepProgress: 43, progress: 69 })
    await row('Duet')
      .locator('.working small')
      .filter({ hasText: /^(4[4-9]|50)%$/ })
      .waitFor()
    await row('Duet')
      .locator('.prepLine strong')
      .filter({ hasText: /^7[012]%$/ })
      .waitFor()
    await link('Completed 3').click()
    await page.waitForURL(origin + '/requests/completed')
    await page.reload()
    await link('Completed 3').waitFor()
    assert.equal(await link('Completed 3').getAttribute('aria-current'), 'page')
    assert.deepEqual(await titles(), ['Fixed', 'Dawn', 'Echo'])
    assert.equal(await entries.count(), 0)
    await checkFit()
    for (const name of [
      'Queue Fixed',
      'Like Fixed',
      'More for Fixed',
      'Try fixed song Fixed',
      'View',
    ])
      assert.ok(await button(name).isVisible(), name)
    await link('Active 6').click()
    await page.waitForURL(origin + '/requests')

    // Runnable songs bypass a deferred repair. Neither a stale ETA nor a
    // stale priority flag should override the server's automatic retry.
    const retry = (provider, seconds) => ({
      provider,
      attempt: 2,
      retryAt: Date.now() + seconds * 1000,
    })
    const drift = tracks.find((s) => s.id === 'Drift')
    Object.assign(drift, {
      stage: 'Retrieving audio',
      etaSeconds: 30,
      retry: retry('video', 90),
    })
    Object.assign(live, { status: 'queued', retry: retry('astra', 180), repairStep: 'lyrics' })
    const delayed = row('Drift').locator('.prepRetry')
    await delayed.getByText('Download paused · Rate limit reached').waitFor()
    assert.deepEqual(await titles(), ['Solo', 'Old', 'New', 'Next', 'Drift', 'Duet'])
    assert.match(await delayed.innerText(), /Auto-retry in 1m/)
    assert.doesNotMatch(await row('Drift').innerText(), /left|ahead|Fetching|On track/)
    assert.equal(await button('Process next · Drift').count(), 0)
    assert.equal(await row('Drift').locator('.paused b').innerText(), 'Download')
    assert.equal(await row('Duet').locator('.paused b').innerText(), 'Lyrics')
    await checkFit()
    const first = await delayed.locator('span').innerText()
    await row('Duet').getByRole('button', { name: 'View', exact: true }).click()
    await feedback.getByText(/Astra rate limit/).waitFor()
    await page.keyboard.press('Escape')
    await page.locator('dialog').waitFor({ state: 'hidden' })
    await button('Play queue').click()
    await page
      .locator('.sq-up')
      .getByText(/Download · Auto-retry in/)
      .waitFor()
    await button('Close queue').click()
    await delayed.locator('span').filter({ hasNotText: first }).waitFor()
    for (const [provider, limit] of [
      ['music', 'Rate limit reached'],
      ['lrclib', 'LRCLIB rate limit'],
      ['plugin:archive:limit:music', 'Rate limit reached'],
    ]) {
      Object.assign(drift, { hasSource: true, hasDecoded: true, retry: retry(provider, -1) })
      await delayed.getByText('Timed lyrics paused · ' + limit, { exact: true }).waitFor()
      assert.equal(await delayed.locator('span').innerText(), 'Auto-retry due')
      assert.equal(await row('Drift').locator('.paused b').innerText(), 'Timed lyrics')
    }
    Object.assign(drift, { stage: 'Queued', retry: undefined })
    Object.assign(live, { status: 'applied', retry: undefined, completedAt: 64 })
    await button('Process next · Drift').waitFor()
    assert.match(await row('Drift').innerText(), /About 30s left/)
    await link('Completed 4').click()
    assert.deepEqual(await titles(), ['Duet', 'Fixed', 'Dawn', 'Echo'])
    await button('Try fixed song Duet').click()
    await page.waitForURL((url) => url.pathname === '/sing/Duet')
    await button('Pause').waitFor()
    await button('Pause').click()
    assert.deepEqual(errors, [])
    console.log(browser.browserType().name(), width, 'mixed requests passed')
  } finally {
    await page.close()
  }
}
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true })
  try {
    await Promise.all([390, 1280].map((width) => run(browser, width)))
  } finally {
    await browser.close()
  }
}
