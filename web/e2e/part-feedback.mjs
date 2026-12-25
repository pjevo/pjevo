// [BUNDLE=/path/to/build] node e2e/part-feedback.mjs
// All requests, including feedback and undo, stay inside the fixture.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'http://127.0.0.1:53297'
const song = {
  id: 'group',
  title: 'Group',
  artist: 'Fixture',
  status: 'ready',
  stage: 'Ready',
  duration: 130,
  hasLyrics: true,
  hasStems: true,
  cover: null,
}
// Unsigned 8-bit mono silence at 8 kHz.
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

async function run(engine, discovery) {
  const mobile = engine === webkit
  const browser = await engine.launch({ headless: true })
  try {
    const page = await browser.newPage({
      viewport: mobile ? { width: 390, height: 845 } : { width: 1280, height: 840 },
      hasTouch: mobile,
      isMobile: mobile,
      serviceWorkers: 'block',
      reducedMotion: 'reduce',
    })
    page.setDefaultTimeout(6000)
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'mediaSession', { value: undefined })
      // This repair test checks the pitch cache, so include the lead in the mix.
      localStorage.setItem('pjevo.level.0', '25')
    })
    if (discovery)
      await page.addInitScript(() => {
        // A saved group and the same recording queued for another performance.
        if (localStorage.getItem('pjevo.roster')) return
        localStorage.setItem('pjevo.queue', JSON.stringify(['group']))
        localStorage.setItem(
          'pjevo.roster',
          JSON.stringify({ enabled: true, names: ['Ana', 'Leo'] }),
        )
      })
    const errors = [],
      votes = []
    let audio = 0,
      plays = 0,
      job = null
    const feedback = '/api/songs/group/feedback'
    page.on('pageerror', (e) => errors.push(e.message))
    await page.route('**/*', (r) => {
      const req = r.request()
      const { pathname: p, origin: host } = new URL(req.url())
      if (host !== origin) return r.abort()
      const reply = (json) => r.fulfill({ json })
      const status = () => reply({ good: 0, bad: votes.length, job })
      if (req.method() === 'POST') {
        if (p === '/api/queue/events') return reply({ ok: true })
        if (p === '/api/songs/group/played') {
          plays++
          return reply({ ok: true })
        }
        if (p === feedback) {
          votes.push(req.postDataJSON())
          job = {
            id: 'repair' + votes.length,
            songId: song.id,
            status: discovery && votes.length === 2 ? 'processing' : 'applied',
            reasons: ['wrong_part'],
            previewAudio: false,
            previewLyrics: false,
            previewParts: true,
            position: votes.at(-1).position,
          }
          return status()
        }
        if (p === feedback + '/revert' && req.postDataJSON().jobId === job?.id) {
          job = { ...job, status: 'reverted' }
          return status()
        }
      }
      if (req.method() === 'GET') {
        if (req.isNavigationRequest()) return r.fulfill({ path: path.join(root, 'index.html') })
        if (p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
          return r.fulfill({ path: path.join(root, p.slice(1)) })
        if (p === '/clip.wav') {
          audio++
          return r.fulfill({ contentType: 'audio/wav', body: clip })
        }
        if (p === '/api/health') return reply({ offline: true, languageReports: discovery })
        if (p === '/api/suggestions') return reply({ items: [], source: 'library' })
        if (p === '/api/repairs') return reply(job ? [job] : [])
        if (p === feedback) return status()
        const fixed = job?.status === 'applied'
        const item = { ...song, vocalVersion: fixed ? 'fixed' : 'first' }
        if (p === '/api/songs') return reply([item])
        if (p === '/api/songs/group')
          return reply({
            ...item,
            audio: {
              original: '/clip.wav',
              lead: '/clip.wav',
              backing: '/clip.wav',
              instrumental: '/clip.wav',
            },
            lyrics: [
              { start: 0, end: 40, text: 'Verse' },
              { start: 45, end: 80, text: 'Refrain' },
            ],
            singers:
              discovery && !fixed
                ? {
                    count: 1,
                    segments: [{ start: 0, end: 130, singer: 1 }],
                  }
                : {
                    count: 2,
                    segments: [
                      { start: 0, end: 42, singer: fixed ? 2 : 1 },
                      { start: 42, end: 130, singer: fixed ? 1 : 2 },
                    ],
                  },
          })
      }
      errors.push(req.method() + ' ' + p)
      return r.abort()
    })
    const button = (name) => page.getByRole('button', { name, exact: typeof name === 'string' })
    const seek = page.locator('.cp-seek:enabled')
    const time = async () => Number(await seek.inputValue())
    const part = (n) =>
      page
        .locator(n ? '.cp-current[data-part="' + n + '"]' : '.cp-current:not([data-part])')
        .waitFor()
    const initial = discovery ? null : 1
    const mixer = button('Vocal mixer')
    const leadParts = page.locator('.cp-parts')
    const open = button('Report a problem'),
      wrong = button('Wrong vocal part'),
      submit = button('Send report')
    const stamp = page.locator('.fb-stamp')
    await page.goto(origin + '/sing/group')
    await part(initial)
    if (discovery) {
      if ((await mixer.getAttribute('aria-pressed')) !== 'true') await mixer.click()
      assert.equal(await leadParts.count(), 0)
    }
    await seek.fill('12.25')
    await button('Play').click()
    await button('Pause').waitFor()
    const before = await time()
    await open.click()
    await stamp.waitFor()
    const opened = await time()
    const requests = audio
    const options = page.locator('.fb-options button')
    assert.equal(await options.count(), 11)
    assert.equal(await options.locator('svg').count(), 11)
    assert.ok(
      await options.evaluateAll((els) => els.every((el) => el.scrollWidth === el.clientWidth)),
    )
    await wrong.click()
    const pinned = await stamp.textContent()
    await page.waitForFunction(
      (t) => Number(document.querySelector('.cp-seek').value) > t + 1.2,
      opened,
    )
    await page.getByLabel('Feedback note').fill('Different singer here')
    assert.equal(await stamp.textContent(), pinned)
    await submit.click()
    await part(2)
    assert.deepEqual(votes[0].reasons, ['wrong_part'])
    assert.equal(votes[0].note, 'Different singer here')
    assert.ok(votes[0].position >= before - 0.05 && votes[0].position <= opened + 0.1)
    assert.ok((await time()) > opened + 1 && (await button('Pause').isVisible()))
    assert.equal(audio, requests)
    assert.equal(plays, 1)

    await open.click()
    await button('Try fixed song').click()
    await page.locator('.cp-feedback-dock').waitFor({ state: 'hidden' })
    await page.waitForFunction(() => Number(document.querySelector('.cp-seek').value) < 3)
    await button('Pause').waitFor()
    await part(2)
    assert.ok((await time()) < 3)
    if (discovery) {
      if ((await mixer.getAttribute('aria-pressed')) !== 'true') await mixer.click()
      await button('Guide').click()
      await leadParts.locator('summary').click()
      assert.equal(await page.getByLabel('Player 2 name').inputValue(), 'Leo')
      await page.getByLabel('Player 2 name').fill('Max')
      await button('Solo part 1').click()
      assert.equal(await page.getByLabel('Instruments', { exact: true }).inputValue(), '0')
    }
    await seek.fill('14')
    await open.click()
    const replayAudio = audio
    await button('Restore previous version').click()
    await part(initial)
    assert.equal(audio, replayAudio)
    assert.ok((await button('Pause').isVisible()) && (await time()) >= 14)
    await button('Pause').click()
    if (discovery) {
      // Part 1 still exists on undo, but its solo route must not survive.
      await mixer.click()
      assert.equal(await leadParts.count(), 0)
      assert.equal(await page.locator('.cp-part-exit').count(), 0)
      assert.equal(await button('Guide').getAttribute('aria-pressed'), 'true')
      await open.click()
    }
    await stamp.click()
    await wrong.click()
    assert.ok(await submit.isDisabled())
    await seek.fill('24.75')
    await button('Mark current time').click()
    assert.match(await stamp.textContent(), /0:24/)
    await seek.fill('0')
    await button(/Use current time/).click()
    assert.match(await stamp.textContent(), /0:00/)
    await submit.click()
    await page.getByText('Report sent', { exact: true }).waitFor()
    assert.equal(votes[1].position, 0)
    if (discovery) {
      // Complete a background discovery while the queue is already visible.
      const loaded = page.waitForResponse(origin + '/api/songs/group')
      await button('Play queue').click()
      await loaded
      await page.locator('.sq-up').waitFor()
      assert.equal(await page.locator('.sq-players').count(), 0)
      job = { ...job, status: 'applied' }
      for (const row of ['.sq-now', '.sq-up'])
        await page
          .locator(row)
          .getByRole('group', { name: 'Ana · Part 1 / Max · Part 2' })
          .waitFor()
      await page
        .locator('.cp-current .cp-turn-label')
        .getByText('Max', { exact: true })
        .waitFor()
    }
    await part(2)
    // Let WebKit finish loading the pitch worker before navigating away.
    await page.waitForFunction(() =>
      localStorage.getItem('pjevo.pitch.group')?.includes('fixed'),
    )

    await page.goto(origin + '/songs?dialog=details&song=group')
    await button('Bad').click()
    await wrong.click()
    const input = page.getByLabel('Time of wrong vocal part')
    for (const bad of ['', '1:70', '2:11']) {
      await input.fill(bad)
      assert.ok(await submit.isDisabled())
    }
    await input.fill('1:44')
    await submit.click()
    await page.getByRole('dialog', { name: 'Song details' }).waitFor({ state: 'hidden' })
    assert.equal(votes[2].position, 104)
    await page.goto(origin + '/sing/group')
    await open.click()
    await button('Wrong language').click()
    assert.ok(await submit.isDisabled())
    assert.equal(await stamp.count(), 0)
    await page.getByRole('combobox', { name: /Language of the recording/ }).selectOption('hr')
    await submit.click()
    await page.getByText('Report sent', { exact: true }).waitFor()
    assert.deepEqual(votes[3].reasons, [discovery ? 'wrong_language' : 'wrong_words'])
    assert.equal(votes[3].position, undefined)
    assert.equal(votes[3].targetLanguage, discovery ? 'hr' : undefined)
    assert.equal(votes[3].note, discovery ? '' : '[language=hr]')
    assert.deepEqual(errors, [])
    console.log(
      engine.name(),
      discovery ? 'Discovery' : 'Reassignment',
      votes.length,
      'reports and live apply/undo',
    )
  } finally {
    await browser.close()
  }
}
for (const engine of [chromium, webkit]) {
  await run(engine, true)
  await run(engine, false)
}
