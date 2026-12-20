// Run with Playwright installed: [BUNDLE=/path/to/build] node e2e/count-in.mjs
// All HTTP responses, lyrics and audio come from local fixtures.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53293'
const song = {
  id: 'cue',
  title: 'Count-in',
  artist: 'Fixture',
  status: 'ready',
  stage: 'Ready',
  hasLyrics: true,
  hasStems: false,
  duration: 30,
  cover: null,
}
const lyrics = [
  { start: 0, end: 8, text: '♪' },
  { start: 8, end: 11, text: 'One' },
  { start: 12, end: 17, text: '♫ ♪' },
  { start: 19, end: 22, text: 'Two' },
  { start: 23.8, end: 26, text: 'Three' },
]
const duet = {
  ...song,
  id: 'duet',
  title: 'Handoff',
  hasStems: true,
  audio: {
    original: '/clip.wav',
    lead: '/clip.wav',
    backing: '/clip.wav',
    instrumental: '/clip.wav',
  },
  singers: {
    count: 2,
    segments: [
      { start: 4, end: 10.8, singer: 1 },
      { start: 12, end: 16, singer: 2 },
      { start: 22, end: 26, singer: 1 },
      { start: 29, end: 30, singer: 2 },
    ],
  },
  lyrics: [
    { start: 4, end: 8.8, text: 'First' },
    { start: 9, end: 10.8, text: 'Second' },
    { start: 12, end: 16, text: 'Answer' },
    { start: 22, end: 26, text: 'Return' },
    { start: 29, end: 30, text: 'Finale' },
  ],
}

// Unsigned 8-bit PCM silence, mono at 8 kHz.
const clip = Buffer.alloc(44 + song.duration * 8000, 128)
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

