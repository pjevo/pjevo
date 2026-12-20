// [BUNDLE=/path/to/build] [SHOTS=/path/to/folder] node e2e/motion.mjs
// No server or library access. All page navigations load the local SPA fixture.
// Entrances and exits must never delay the app: a dismissed surface stops
// answering at once, leaves the page on time and is skipped with reduced motion.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53317'
const duration = 50
const songs = ['Opening', 'Quiet & Bright', 'Finale'].map((title, i) => ({
  id: String(i + 1).repeat(32),
  title,
  artist: 'Fixture',
  album: '',
  duration,
  cover: i === 2 ? null : '/spotlight.png',
  status: 'ready',
  stage: 'Ready',
  hasLyrics: i === 1,
  lyricsStage: i === 1 ? 'ready' : 'unavailable',
  liked: false,
  plays: 0,
  playedAt: null,
}))

// Silent, unsigned 8-bit mono PCM, decoded by the browser.
const clip = Buffer.alloc(44 + duration * 8000, 128)
clip.write('RIFF', 0)
clip.writeUInt32LE(clip.length - 8, 4)
clip.write('WAVEfmt ', 8)
clip.writeUInt32LE(16, 16)
clip.writeUInt16LE(1, 20)
clip.writeUInt16LE(1, 22)
clip.writeUInt32LE(8000, 24)
clip.writeUInt32LE(8000, 28)
clip.writeUInt16LE(1, 32)
clip.writeUInt16LE(8, 34)
clip.write('data', 36)
clip.writeUInt32LE(clip.length - 44, 40)

