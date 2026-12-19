// Run with Playwright installed: node e2e/cover-accent.mjs
// BUNDLE points to a staging build instead of web/dist. All HTTP is mocked.
import { chromium, webkit } from 'playwright'
import assert from 'node:assert/strict'
import path from 'node:path'

const bundle = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53294'
const tracks = ['red', 'blue', 'broken', 'red', null, 'slow', 'blue'].map((color, i) => ({
  id: 's' + i,
  externalId: 'fx' + String(i).padStart(9, '0'),
  title: 'Fixture ' + i,
  artist: 'Sample Artist',
  album: 'Album',
  cover: color && '/art/' + color + '.png',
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
}))
// Match by video ID even when titles or covers differ. The exact-title
// duplicate has a different video ID and must remain unhighlighted.
const searchResults = [6, 0, 6].map((i, index) => ({
  externalId: index === 2 ? 'other000006' : tracks[i].externalId,
  title: index === 2 ? tracks[i].title : 'Fixture video ' + i,
  artist: tracks[i].artist,
  cover: tracks[i === 6 ? 0 : 6].cover,
  duration: tracks[i].duration,
}))

// Silent, mono, 8-bit PCM.
const wav = Buffer.alloc(44 + 60 * 8000, 128)
wav.write('RIFF', 0)
wav.writeUInt32LE(wav.length - 8, 4)
wav.write('WAVEfmt ', 8)
wav.writeUInt32LE(16, 16)
wav.writeUInt16LE(1, 20)
wav.writeUInt16LE(1, 22)
wav.writeUInt32LE(8000, 24)
wav.writeUInt32LE(8000, 28)
wav.writeUInt16LE(1, 32)
wav.writeUInt16LE(8, 34)
wav.write('data', 36)
wav.writeUInt32LE(wav.length - 44, 40)

function init(ids) {
  localStorage.setItem('pjevo.current', JSON.stringify(ids[0]))
  localStorage.setItem('pjevo.queue', JSON.stringify(ids.slice(1)))
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  const rgb = (css) => {
    ctx.fillStyle = '#000'
    ctx.fillStyle = css
    ctx.fillRect(0, 0, 1, 1)
    return Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3))
  }
  window.palette = () => {
    const root = document.querySelector('.cp-root')
    const play = root?.querySelector('.cp-play')
    if (!play) return {}
    const css = getComputedStyle(root)
    const button = getComputedStyle(play)
    const accent = rgb(css.getPropertyValue('--accent').trim())
    const [r, g, b] = accent
    const hue = r > Math.max(g, b) + 35 ? 'red' : b > Math.max(r, g) + 35 ? 'blue' : 'other'
    const kind = accent.join() === '198,250,112' ? 'fallback' : hue
    const bg = rgb(button.backgroundColor)
    const app = getComputedStyle(document.querySelector('.app'))
    const fade =
      app.transitionProperty.includes('--playing-accent') && parseFloat(app.transitionDuration) > 0
    const animateImage = Array.from(root.querySelectorAll('.cp-ambient img')).some((image) =>
      image.getAnimations().some((animation) => animation.playState === 'running'),
    )
    return { kind, accent, bg, fg: rgb(button.color), fade, animateImage }
  }
  window.highlights = (selector) =>
    Array.from(document.querySelectorAll(selector), (row) => {
      const title = row.querySelector('.info strong, .record strong')
      const icon = title.querySelector('svg')
      return {
        id: row.dataset.videoId ?? title.textContent.trim(),
        marked: row.getAttribute('aria-current') === 'true',
        title: rgb(getComputedStyle(title).color).join(),
        icon: icon?.getBoundingClientRect().width
          ? rgb(getComputedStyle(icon).stroke).join()
          : null,
      }
    })
}

function luminance(rgb) {
  return rgb.reduce((sum, v, i) => {
    const s = v / 255
    return (
      sum + [0.2126, 0.7152, 0.0722][i] * (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4)
    )
  }, 0)
}

