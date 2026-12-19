// [BUNDLE=/path/to/build] node e2e/queue-sync.mjs
// Two tabs of one synthetic browser profile. No local server or library calls.
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium, webkit } from 'playwright'

const root = path.resolve(process.env.BUNDLE || path.join(import.meta.dirname, '../dist'))
const origin = 'https://queue.test'
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const initial = ['a', 'b', 'c']
const queue = (page) => page.evaluate(() => JSON.parse(localStorage['pjevo.queue']))
async function test(browser) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    storageState: {
      cookies: [],
      origins: [
        {
          origin,
          localStorage: [
            // Start with an existing library. The very first sync must keep
            // its identity, and clearing the queue must survive a reload.
            { name: 'chorus.queue', value: JSON.stringify([...initial, 'gone', 'later']) },
            { name: 'chorus.queueSession', value: JSON.stringify('a'.repeat(32)) },
          ],
        },
      ],
    },
  })
  const writes = [],
    errors = []
  let enabled = true,
    disconnected = false,
    release
  let tracks = [...initial, 'later']
  const first = new Promise((resolve) => (release = resolve))
  async function check(action, ids) {
    for (let i = 0; i < 100 && !writes.length; i++) await delay(20)
    const value = writes.shift()
    assert.equal(value?.action, action)
    assert.deepEqual(value.queue, ids)
    assert.match(value.eventId, /^[A-Za-z0-9_-]+$/)
    seen.push(value)
  }
  const seen = []
  context.setDefaultTimeout(5000)
  context.on('page', (tab) => tab.on('pageerror', (e) => errors.push(e.message)))
  await context.route('**/*', async (route) => {
    const req = route.request()
    const { origin: host, pathname: p } = new URL(req.url())
    if (host !== origin) return route.abort()
    const reply = (json, status = 200) => route.fulfill({ json, status })
    if (req.method() === 'GET') {
      if (req.isNavigationRequest())
        return route.fulfill({ path: path.join(root, 'index.html') })
      if (p.startsWith('/assets/') || p === '/mark.svg' || p === '/spotlight.png')
        return route.fulfill({ path: path.join(root, p.slice(1)) })
      if (p === '/api/health') {
        if (disconnected) return reply({}, 503)
        return reply({ offline: true, queuePriority: enabled || undefined })
      }
      if (p === '/api/repairs') return reply([])
      if (p === '/api/suggestions')
        return reply({ items: [], source: 'library', hasMore: false })
      if (p === '/api/songs')
        return reply(
          tracks.map((id) => ({
            id,
            title: 'Track ' + id,
            artist: 'Fixture',
            cover: null,
            duration: 120,
            status: id === 'later' ? 'requested' : 'processing',
            stage: 'Queued',
            progress: 0,
          })),
        )
    }
    if (req.method() === 'POST' && p === '/api/queue/events') {
      writes.push(req.postDataJSON())
      if (!seen.length && writes.length === 1) await first
      return reply({ accepted: true })
    }
    errors.push(req.method() + ' ' + p)
    return route.abort()
  })
  const url = origin + '/requests?queue=up'
  const tab = await context.newPage()
  await tab.clock.install()
  try {
    await tab.goto(url)
    await check('sync', initial)
    assert.equal(seen[0].sessionId, 'a'.repeat(32))
    assert.deepEqual(await queue(tab), initial)
    await tab.getByRole('button', { name: /Reorder Track a/ }).press('ArrowDown')
    const moved = ['b', 'a', 'c']
    assert.deepEqual(await queue(tab), moved)
    await delay(80)
    assert.deepEqual(writes, [], 'move must wait for restore')
    release()
    await check('move', moved)

    const other = await context.newPage()
    await other.goto(url)
    await check('sync', moved)
    await other.getByRole('button', { name: 'Remove Track b from queue' }).click()
    await check('remove', ['a', 'c'])
    await tab.getByRole('button', { name: /Reorder Track a, position 1 of 2/ }).waitFor()
    await tab.clock.fastForward(61_000)
    await check('sync', ['a', 'c'])
    await delay(150)
    assert.deepEqual(writes, [], 'one heartbeat for a shared profile')
    await other.close()

    disconnected = true
    await tab.clock.fastForward(2_000)
    await tab.locator('main .err').waitFor()
    disconnected = false
    await tab.clock.fastForward(2_000)
    await check('sync', ['a', 'c'])
    tracks = ['c', 'later']
    await delay(100)
    await tab.clock.fastForward(2_000)
    await check('sync', ['c'])
    assert.deepEqual(await queue(tab), ['c'])
    await tab.getByRole('button', { name: 'Clear queue' }).click()
    await check('clear', [])
    await tab.clock.fastForward(70_000)
    await delay(100)
    assert.deepEqual(writes, [], 'no heartbeat for an empty queue')
    await tab.reload()
    await check('sync', [])
    assert.equal(new Set(seen.map((e) => e.sessionId)).size, 1)
    assert.equal(new Set(seen.map((e) => e.eventId)).size, seen.length)
    assert.match(seen[0].sessionId, /^[a-f0-9]{32}$/)

    enabled = false
    await tab.evaluate(() => localStorage.setItem('pjevo.queue', JSON.stringify(['c'])))
    await tab.reload()
    const clear = tab.getByRole('button', { name: 'Clear queue' })
    await clear.waitFor()
    await tab.clock.fastForward(61_000)
    await clear.click()
    await check('clear', [])
    assert.deepEqual(writes, [], 'no new actions without queuePriority')
    assert.deepEqual(errors, [])
    console.log(browser.browserType().name(), 'queue sync passed')
  } finally {
    release()
    await context.close()
  }
}
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch()
  try {
    await test(browser)
  } finally {
    await browser.close()
  }
}