async function run(browser, mobile, reduce) {
  const engine = browser.browserType().name()
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 820 } : { width: 1280, height: 840 },
    isMobile: mobile,
    hasTouch: mobile,
    serviceWorkers: 'block',
    reducedMotion: reduce ? 'reduce' : 'no-preference',
  })
  const errors = []
  let phase = 'load'
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'mediaSession', { value: undefined })
    // An entrance or exit is over within a few round trips from here, so the
    // page itself notes every animation that starts and every surface that
    // begins to leave, with how it stood at that moment.
    window.started = []
    window.left = []
    addEventListener(
      'animationstart',
      (e) => window.started.push({ el: e.target, name: e.animationName, pseudo: e.pseudoElement }),
      true,
    )
    new MutationObserver((changes) => {
      for (const { target: wrapper } of changes) {
        const el = wrapper.firstElementChild
        if (!el || !wrapper.isConnected || !wrapper.matches('.exit[data-leaving]')) continue
        window.left.push({
          el,
          wrapper,
          inert: getComputedStyle(el).pointerEvents,
          hidden: wrapper.getAttribute('aria-hidden'),
          open: el.open === true,
          moving: el.getAnimations().some((a) => a.playState === 'running'),
        })
      }
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-leaving'] })
  })
  page.setDefaultTimeout(6000)
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', (route) => {
    const req = route.request()
    const { origin: host, pathname: p, protocol } = new URL(req.url())
    if (host !== origin) return route.abort()
    if (protocol === 'blob:') return route.continue()
    const reply = (json) => route.fulfill({ json })
    if (req.method() === 'GET') {
      if (req.isNavigationRequest()) return route.fulfill({ path: path.join(root, 'index.html') })
      if (p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
        return route.fulfill({ path: path.join(root, p.slice(1)) })
      if (p === '/clip.wav') return route.fulfill({ contentType: 'audio/wav', body: clip })
      if (p === '/api/health') return reply({ offline: false })
      if (p === '/api/repairs' || p === '/api/search') return reply([])
      if (p === '/api/suggestions') return reply({ items: [], nextCursor: null })
      if (p === '/api/songs') return reply(songs)
      if (songs.some((s) => p === '/api/songs/' + s.id + '/feedback'))
        return reply({ good: 0, bad: 0, job: null })
      const song = songs.find((s) => p === '/api/songs/' + s.id)
      if (song)
        return reply({
          ...song,
          audio: { original: '/clip.wav' },
          lyrics: song === songs[1] ? [{ start: 5, end: 40, text: 'Verse' }] : [],
        })
    }
    if (req.method() === 'POST') {
      if (p === '/api/queue/events') return reply({ ok: true })
      if (songs.some((s) => p === '/api/songs/' + s.id + '/played')) return reply({ ok: true })
    }
    const liked = req.method() === 'PATCH' && songs.find((s) => p === '/api/songs/' + s.id)
    if (liked) return reply({ ...liked, liked: req.postDataJSON().liked })
    errors.push(req.method() + ' ' + p)
    return route.abort()
  })
  const button = (name) => page.getByRole('button', { name, exact: true })
  // Slow the pictures, never the app, so a screenshot can catch them midway.
  if (process.env.SHOTS && !reduce && engine === 'chromium') {
    const devtools = await page.context().newCDPSession(page)
    await devtools.send('Animation.enable')
    await devtools.send('Animation.setPlaybackRate', { playbackRate: 0.3 })
  }
  let shots = 0
  const shot = async (label) => {
    if (!process.env.SHOTS || reduce) return
    const name = [engine, mobile ? 'mobile' : 'desktop', String(++shots).padStart(2, '0'), label]
    await page.screenshot({ path: path.join(process.env.SHOTS, name.join('-') + '.png') })
  }
  const pause = (ms) => page.waitForTimeout(ms)
  // A dismissed surface either lingers, inert, for its exit or is gone at once.
  // Either way it must be off the page well before anyone could wait for it.
  const leaves = async (selector, label) => {
    if (process.env.SHOTS) await pause(70)
    await shot(label.replaceAll(' ', '-') + '-leaving')
    const exit = await page.evaluate(async (selector) => {
      const until = performance.now() + 2000
      const wait = async (ready) => {
        while (!ready() && performance.now() < until) await new Promise(requestAnimationFrame)
      }
      const find = () => window.left.filter((x) => x.el.matches(selector)).pop()
      await wait(() => find() || !document.querySelector(selector))
      const found = find()
      if (found) await wait(() => !found.wrapper.isConnected)
      const { inert, hidden, open, moving } = found || {}
      return { lingered: !!found, stays: !!document.querySelector(selector), inert, hidden, open, moving }
    }, selector)
    assert.equal(exit.stays, false, label + ' stays on the page')
    assert.equal(exit.lingered, !reduce, label + (reduce ? ' lingers with reduced motion' : ' has no exit'))
    if (reduce) return exit
    assert.equal(exit.inert, 'none', label + ' still takes clicks')
    assert.equal(exit.hidden, 'true', label + ' is still announced')
    assert.ok(exit.moving, label + ' leaves without motion')
    return exit
  }
  // With motion the start is awaited. Without, a few frames must pass in silence.
  const enters = async (selector, name, pseudo = '') => {
    const began = await page.evaluate(
      async ([selector, name, pseudo, frames]) => {
        const seen = () =>
          window.started.some(
            (a) =>
              a.name.startsWith(name) &&
              a.pseudo === pseudo &&
              a.el.isConnected &&
              a.el.matches(selector),
          )
        for (let i = 0; i < frames && !seen(); i++) await new Promise(requestAnimationFrame)
        return seen()
      },
      [selector, name, pseudo, reduce ? 4 : 120],
    )
    const what = selector + pseudo
    assert.equal(began, !reduce, reduce ? what + ' moves with reduced motion' : what + ' has no ' + name)
  }
  try {
    await page.goto(origin)
    await page.locator('.spot').waitFor()
    await enters('.view', 'm-rise')
    await shot('home-entering')
    await pause(500)
    await shot('home')
    assert.equal(
      await page.evaluate(() => window.started.filter((a) => a.el.matches('.view')).length),
      reduce ? 0 : 1,
      'loading restarts the first view',
    )

    phase = 'page change'
    const openMenu = async () => {
      if (!mobile) return
      await button('Open menu').click()
      await page.locator('.sidebar.drawer').waitFor()
      await pause(90)
      await shot('drawer-opening')
    }
    await openMenu()
    const home = await page.locator('.view').elementHandle()
    await page.locator('nav').getByRole('link', { name: 'Songs', exact: true }).click()
    await page.locator('main h1', { hasText: 'Songs' }).waitFor()
    assert.equal(await home.evaluate((el) => el.isConnected), false, 'each page enters fresh')
    await enters('.view', 'm-rise')
    if (mobile) {
      // The menu slides away. Its shade stops blocking the page immediately.
      await leaves('.shade', 'menu shade')
      await page.waitForFunction(
        () => getComputedStyle(document.querySelector('.sidebar')).visibility === 'hidden',
      )
    }
    await shot('songs')
    const view = await page.locator('.view').elementHandle()
    await page.locator('.sort select').selectOption('Title')
    await page.waitForFunction(() => new URLSearchParams(location.search).get('sort') === 'title')
    assert.ok(await view.evaluate((el) => el.isConnected), 'sorting keeps the page in place')

    phase = 'dialog'
    const more = button('More for Opening')
    // Safari leaves a clicked button unfocused. Open from the keyboard instead.
    await more.focus()
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog')
    await dialog.waitFor()
    await enters('dialog.modal', 'm-modal-in')
    await pause(60)
    await shot('dialog-entering')
    await pause(400)
    await shot('dialog')
    await dialog.getByRole('button', { name: 'Close dialog' }).click()
    // The page answers before the exit ends: no role, no focus trap, no hit target.
    assert.equal(await page.getByRole('dialog').count(), 0)
    const closed = await leaves('dialog.modal', 'dialog')
    if (!reduce) assert.equal(closed.open, false, 'only a picture of the dialog fades')
    assert.ok(await more.evaluate((el) => el === document.activeElement), 'focus returns')
    // Asking for the same dialog during its exit opens a new one. The page
    // presses again in the very step it lets go of the first dialog.
    await more.click()
    await dialog.getByRole('button', { name: 'Close dialog' }).waitFor()
    const leaving = await more.evaluate(
      (opener) =>
        new Promise((done) => {
          const watch = new MutationObserver(() => {
            if (document.querySelector('dialog.modal[open]')) return
            watch.disconnect()
            done(!!document.querySelector('.exit[data-leaving] > dialog.modal'))
            opener.click()
          })
          watch.observe(document.body, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ['open', 'data-leaving'],
          })
          document.querySelector('dialog.modal [aria-label="Close dialog"]').click()
        }),
    )
    assert.equal(leaving, !reduce, 'the second press must land during the exit')
    await dialog.getByRole('button', { name: 'Close dialog' }).waitFor()
    assert.deepEqual(
      await page.locator('dialog.modal').evaluateAll((all) => all.map((d) => d.open)),
      [true],
    )
    await page.keyboard.press('Escape')
    await page.locator('dialog.modal').waitFor({ state: 'detached' })
    // Swapping one dialog for the next must not wait for an exit.
    if (mobile) await button('Open menu').click()
    await page.locator('.local').click()
    await dialog.getByRole('button', { name: 'Import music' }).click()
    await dialog.locator('.file').waitFor()
    assert.equal(await page.locator('dialog.modal').count(), 1)
    await page.keyboard.press('Escape')
    await page.locator('dialog.modal').waitFor({ state: 'detached' })

    phase = 'feedback'
    const like = page.locator('.songRow', { hasText: 'Opening' }).locator('.heart')
    await like.click()
    await enters('.heart > svg', 'm-heart')
    await button('Unlike Opening').waitFor()
    await page.waitForFunction(
      () => !document.querySelector('.heart[data-pop]'),
      null,
      { timeout: 2000 },
    )
    await button('Queue Opening').click()
    const toast = page.locator('.toast')
    await toast.waitFor()
    await pause(60)
    await shot('toast-entering')
    await pause(400)
    await shot('toast')

    phase = 'queue sheet'
    await button('Play queue').click()
    const sheet = page.locator('.songQueue.sq-bottom')
    await sheet.waitFor()
    // The queue repeats the message itself, so the floating copy leaves.
    await leaves('.toast', 'toast')
    await sheet.locator('.sq-up').waitFor()
    assert.equal(await sheet.locator('.sq-up[data-arrived]').count(), 0, 'old rows do not arrive')
    await shot('queue')
    await sheet.getByRole('button', { name: 'Close queue' }).click()
    await leaves('.songQueue', 'queue sheet')

    phase = 'stage'
    await page.locator('.songRow .music-play', { hasText: 'Quiet & Bright' }).click()
    const stage = page.locator('.cp-stage')
    await stage.waitFor()
    await enters('.cp-stage', 'cp-in')
    await pause(70)
    await shot('stage-entering')
    await page.locator('.cp-lyric').first().waitFor()
    await stage.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)))
    await shot('stage')
    if (mobile) {
      await button('Vocal mixer').click()
      await page.locator('.cp-mix').waitFor()
      await enters('.cp-mix', 'm-dock-')
      await pause(70)
      await shot('dock-entering')
    }
    await button('Minimize player').click()
    const bar = page.locator('.cp-mini')
    await bar.waitFor()
    // One element becomes the bar. Nothing of the stage may remain to block it.
    assert.equal(await stage.count(), 0)
    assert.equal(await bar.getAttribute('data-from-stage'), 'true')
    // The stage's backdrop falls away behind the bar and never takes a click.
    await enters('.cp-mini', 'm-curtain', '::after')
    const curtain = await bar.evaluate((el) => {
      const style = getComputedStyle(el, '::after')
      return style.content === 'none' ? null : style.pointerEvents
    })
    assert.equal(curtain, reduce ? null : 'none')
    await pause(70)
    await shot('stage-leaving')
    await pause(180)
    await shot('stage-leaving-late')
    if (!reduce)
      await page.waitForFunction(
        () => getComputedStyle(document.querySelector('.cp-mini'), '::after').visibility === 'hidden',
      )
    await shot('bar')

    phase = 'playing'
    const transport = bar.locator('.cp-play:is([aria-label="Play"], [aria-label="Pause"])')
    await transport.waitFor()
    if ((await transport.getAttribute('aria-label')) === 'Play') await transport.click()
    await bar.getByRole('button', { name: 'Pause', exact: true }).waitFor()
    const mark = page.locator('.songRow[aria-current=true] .info strong svg')
    await mark.waitFor()
    // The mark on the playing song stays still. A level meter that began
    // moving as playback started made WebKit stall more often in cover-accent.mjs.
    assert.equal(await mark.evaluate((el) => el.getAnimations({ subtree: true }).length), 0)
    // A loop may only move or fade a whole element. One that redraws every
    // frame keeps the page busy for as long as it runs.
    const loops = await page.evaluate(() =>
      document.getAnimations().flatMap((a) => {
        const { target } = a.effect
        if (a.effect.getComputedTiming().iterations !== Infinity) return []
        const redraws = new Set(a.effect.getKeyframes().flatMap((frame) => Object.keys(frame)))
        for (const key of ['offset', 'computedOffset', 'easing', 'composite', 'transform', 'opacity'])
          redraws.delete(key)
        const box = !(target instanceof SVGElement) || target instanceof SVGSVGElement
        return box && !redraws.size ? [] : [a.animationName]
      }),
    )
    assert.deepEqual(loops, [])
    await shot('playing')
    await bar.getByRole('button', { name: 'Pause', exact: true }).click()
    await mark.waitFor({ state: 'detached' })
    assert.deepEqual(errors, [])
  } catch (error) {
    const where = [engine, mobile ? 'mobile' : 'desktop', reduce ? 'reduced motion' : 'motion']
    error.message = where.join(' ') + ' · ' + phase + ': ' + error.message
    throw error
  } finally {
    await page.close()
  }
}

for (const type of [chromium, webkit]) {
  const browser = await type.launch()
  try {
    for (const mobile of [false, true])
      for (const reduce of [false, true]) await run(browser, mobile, reduce)
  } finally {
    await browser.close()
  }
}
console.log('Entrances and exits passed with and without motion in Chromium and WebKit')
