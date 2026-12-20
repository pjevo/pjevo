// [BUNDLE=/path/to/build] node e2e/progress-completion.mjs
// All traffic is intercepted. Only synthetic requests and silent audio are used.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53297'
const names = ['Early', 'Patch', 'Late', 'Failed', 'Removed']
const clip = Buffer.alloc(80044, 128)
Buffer.from(
  '52494646a438010057415645666d74201000000001000100401f0000401f0000010008006461746180380100',
  'hex',
).copy(clip)

async function run(browser, width) {
  const page = await browser.newPage({
    viewport: { width, height: 900 },
    isMobile: width < 500,
    serviceWorkers: 'block',
    reducedMotion: 'no-preference',
  })
  page.setDefaultTimeout(7500)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  const tracks = names.map((title, i) => ({
    id: title,
    title,
    artist: 'Fixture',
    duration: 10,
    cover: null,
    createdAt: i + 1,
    processingPosition: i + 1,
    status: i === 1 ? 'ready' : 'processing',
    stage: i === 1 ? 'Ready' : 'Separating vocals · 64%',
    progress: 40,
  }))
  const [early, , late, failed] = tracks
  const job = {
    id: 'patch-1',
    songId: 'Patch',
    createdAt: 10,
    status: 'processing',
    reasons: ['wrong_words'],
    stage: 'Aligning lyrics',
    repairStep: 'lyrics',
    stepProgress: 44,
    progress: 45,
  }
  await page.route('**/*', (route) => {
    const req = route.request()
    const { origin: host, pathname: p, protocol } = new URL(req.url())
    if (host !== origin) return route.abort()
    // WebKit exposes the local Media Session audio blob to request routing.
    if (protocol === 'blob:') return route.continue()
    const reply = (json) => route.fulfill({ json })
    if (req.method() === 'GET') {
      if (req.isNavigationRequest())
        return route.fulfill({ path: path.join(root, 'index.html') })
      if (p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
        return route.fulfill({ path: path.join(root, p.slice(1)) })
      if (p === '/api/health') return reply({ offline: true })
      if (p === '/api/songs') return reply(tracks)
      if (p === '/api/repairs') return reply([job])
      const song = tracks.find((s) => p === '/api/songs/' + s.id)
      if (song) return reply({ ...song, audio: { original: '/clip.wav' }, lyrics: [] })
      if (p === '/clip.wav') return route.fulfill({ body: clip, contentType: 'audio/wav' })
    }
    errors.push(req.method() + ' ' + p)
    return route.abort()
  })
  try {
    await page.goto(origin + '/requests')
    const tab = (name) => page.getByRole('link', { name, exact: true })
    await tab('Active 5').waitFor()
    await tab('Completed 0').waitFor()
    // Observe actual DOM transitions, including labels too short to sample with individual
    // Playwright calls. Time both completions from the same poll that removes the last song.
    await page.evaluate((names) => {
      const main = document.querySelector('main')
      window.trace = []
      const record = () => {
        const sample = { at: performance.now() }
        for (const card of main.querySelectorAll('.requestEntry')) {
          const title = card.querySelector('.info strong')?.textContent
          if (!names.includes(title)) continue
          const value = card.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')
          sample[title] = value == null ? null : Number(value)
          if (title === 'Late') {
            for (const step of card.querySelectorAll('.prepSteps li')) {
              sample[step.querySelector('b')?.textContent] =
                step.querySelector('small')?.textContent
            }
          }
        }
        window.trace.push(sample)
      }
      record()
      new MutationObserver(record).observe(main, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['aria-valuenow'],
      })
    }, names)
    await page.waitForFunction(() =>
      window.trace.some((s) => s.Early === 40 && s.Patch === 45 && s['Lead vocals'] === '64%'),
    )
    Object.assign(late, { stage: 'Isolating harmonies · 38%', progress: 68 })
    await page.waitForFunction(() =>
      window.trace.some((s) => s.Harmonies === '38%' && s['Lead vocals'] === 'Done'),
    )
    // Finishing separation does not mean the whole recording is ready.
    Object.assign(late, { stage: 'Isolating harmonies · 100%', progress: 100 })
    await page.waitForFunction(() => {
      const current = window.trace.at(-1)
      return current.Late === 99 && current.Harmonies === '99%'
    })
    Object.assign(early, { status: 'ready', stage: 'Ready', completedAt: 101 })
    Object.assign(job, { status: 'applied', stage: 'Applied', progress: 100, completedAt: 102 })
    Object.assign(failed, { status: 'failed', stage: 'Processing failed' })
    tracks.pop()
    await tab('Completed 2').waitFor()
    await page.waitForFunction(() => {
      const s = window.trace.at(-1)
      return (
        s.Early === undefined &&
        s.Patch === undefined &&
        s.Failed === null &&
        s.Removed === undefined
      )
    })
    await tab('Active 2').waitFor()
    const trace = await page.evaluate(() => window.trace)
    const phase = trace.map((s) => s['Lead vocals'])
    const finalLead = phase.indexOf('100%')
    assert.ok(finalLead >= 0 && phase.indexOf('Done', finalLead) > finalLead)
    assert.ok(trace.some((s) => s.Harmonies === '0%'))
    assert.ok(trace.some((s) => parseInt(s.Harmonies) > 0 && parseInt(s.Harmonies) < 38))
    for (const name of ['Failed', 'Removed', 'Late'])
      assert.ok(
        trace.every((s) => s[name] !== 100),
        name + ' falsely reached 100%',
      )
    assert.equal(trace.at(-1).Late, 99)
    assert.ok(trace.every((s) => s.Harmonies !== '100%'))

    const finish = trace.slice(
      trace.findIndex((s) => s.Removed === undefined && s.Failed === null),
    )
    for (const [name, start] of [
      ['Early', 40],
      ['Patch', 45],
    ]) {
      const full = finish.find((s) => s[name] === 100)
      const gone = finish.find((s) => s[name] === undefined)
      assert.ok(
        finish.some((s) => s[name] > start && s[name] < 100),
        name + ' skipped intermediate values',
      )
      assert.ok(full && gone, name + ' skipped completion')
      const hold = gone.at - full.at
      const elapsed = gone.at - finish[0].at
      assert.ok(hold >= 250 && hold <= 950, name + ' held 100% for ' + hold + 'ms')
      assert.ok(elapsed >= 700 && elapsed <= 1800, name + ' exited after ' + elapsed + 'ms')
    }
    await tab('Completed 2').click()
    await page.getByRole('button', { name: 'Try fixed song Patch' }).waitFor()
    assert.deepEqual(await page.locator('main .info strong').allTextContents(), [
      'Patch',
      'Early',
    ])
    assert.deepEqual(errors, [])
    console.log(browser.browserType().name(), width, 'completion and phase progress passed')
  } finally {
    await page.close()
  }
}
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true })
  try {
    await Promise.all([1280, 390].map((width) => run(browser, width)))
  } finally {
    await browser.close()
  }
}