async function run(browser, engine, reduce) {
  const page = await browser.newPage({
    serviceWorkers: 'block',
    viewport: reduce ? { width: 390, height: 820 } : { width: 1280, height: 840 },
    reducedMotion: reduce ? 'reduce' : 'no-preference',
  })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  const [red, blue] = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 64
    const ctx = canvas.getContext('2d')
    return ['#9b1212', '#12209b'].map((color) => {
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 64, 64)
      return canvas.toDataURL('image/png').split(',')[1]
    })
  })
  await page.addInitScript(
    init,
    tracks.map((s) => s.id),
  )
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  // Keep the delayed response bounded even when an earlier assertion fails.
  const deadline = setTimeout(() => {
    errors.push('late cover timed out')
    release()
  }, 20000)
  await page.route('**/*', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const p = url.pathname
    if (url.origin !== origin) return route.abort()
    if (url.protocol === 'blob:') return route.continue()
    const reply = (json) => route.fulfill({ json })
    if (
      req.method() === 'POST' &&
      (p === '/api/queue/events' || /^\/api\/songs\/s\d+\/played$/.test(p))
    )
      return reply({ ok: true })
    if (req.method() === 'GET') {
      if (p === '/' || p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
        return route.fulfill({ path: path.join(bundle, p === '/' ? 'index.html' : p.slice(1)) })
      if (p === '/api/health') return reply({ offline: false })
      if (p === '/api/search')
        return reply(url.searchParams.get('q') === 'Fixture' ? searchResults : [])
      if (p === '/api/songs') return reply(tracks)
      if (p === '/api/repairs') return reply([])
      const song = tracks.find((s) => p === '/api/songs/' + s.id)
      if (song)
        return reply({
          ...song,
          audio: { original: '/clip.wav' },
          lyrics: song === tracks[1] ? [{ start: 10, end: 15, text: 'First line' }] : [],
        })
      if (p === '/clip.wav') return route.fulfill({ contentType: 'audio/wav', body: wav })
      if (p === '/art/broken.png') return route.fulfill({ status: 404 })
      if (p === '/art/slow.png') await gate
      if (p.startsWith('/art/'))
        return route.fulfill({
          contentType: 'image/png',
          body: Buffer.from(p === '/art/blue.png' ? blue : red, 'base64'),
        })
    }
    errors.push(req.method() + ' ' + p)
    return route.abort()
  })
  let phase = 'initial load'
  const palette = () => page.evaluate(() => window.palette())
  const button = (name) => page.locator('.cp-root').getByRole('button', { name, exact: true })
  const next = async (i) => {
    phase = 'next ' + i
    await button('Next song').click()
    await page.locator('.cp-root .cp-meta').getByText(tracks[i].title, { exact: true }).waitFor()
  }
  const check = async (view, kind) => {
    phase = view + ' ' + kind
    await page.locator('.cp-root.cp-' + view).waitFor()
    await page.waitForFunction((kind) => {
      const { kind: current, bg, accent } = window.palette()
      return (
        current === kind &&
        bg.join() === accent.join() &&
        !document
          .querySelector('.app')
          .getAnimations()
          .some((a) => a.transitionProperty === '--playing-accent')
      )
    }, kind)
    const { accent, bg, fg, fade, animateImage } = await palette()
    assert.deepEqual(accent, bg)
    assert.ok((luminance(bg) + 0.05) / (luminance(fg) + 0.05) >= 4.5, 'play icon contrast')
    assert.equal(fade, !reduce)
    if (reduce) assert.equal(animateImage, false)
    return accent
  }
  const rows = async (section, index, color) => {
    phase = section + (color ? ' playing' : ' paused')
    const shelf = section === 'Home'
    const search = section === 'Search'
    const selector = shelf ? 'main .record' : 'main .songRow'
    const active = color ? [tracks[index].title] : []
    if (search && color) active.push(tracks[index].externalId)
    await page.mouse.move(1, 1)
    await page.waitForFunction(
      ({ selector, count, active, target }) => {
        const list = window.highlights(selector)
        return (
          list.length === count &&
          active.every((id) => list.some((item) => item.id === id)) &&
          list.every((item) =>
            active.includes(item.id)
              ? item.marked && item.title === target && item.icon === target
              : !item.marked && item.title !== target && !item.icon,
          )
        )
      },
      {
        selector,
        count: tracks.length + (search ? searchResults.length : 0),
        active,
        target: (color ?? (await palette()).accent).join(),
      },
    )
  }
  try {
    await page.goto(origin, { waitUntil: 'domcontentloaded' })
    const warm = await check('mini', 'red')
    await button('Open karaoke player').click()
    assert.deepEqual(await check('stage', 'red'), warm)
    await page.evaluate(() => {
      window.accents = new Set()
      function sample() {
        window.accents.add(window.palette().bg.join())
        window.frame = requestAnimationFrame(sample)
      }
      sample()
    })
    await next(1)
    const cool = await check('stage', 'blue')
    const intro = page.locator('.cp-cover-intro')
    await page.locator('.cp-current').waitFor()
    if (!reduce) {
      assert.equal(await intro.getAttribute('src'), tracks[1].cover)
      const cover = await intro.boundingBox()
      const cue = await page.locator('.cp-count').boundingBox()
      assert.ok(cover.width > 0 && cover.y + cover.height <= cue.y)
      await intro.evaluate((img) => img.getAnimations().forEach((a) => a.finish()))
      await intro.waitFor({ state: 'detached' })
    }
    assert.equal(await intro.count(), 0)
    const frames = await page.evaluate(() => {
      cancelAnimationFrame(window.frame)
      return Array.from(window.accents)
    })
    const between = frames.filter((color) => color !== warm.join() && color !== cool.join())
    assert.equal(between.length > 0, !reduce, 'Play button interpolates between cover colors')
    await button('Minimize player').click()
    assert.deepEqual(await check('mini', 'blue'), cool)
    await next(2)
    await page.locator('.cp-mini span.cp-art').waitFor()
    await check('mini', 'fallback')
    await button('Open karaoke player').click()
    await check('stage', 'fallback')
    await next(3)
    await check('stage', 'red')
    await next(4)
    await check('stage', 'fallback')
    await button('Minimize player').click()
    await check('mini', 'fallback')
    await next(5)
    assert.equal(await page.locator('.cp-mini img.cp-art').evaluate((img) => img.complete), false)
    await next(6)
    await check('mini', 'blue')
    phase = 'late red cover'
    clearTimeout(deadline)
    release()
    await page.evaluate(async () => {
      const img = new Image()
      img.src = '/art/slow.png'
      await img.decode()
    })
    await page.waitForTimeout(750)
    assert.deepEqual((await palette()).accent, cool)
    assert.deepEqual((await palette()).bg, cool)
    await rows('Home', 6, cool)
    await button('Pause').click()
    await rows('Home')
    await button('Play').click()
    await rows('Home', 6, cool)
    await page.getByRole('button', { name: 'Ready to sing', exact: true }).click()
    await page.getByRole('heading', { name: 'Songs', exact: true }).waitFor()
    await rows('Songs', 6, cool)
    await page.locator('.search input').fill('Fixture')
    await rows('Search', 6, cool)
    // Both the local and matching music catalog row should share the
    // player's exact color during the fade, even as the active row changes.
    await page.evaluate(() => {
      window.desync = null
      function sample() {
        const color = window.palette().bg.join()
        const active = window.highlights('main .songRow[aria-current="true"]')
        if (active.some((row) => row.title !== color || row.icon !== color))
          window.desync ??= { color, active }
        window.frame = requestAnimationFrame(sample)
      }
      sample()
    })
    await next(0)
    await check('mini', 'red')
    await rows('Search', 0, warm)
    const mismatch = await page.evaluate(() => {
      cancelAnimationFrame(window.frame)
      return window.desync
    })
    assert.deepEqual(mismatch, null)
    await button('Pause').click()
    await rows('Search')
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ engine, reduce, warm, cool, pass: true }))
  } catch (error) {
    release()
    process.exitCode = 1
    console.error(
      JSON.stringify({
        engine,
        reduce,
        phase,
        colors: await palette().catch(() => null),
        rows: await page
          .evaluate(() => window.highlights('main .record, main .songRow'))
          .catch(() => null),
        errors,
        error: error.message.slice(0, 300),
      }),
    )
  } finally {
    clearTimeout(deadline)
    release()
    await page.close()
  }
}

for (const engine of [chromium, webkit]) {
  if (process.env.ENGINE && process.env.ENGINE !== engine.name()) continue
  const browser = await engine.launch({
    headless: true,
    args: engine === chromium ? ['--mute-audio'] : [],
  })
  try {
    await Promise.all([true, false].map((reduce) => run(browser, engine.name(), reduce)))
  } finally {
    await browser.close()
  }
}
