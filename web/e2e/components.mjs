// Run after a web build with Playwright available. Never contact an app server.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53294'
const csp =
  "default-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'self'; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'"

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 940 } })
    const errors = []
    page.setDefaultTimeout(5000)
    page.on('pageerror', (e) => errors.push(e.message))
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text().slice(0, 200))
    })
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url())
      if (
        url.origin !== origin ||
        !/^\/(assets\/|brand-assets\/|brand(?:\/|$)|icons\/|favicon\.(svg|ico)|apple-touch-icon\.png|site\.webmanifest|mark\.svg|spotlight\.png)/.test(url.pathname)
      ) {
        errors.push('Unexpected request ' + url.pathname)
        return route.abort()
      }
      const file = route.request().isNavigationRequest() ? 'index.html' : url.pathname
      return route.fulfill({
        path: path.join(root, file),
        headers: { 'Content-Security-Policy': csp, 'X-Frame-Options': 'DENY' },
      })
    })
    const frame = page.frameLocator('.pc-card[data-selected="true"] iframe')
    const example = (key) => page.frameLocator('iframe[data-state="' + key + '"]')
    const go = async (key) => {
      await page.evaluate((id) => (location.hash = id), key)
      await frame
        .locator('html[data-pjevo-example="' + key + '"] #root > *')
        .first()
        .waitFor({ state: 'attached' })
    }
    await page.goto(origin + '/brand')
    await page.evaluate(() => {
      localStorage.setItem('pjevo.queue', '["real"]')
      sessionStorage.setItem('pjevo.playback', 'real')
    })
    await page.getByRole('link', { name: 'Components', exact: true }).click()
    const lead = frame.locator('#cp-fader-0')
    await frame.locator('.cp-seek:enabled').waitFor()
    const guide = page.locator('iframe[data-state="mixer/guide"]')
    const original = page.locator('iframe[data-state="mixer/original"]')
    const other = example('mixer/original')
    await other.locator('.cp-seek:enabled').waitFor()
    assert.equal(await page.locator('.pc-grid iframe:visible').count(), 5)
    const left = await guide.boundingBox()
    const right = await original.boundingBox()
    assert.ok(left.x < right.x && left.y === right.y)
    assert.equal(await frame.locator('.cp-lyrics, .cp-parts, .cp-top').count(), 0)
    assert.equal(await lead.inputValue(), '25')
    await frame.locator('.cp-presets [title="Original"]').click()
    assert.equal(await lead.inputValue(), '100')
    await lead.press('Home')
    assert.equal(await lead.inputValue(), '0')
    assert.equal(await other.locator('#cp-fader-0').inputValue(), '100')
    await page.getByRole('button', { name: 'Focus Guide' }).click()
    assert.equal(await page.locator('.pc-grid iframe:visible').count(), 1)
    await page.locator('.pc-work > .bg-row').getByRole('button', { name: 'Compare states' }).click()
    assert.equal(await lead.inputValue(), '0')
    await frame.locator('button[aria-label="Solo backing vocals"]').click()
    await frame.locator('button[aria-label="Play"]').click()
    await frame.locator('.cp-seek').evaluate(
      (el) =>
        new Promise((resolve, reject) => {
          const start = Date.now()
          const sample = () => {
            if (+el.value > 6.1) resolve()
            else if (Date.now() - start > 3500) reject(new Error('Audio clock stalled'))
            else requestAnimationFrame(sample)
          }
          sample()
        }),
    )
    // The sample seeks to six seconds in a 24-second loop. It should show
    // a partial buffer starting at that position, like a library recording.
    const buffered = await frame
      .locator('.cp-seek')
      .evaluate((el) => el.style.getPropertyValue('--buffered'))
    assert.match(buffered, /var\(--loaded\) 25% /)
    await other.locator('button[aria-label="Play"]').click()
    await frame.locator('button[aria-label="Play"]').waitFor()
    await other.locator('button[aria-label="Pause"]').click()
    await page.getByRole('button', { name: 'Phone viewport' }).click()
    assert.equal(await lead.inputValue(), '0')
    await page.getByRole('button', { name: 'Phone viewport' }).click()
    await other.locator('#cp-fader-0').press('Home')
    await page.getByRole('button', { name: 'Reset Guide' }).click()
    await frame.locator('#cp-fader-0[aria-valuetext="25%"]').waitFor()
    assert.equal(await other.locator('#cp-fader-0').inputValue(), '0')
    await page.locator('.pc-index input').fill('play queue')
    await page.locator('.pc-index a[href="#queue/up-next"]').click()
    await example('queue/search').locator('body:not([inert]) input').first().waitFor()
    assert.equal(await page.evaluate(() => document.activeElement?.tagName === 'IFRAME'), false)
    await frame.locator('.sq-grip').first().press('ArrowDown')
    await frame.locator('.sq-grip[aria-label^="Reorder Open Skies, position 1"]').waitFor()
    await page.locator('.pc-index input').fill('')
    await go('assignments/duet')
    await frame.locator('.sq-swap').first().click()
    await frame.getByText(/^Parts swapped for/).waitFor({ state: 'attached' })
    assert.equal(await frame.locator('.sq-tabs').count(), 0)
    await go('picker/on-stage')
    await frame.locator('.pp-option[aria-label="Encore"]').click()
    await frame.locator('.pp-option[aria-label="Encore"][aria-pressed="true"]').waitFor()
    await go('feedback/report')
    await example('feedback/edit-lyrics').locator('body:not([inert]) textarea').waitFor()
    assert.equal(await page.evaluate(() => window.scrollY), 0)
    await frame.getByText('Wrong vocal part', { exact: true }).click()
    await frame.getByRole('button', { name: 'Send report' }).click()
    await frame.getByText('Report sent', { exact: true }).first().waitFor()
    await go('review/pending')
    await frame.getByRole('button', { name: 'Approve' }).first().click()
    await frame.getByRole('button', { name: 'Approve' }).first().waitFor()
    await frame
      .locator('.ac-issue')
      .filter({ hasText: 'Night in Bloom' })
      .waitFor({ state: 'detached' })
    assert.equal(await frame.locator('.ac-issue').count(), 1)
    await go('pitch/headset-mic')
    await frame.getByRole('button', { name: 'Check pitch' }).click()
    await frame
      .locator('.cp-voice-status')
      .filter({ hasText: /33\d Hz/ })
      .waitFor({ timeout: 7500 })
    await go('timing/catalog')
    await frame.locator('.cp-compare button:last-child[aria-pressed=true]').waitFor()
    await go('progress/processing')
    await frame
      .getByRole('button', { name: /Process next/ })
      .first()
      .click()
    await frame.locator('.requestEntry').nth(1).filter({ hasText: 'Night Train' }).waitFor()

    // Every listed variant must start with content and an isolated document.
    const groups = await page
      .locator('.pc-index a')
      .evaluateAll((nodes) => nodes.map((a) => a.hash.slice(1)))
    const states = new Set()
    for (const first of groups) {
      await go(first)
      const keys = await page
        .locator('.pc-grid iframe')
        .evaluateAll((nodes) => nodes.map((node) => node.dataset.state))
      assert.ok(keys.length > 1, first)
      for (const key of keys) {
        assert(!states.has(key))
        states.add(key)
        const card = example(key)
        await card.locator('#root').filter({ hasText: /\S/ }).waitFor({ state: 'attached' })
        assert.equal(await card.locator('html').getAttribute('data-pjevo-example'), key)
        assert.equal(
          await card.locator('.app, .sidebar, .cp-stage, .cp-top, .page').count(),
          0,
          key,
        )
      }
    }
    await page.setViewportSize({ width: 390, height: 844 })
    await page.locator('.pc-picker summary').click()
    await page.locator('.pc-picker a[href="#mixer/guide"]').click()
    await frame.locator('.cp-seek:enabled').waitFor()
    await page.locator('.pc-card h3 a[href="#mixer/custom"]').click()
    await frame.locator('#cp-fader-0[aria-valuetext="63%"]').waitFor()
    await page.reload()
    await frame.locator('#cp-fader-0[aria-valuetext="63%"]').waitFor()
    for (const width of [320, 390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 844 })
      assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth))
    }
    const storage = await page.evaluate(() => [
      localStorage.length,
      sessionStorage.length,
      localStorage.getItem('pjevo.queue'),
      sessionStorage.getItem('pjevo.playback'),
    ])
    assert.deepEqual(storage, [1, 1, '["real"]', 'real'])
    assert.deepEqual(errors, [])
    console.log(engine.name(), groups.length, 'components', states.size, 'states passed')
  } finally {
    await browser.close()
  }
}
