// Run with Playwright installed after building web. BUNDLE can point to an isolated build.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53294'
const file = (name) => readFile(path.join(root, name))

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    page.setDefaultTimeout(5000)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url())
      if (url.origin !== origin || /^\/(api|media)\//.test(url.pathname)) {
        errors.push('Unexpected request ' + url.pathname)
        return route.abort()
      }
      const resource = route.request().isNavigationRequest() ? 'index.html' : url.pathname
      return route.fulfill({ path: path.join(root, resource) })
    })
    // Never touch the system clipboard.
    await page.addInitScript(() =>
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (value) => {
            window.copied = value
          },
        },
      }),
    )
    await page.goto(origin + '/brand')
    await page.locator('#logo').waitFor()
    assert.equal(await page.title(), 'Brand guide · Pjevo')
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0)

    for (const mode of ['Dark', 'Light']) {
      await page.getByRole('button', { name: mode, exact: true }).click()
      const links = await page
        .locator('#logo a[download]')
        .evaluateAll((nodes) => nodes.map((n) => [n.getAttribute('href'), n.download]))
      assert.equal(links.length, 4)
      for (const [url, name] of links) {
        assert.ok(name.includes('on-' + mode.toLowerCase()))
        const contents = await file(url)
        if (name.endsWith('.svg')) assert.match(contents.toString(), /<svg.*<path/s)
        else assert.equal(contents.toString('ascii', 1, 4), 'PNG')
      }
    }
    const kit = await page.getByText('Download logo kit').first().getAttribute('href')
    assert.equal((await file(kit)).toString('ascii', 0, 2), 'PK')
    await page.locator('#colors .bg-swatch').first().click()
    assert.equal(await page.evaluate(() => window.copied), '#c6fa70')
    await page.getByRole('slider', { name: 'Weight' }).press('Home')
    assert.equal(await page.locator('#typography output').textContent(), '200')

    await page.getByRole('link', { name: 'Technical guide' }).click()
    assert.ok(page.url().endsWith('#technical'))
    await page.getByRole('button', { name: 'Copy CSS' }).click()
    const css = await page.evaluate(() => window.copied)
    assert.match(css, /--brand-accent: #c6fa70/)
    const href = await page.locator('#tokens a').getAttribute('href')
    assert.equal(decodeURIComponent(href.split(',')[1]), css)
    await page.getByRole('link', { name: 'Stage preview' }).click()
    await page.locator('#stage select').selectOption('4')
    assert.equal(await page.locator('.bg-lines span').textContent(), 'Player 5')
    await page.getByRole('slider', { name: 'Line progress' }).press('End')
    assert.equal(
      await page.locator('.bg-stage').evaluate((el) => el.style.getPropertyValue('--fill')),
      '100%',
    )

    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(origin + '/brand/#voice')
    await page.waitForFunction(() => document.querySelector('.bg-index select')?.value === 'voice')
    await page.locator('.bg-index select').selectOption('typography')
    assert.ok(page.url().endsWith('#typography'))
    for (const width of [320, 390, 768, 864, 1280]) {
      await page.setViewportSize({ width, height: 800 })
      assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth))
    }
    assert.deepEqual(errors, [])
    console.log(engine.name(), 'Brand guide passed')
  } finally {
    await browser.close()
  }
}
