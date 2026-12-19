import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Listening } from '../src/listening.ts'

function browser(t, respond = ({ elapsedMs }) => Response.json({ listenedMs: 2000 + elapsedMs })) {
  const calls = []
  const events = []
  const page = new EventTarget()
  page.addEventListener('pjevo:listening', ({ detail }) => events.push(detail))
  globalThis.window = page
  t.after(() => delete globalThis.window)
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body)
    calls.push({ url, ...body, method: options.method, keepalive: options.keepalive })
    return respond(body, calls.length)
  })
  return { meter: new Listening(), calls, events }
}

test('resume, suspension, scrubbing and pause count only advancing audio', async (t) => {
  const { meter, calls, events } = browser(t)
  meter.checkpoint(90, true) // loading a saved position
  meter.start('a', 90, 2000)
  meter.checkpoint(90, true) // suspended
  meter.checkpoint(94)
  meter.checkpoint(94)
  meter.stop(94.25, false)
  for (let i = 0; i < 100; i++) {
    meter.start('a', i, 2000)
    meter.stop(i + 0.005, false)
  }
  assert.equal(calls.length, 0)
  meter.start('a', 7, 2000)
  meter.stop(8.25)
  meter.checkpoint(52, true) // paused seek
  await setImmediate()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], {
    url: '/api/songs/a/listening',
    session: calls[0].session,
    elapsedMs: 6000,
    method: 'POST',
    keepalive: true,
  })
  assert.deepEqual(events, [{ id: 'a', listenedMs: 8000 }])
})

test('periodic and pagehide checkpoints, repeats and revisits share per-song totals', (t) => {
  const { meter, calls } = browser(t)
  meter.start('a', 0, 0)
  for (let i = 1; i <= 12; i++) meter.checkpoint(i)
  meter.checkpoint(12.5, true)
  meter.checkpoint(12.5, true)
  meter.stop(15) // natural end
  meter.start('a', 0, 0)
  meter.stop(2)
  meter.start('b', 60, 0)
  meter.stop(61)
  meter.start('a', 9, 0)
  meter.stop(10)
  assert.deepEqual(calls.map((c) => c.elapsedMs), [10000, 12500, 15000, 17000, 1000, 18000])
  assert.equal(calls[4].url, '/api/songs/b/listening')
  assert.equal(new Set(calls.map((c) => c.session)).size, 1)
  assert.match(calls[0].session.replaceAll('-', ''), /^[\da-f]{12}4[\da-f]{3}[89ab][\da-f]{15}$/i)
  const nextPage = new Listening()
  nextPage.start('a', 10, 18000)
  nextPage.stop(11)
  assert.notEqual(calls.at(-1).session, calls[0].session)
  assert.equal(calls.at(-1).elapsedMs, 1000)
})

test('missing totals disable reports, failed reports retry without duplicating playback', async (t) => {
  const { meter, calls, events } = browser(t, ({ elapsedMs }, count) => {
    if (count === 1) throw Error('offline')
    if (count === 2) return Response.json({ listenedMs: null })
    return Response.json({ listenedMs: elapsedMs })
  })
  meter.start('old', 0)
  meter.stop(40)
  assert.equal(calls.length, 0)
  meter.start('new', 0, 0)
  meter.checkpoint(10)
  await setImmediate()
  for (let i = 11; i < 14; i++) meter.checkpoint(i)
  meter.stop(14)
  await setImmediate()
  assert.deepEqual(events, [])
  meter.retry()
  await setImmediate()
  meter.retry()
  assert.deepEqual(calls.map((c) => c.elapsedMs), [10000, 14000, 14000])
  assert.deepEqual(events, [{ id: 'new', listenedMs: 14000 }])
})

test('a late response cannot reduce the last reported listening total', async (t) => {
  let release
  const pending = new Promise((resolve) => (release = resolve))
  const { meter, events } = browser(t, ({ elapsedMs }, count) =>
    count === 1 ? pending : Response.json({ listenedMs: elapsedMs }),
  )
  meter.start('a', 0, 0)
  meter.checkpoint(10)
  meter.stop(11)
  await setImmediate()
  release(Response.json({ listenedMs: 10000 }))
  await setImmediate()
  assert.deepEqual(events, [{ id: 'a', listenedMs: 11000 }])
})