async function run(engine) {
  const name = engine.name()
  const browser = await engine.launch({ headless: true })
  try {
    const page = await browser.newPage({
      viewport: engine === webkit ? { width: 390, height: 820 } : { width: 1280, height: 960 },
      serviceWorkers: 'block',
    })
    await page.addInitScript(() =>
      Object.defineProperty(navigator, 'mediaSession', { value: undefined }),
    )
    page.setDefaultTimeout(5000)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.route('**/*', (route) => {
      const req = route.request()
      const url = new URL(req.url())
      const p = url.pathname
      if (url.origin !== origin) return route.abort()
      if (url.protocol === 'blob:') return route.continue()
      const reply = (json) => route.fulfill({ json })
      if (req.method() === 'POST' && p === '/api/songs/cue/played') return reply({ ok: true })
      if (req.method() === 'GET') {
        if (req.isNavigationRequest())
          return route.fulfill({ path: path.join(root, 'index.html') })
        if (p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
          return route.fulfill({ path: path.join(root, p.slice(1)) })
        if (p === '/api/songs') return reply([song, duet])
        if (p === '/api/songs/duet') return reply(duet)
        if (p === '/api/health') return reply({ offline: true })
        if (p === '/api/repairs') return reply([])
        if (p === '/api/songs/cue')
          return reply({
            ...song,
            lyrics,
            singers: { count: 1, segments: [{ start: 8, end: 26, singer: 1 }] },
            catalogLyrics: lyrics.map((line) =>
              line.start === 19 ? { ...line, start: 18 } : line,
            ),
            alignmentModel: 'Whisper large-v3 turbo',
            audio: { original: '/clip.wav' },
          })
        if (p === '/clip.wav') return route.fulfill({ contentType: 'audio/wav', body: clip })
      }
      errors.push(req.method() + ' ' + p)
      return route.abort()
    })
    await page.goto(origin)
    await page.locator('.cp-mini .cp-pop').click()
    const badge = page.locator('.cp-current .cp-count')
    const preview = page.locator('.cp-current ~ .cp-lyric .cp-count')
    const seek = page.locator('.cp-stage .cp-seek')
    const progress = (target = badge) =>
      target.evaluate((el) => el.style.getPropertyValue('--progress'))
    const checkPrevious = async (expected) => {
      const previous = await badge.evaluate(async (el) => {
        await document.fonts.ready
        const lines = el.closest('.cp-lines')
        const current = el.closest('.cp-current')
        const row = current.previousElementSibling
        const next = current.nextElementSibling
        const transitions = [lines, row, next].flatMap((node) => node.getAnimations())
        await Promise.allSettled(transitions.map((a) => a.finished))
        const style = getComputedStyle(row)
        const ctx = document.createElement('canvas').getContext('2d')
        ctx.fillStyle = style.color
        ctx.fillRect(0, 0, 1, 1)
        ctx.fillStyle = getComputedStyle(next).color
        ctx.fillRect(1, 0, 1, 1)
        const pixels = ctx.getImageData(0, 0, 2, 1).data
        const text = document.createRange()
        text.selectNodeContents(row)
        const rect = text.getBoundingClientRect()
        return {
          text: text.toString(),
          alpha: pixels[3],
          nextAlpha: pixels[7],
          visible:
            style.visibility === 'visible' && Number(style.opacity) > 0 && rect.height > 0,
          inView: rect.top >= el.closest('.cp-lyrics').getBoundingClientRect().top,
          gap: el.getBoundingClientRect().top - rect.bottom,
        }
      })
      assert.equal(previous.text, expected)
      assert.ok(previous.visible && previous.inView, name + ' previous lyric hidden')
      const { alpha, nextAlpha } = previous
      assert.ok(
        alpha > 0 && alpha < nextAlpha && nextAlpha < 255,
        name + ' lyric alpha ' + [alpha, nextAlpha],
      )
      assert.ok(
        previous.gap >= 0,
        name + ' previous lyric overlaps cue by ' + -previous.gap + 'px',
      )
    }
    const check = async (time, expected, label, target = badge) => {
      if (time) await seek.fill(String(time))
      assert.equal(Number(await seek.inputValue()), time)
      if (expected == null)
        return assert.equal(await target.count(), 0, 'unexpected cue at ' + time)
      await target.waitFor()
      const fill = parseFloat(await progress(target))
      assert.ok(Math.abs(fill - expected) < 0.001, name + ' fill at ' + time + ': ' + fill)
      assert.equal((await target.textContent()).trim(), label)
      const clip = await target
        .locator('.cp-count-fill')
        .evaluate((el) => getComputedStyle(el).clipPath)
      const right = clip.match(/^inset\(0(?:px|%)?\s+(?:calc\()?([\d.]+)%/)
      assert.ok(
        Math.abs(Number(right?.[1]) - (100 - expected)) < 0.001,
        name + ' right inset at ' + time + 's: ' + clip,
      )
    }
    await page.locator('.cp-stage .cp-play[aria-label="Play"]:enabled').waitFor()
    await check(0, 0, 'Vocals in 8s')
    assert.equal(await preview.count(), 0, 'the intro takes priority over later breaks')
    assert.equal(await page.locator('.cp-lyric').count(), 3, 'ignore musical-note rows')
    await page.locator('.cp-stage .cp-play').click()
    await page.waitForFunction(
      () =>
        parseFloat(document.querySelector('.cp-count').style.getPropertyValue('--progress')) >
        4,
    )
    await page.locator('.cp-stage .cp-play[aria-label="Pause"]').click()
    await page.locator('.cp-stage .cp-play[aria-label="Play"]').waitFor()
    const paused = await progress()
    await page.waitForTimeout(200)
    assert.equal(await progress(), paused)
    await check(4, 50, 'Vocals in 4s')
    const pulse = () => badge.evaluate((el) => getComputedStyle(el).boxShadow !== 'none')
    const beat = () =>
      badge.evaluate((el) => {
        const shadow = getComputedStyle(el).boxShadow
        const lengths = Array.from(shadow.matchAll(/(-?[\d.]+(?:e[+-]?\d+)?)px/gi), (m) =>
          Number(m[1]),
        )
        const boxes = [el, el.querySelector('.cp-count-label > span')].map((node) => {
          const { x, y, width, height } = node.getBoundingClientRect()
          return [x, y, width, height]
        })
        return { lengths, boxes }
      })
    assert.equal(await pulse(), false)
    for (const t of [5.25, 6.25, 7.25]) {
      await seek.fill(String(t))
      const peak = await beat()
      // Zero offsets for the ring and halo. Only spread and blur should change.
      assert.deepEqual(peak.lengths.slice(0, 7), [0, 0, 0, 5, 0, 0, 22])
      await page.waitForTimeout(100)
      assert.deepEqual(await beat(), peak, 'pulse must pause with playback')
      await seek.fill(String(t + 0.5))
      const rest = await beat()
      assert.ok(
        rest.lengths.every((n) => Math.abs(n) < 0.01),
        'glow should subside',
      )
      assert.deepEqual(rest.boxes, peak.boxes, 'pulse moved the badge or its text')
    }
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await seek.fill('6.25')
    assert.equal(await pulse(), false)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await check(7, 87.5, 'Vocals in 1s')
    await check(8)
    // The next entry is already on screen at 8s, three seconds before the break.
    await check(8, 0, 'Vocals in 11s', preview)
    await check(9, 100 / 11, 'Vocals in 10s', preview)
    assert.equal(await page.locator('[aria-current=true].cp-lyric').textContent(), 'One')
    const placement = await preview.evaluate(async (el) => {
      const row = el.closest('.cp-lyric')
      const active = row.previousElementSibling
      await Promise.allSettled(row.getAnimations().map((a) => a.finished))
      const text = document.createRange()
      text.selectNodeContents(active)
      const box = el.getBoundingClientRect()
      const above = text.getBoundingClientRect().bottom
      text.selectNodeContents(row.lastChild)
      return {
        between: above <= box.top && box.bottom <= text.getBoundingClientRect().top,
        dimmed: getComputedStyle(row).color === getComputedStyle(row.nextElementSibling).color,
      }
    })
    assert.deepEqual(placement, { between: true, dimmed: true })
    await page.locator('.cp-stage .cp-play').click()
    await page.waitForFunction(() =>
      parseFloat(document.querySelector('.cp-count').style.getPropertyValue('--progress')) > 10,
    )
    await page.locator('.cp-stage .cp-play[aria-label="Pause"]').click()
    await page.locator('.cp-stage .cp-play[aria-label="Play"]').waitFor()
    const pausedPreview = await progress(preview)
    await page.waitForTimeout(200)
    assert.equal(await progress(preview), pausedPreview)
    await check(10, 200 / 11, 'Vocals in 9s', preview)
    await check(11, 300 / 11, 'Vocals in 8s') // focus changes without resetting the meter
    await check(15, 700 / 11, 'Vocals in 4s')
    await checkPrevious('One')
    await seek.fill('17.25')
    assert.equal(await pulse(), true)
    await checkPrevious('One')
    await check(19)
    await check(23) // only 1.8s between lines
    assert.equal(await preview.count(), 0)
    await check(9, 100 / 11, 'Vocals in 10s', preview) // backward seek
    await check(13, 500 / 11, 'Vocals in 6s')
    const beforeReload = await progress()

    // Reload restores the paused performance without another click or seek.
    assert.equal(new URL(page.url()).pathname, '/sing/cue')
    await page.reload()
    await page.locator('.cp-stage .cp-play[aria-label="Play"]:enabled').waitFor()
    assert.equal(Number(await seek.inputValue()), 13)
    assert.equal(await progress(), beforeReload)
    assert.equal((await badge.textContent()).trim(), 'Vocals in 6s')

    // At the same paused position, the catalog line starts one second earlier.
    const mixer = page.getByRole('button', { name: 'Vocal mixer', exact: true })
    if ((await mixer.getAttribute('aria-pressed')) !== 'true') await mixer.click()
    const timing = page.locator('.cp-lyrics-tools')
    // The cue has just the original recording. Only relevant controls should appear.
    assert.doesNotMatch(
      await page.locator('.cp-mix').innerText(),
      /1 lead part estimated|one audio track|Vocal controls need separated audio/i,
    )
    assert.equal(await page.locator('.cp-mix :is(.cp-parts, .cp-presets, .cp-stem)').count(), 0)
    assert.doesNotMatch(await timing.innerText(), /Lyric timing/i)
    const delayLabels = timing.getByText('Lyric delay', { exact: true })
    assert.ok(
      await delayLabels.evaluateAll(
        (els) => els.length > 0 && els.every((el) => el.closest('.cp-fader-text')),
      ),
      'Lyric delay appears only inside the fader',
    )
    const compare = timing.getByRole('group', { name: 'Compare lyric timing' })
    const aligned = compare.getByRole('button', { name: 'Aligned', exact: true })
    const catalog = compare.getByRole('button', { name: 'Catalog', exact: true })
    for (const [active, inactive, seconds] of [
      [aligned, catalog, 6],
      [catalog, aligned, 5],
    ]) {
      assert.equal(await active.getAttribute('aria-pressed'), 'true')
      assert.equal(await inactive.getAttribute('aria-pressed'), 'false')
      assert.ok(await active.locator('svg').isVisible())
      assert.ok(await inactive.locator('svg').isVisible())
      assert.equal(await timing.getByRole('status').count(), 0)
      assert.doesNotMatch(await timing.innerText(), /Whisper|(?:Line|Word) timing/i)
      assert.equal((await badge.textContent()).trim(), 'Vocals in ' + seconds + 's')
      await inactive.click()
    }
    assert.equal(await aligned.getAttribute('aria-pressed'), 'true')
    assert.equal(await progress(), beforeReload)
    await check(9, 100 / 11, 'Vocals in 10s', preview)
    await catalog.click()
    await check(9, 10, 'Vocals in 9s', preview)
    const delay = timing.getByRole('slider', { name: 'Lyric delay' })
    await delay.press('ArrowRight')
    assert.equal(await delay.inputValue(), '10')
    await check(9, 9.9, 'Vocals in 10s', preview)
    await delay.fill('100')
    await check(9, 9, 'Vocals in 10s', preview)
    await delay.fill('-100')
    await check(9, 11, 'Vocals in 9s', preview)

    // A direct link selects a new recording and starts at the beginning.
    await page.goto(origin + '/sing/duet?panel=mixer')
    await page.locator('.cp-stage .cp-play[aria-label="Play"]:enabled').waitFor()
    assert.equal(await page.getByRole('button', { name: 'Vocal mixer', exact: true }).getAttribute('aria-pressed'), 'true')
    await check(0, 0, 'Part 1 · Vocals in 4s')
    const next = page.locator('.cp-current .cp-turn-next')
    const label = page.locator('.cp-current .cp-turn-label')
    const background = (el) => el.evaluate((node) => getComputedStyle(node).backgroundColor)
    const handoff = (time, percent, text) => check(time, percent, text, next)
    await check(2, 50, 'Part 1 · Vocals in 2s')
    assert.equal(await pulse(), false, 'short intro should stay still')
    assert.equal(await next.count(), 0)
    await handoff(6.9)
    await handoff(7, 0, 'Part 2 in 5s')
    await handoff(8, 20, 'Part 2 in 4s')
    if (engine === webkit) {
      // The mixer leaves room for two upcoming rows on this phone.
      assert.equal(await preview.count(), 0)
      await check(9, 0, 'Part 1 · Vocals in 13s', preview)
      await check(9.5, 50 / 13, 'Part 1 · Vocals in 13s', preview)
    }
    await handoff(9.5, 50, 'Part 2 in 3s') // same 5s window on the second line
    assert.equal((await label.textContent()).trim(), 'Part 1')
    if ((await mixer.getAttribute('aria-pressed')) !== 'true') await mixer.click()
    await page.locator('.cp-parts summary').click()
    const part2 = await page
      .locator('.cp-part-row .cp-part-label')
      .nth(1)
      .evaluate((el) => getComputedStyle(el).color)
    assert.equal(await background(next.locator('.cp-count-fill')), part2)
    assert.notEqual(await background(label), part2)
    await page.getByRole('button', { name: 'Sing part 2' }).click()
    await mixer.click()
    await handoff(9.5, 50, 'Your turn in 3s')
    // Let the resize observer account for the extra space after closing the mixer.
    await page.waitForFunction(() =>
      parseFloat(document.querySelector('.cp-count').style.getPropertyValue('--progress')) > 30,
    )
    // A different singer enters before the upcoming break, two rows down.
    await check(9.5, 550 / 18, 'Part 1 · Vocals in 13s', preview)
    assert.equal(await page.locator('.cp-current + .cp-lyric + .cp-lyric .cp-count').count(), 1)
    await handoff(11.5, 90, 'Your turn in 1s') // 1.2s pause before the handoff
    assert.equal((await label.textContent()).trim(), 'Part 1')
    assert.equal(await badge.count(), 0)
    await handoff(12)
    assert.equal((await label.textContent()).trim(), 'Part 2 · Your turn')
    assert.equal(await background(label), part2)
    await check(13, 50, 'Part 1 · Vocals in 9s', preview)
    await check(19, 1500 / 18, 'Part 1 · Vocals in 3s')
    await checkPrevious('Answer')
    assert.equal(await next.count(), 0)
    await check(25, 300 / 7, 'Your turn · Vocals in 4s', preview)
    assert.equal(await next.count(), 0, 'avoid duplicate timers for the same handoff')
    assert.equal(await background(preview.locator('.cp-count-fill')), part2)
    await check(26.5, 450 / 7, 'Your turn · Vocals in 3s')
    assert.equal(await pulse(), false, 'short handoff should stay still')
    await check(29)
    assert.equal(await preview.count(), 0)
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ engine: name, pass: true }))
  } finally {
    await browser.close()
  }
}

for (const engine of [chromium, webkit]) await run(engine)
