// [BUNDLE=/path/to/build] node e2e/music-metadata.mjs
// Exercise both manual correction paths without sending any data to real services.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53282'
const candidate = {
  title: 'The recording', artist: 'The Players', album: 'New album', year: 2001,
  recordingId: '00000000-0000-4000-8000-000000000001',
  releaseId: '00000000-0000-4000-8000-000000000002',
  duration: 183,
}

for (const engine of [chromium, webkit]) {
  const mobile = engine === webkit
  const browser = await engine.launch()
  try {
    let song = { id: 'song', title: 'Song', artist: 'Band', album: 'Old album',
      status: 'ready', stage: 'Ready', duration: 182, musicStatus: 'unmatched', musicRevision: 'v1' }
    let online = true
    const requests = []
    const errors = []
    const page = await browser.newPage({
      locale: 'en-US', reducedMotion: 'reduce', isMobile: mobile, hasTouch: mobile,
      viewport: mobile ? { width: 360, height: 800 } : { width: 1280, height: 860 },
    })
    page.setDefaultTimeout(5000)
    page.on('pageerror', (err) => errors.push(err.message))
    await page.route('**/*', (route) => {
      const request = route.request()
      const { origin: host, pathname } = new URL(request.url())
      if (host !== origin) return route.abort()
      // WebKit exposes the local Media Session audio blob to request routing.
      if (request.url().startsWith('blob:')) return route.continue()
      if (request.isNavigationRequest()) return route.fulfill({ path: path.join(root, 'index.html') })
      if (pathname.startsWith('/assets/') || pathname === '/site.webmanifest')
        return route.fulfill({ path: path.join(root, pathname) })
      const reply = (json) => route.fulfill({ json })
      if (pathname === '/api/health') return reply({ offline: !online, musicBrainz: online })
      if (pathname === '/api/songs') return reply([song])
      if (pathname === '/api/repairs') return reply([])
      if (pathname === '/api/songs/song') return reply({ ...song, lyrics: [], audio: {} })
      if (pathname === '/api/songs/song/feedback') return reply({ good: 0, bad: 0, job: null })
      if (pathname === '/api/songs/song/metadata') {
        const input = request.postDataJSON()
        requests.push(input)
        if (input.action === 'search') return reply({ candidates: [candidate] })
        if (input.action === 'match') {
          song = { ...song, ...candidate, music: { ...candidate, manual: true }, musicStatus: 'manual', musicRevision: 'v2' }
          online = false
        }
        if (input.action === 'save') song = { ...song, album: input.album, musicRevision: 'v3' }
        return reply({ ok: true })
      }
      errors.push(pathname)
      return route.abort()
    })
    const modal = page.getByRole('dialog')
    const button = (name) => modal.getByRole('button', { name, exact: true })
    const more = () => page.locator('main .songRow').getByRole('button', { name: /More for/ }).click()
    await page.goto(origin + '/songs')
    await more()
    await modal.locator('input[name=artist]').fill('The Players')
    await button('Search MusicBrainz').click()
    await modal.locator('.metadataChoices button').waitFor()
    assert.equal(requests[0].artist, 'The Players')
    assert.equal(requests[0].title, 'Song')
    assert.equal(await modal.evaluate((el) => el.scrollWidth <= el.clientWidth), true)
    if (process.env.PJEVO_SCREEN_DIR)
      await page.screenshot({path: path.join(process.env.PJEVO_SCREEN_DIR, engine.name() + '-matches.png')})
    await modal.locator('.metadataChoices button').click()
    await modal.waitFor({state:'hidden'})
    assert.deepEqual(requests[1], { revision: 'v1', action: 'match', recordingId: candidate.recordingId, releaseId: candidate.releaseId })
    await more()
    await modal.getByText('Manual details are protected from automatic updates.').waitFor()
    assert.equal(await button('Search MusicBrainz').count(), 0)
    await modal.locator('input[name=album]').fill('My album')
    await modal.locator('input[name=artists]').fill('The Players; Guest')
    await modal.locator('input[name=track]').fill('3')
    await button('Save details').click()
    await modal.waitFor({state:'hidden'})
    assert.equal(requests[2].revision, 'v2')
    assert.equal(requests[2].track, 3)
    assert.deepEqual(requests[2].artists, ['The Players', 'Guest'])
    await page.locator('main').getByRole('link', {name:'My album', exact:true}).waitFor()
    assert.deepEqual(errors, [])
    console.log(engine.name(), 'MusicBrainz selection and offline editing passed')
  } finally {
    await browser.close()
  }
}
