import assert from 'node:assert/strict'
import test from 'node:test'
import { updateAccount } from '../src/account.ts'
import { fetchLibrary } from '../src/libraryPoll.ts'

function fixture(t) {
  globalThis.window = new EventTarget()
  t.after(() => delete globalThis.window)
  updateAccount({ id: 'guest', reviewer: false })
  const calls = { songs: 0, health: 0, requests: 0 }
  const data = {
    health: { hosted: true },
    songs: [{ id: 'a', status: 'processing', requestedByMe: true }],
    requests: { songs: ['a'], repairs: [] },
  }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.headers.get('X-Pjevo-Account'), 'guest')
    const key = url.slice('/api/'.length)
    calls[key]++
    return Response.json(data[key])
  })
  return { calls, data }
}

for (const interval of [450, 1200]) {
  test(`one minute of hosted preparation at ${interval}ms keeps progress live`, async (t) => {
    const { calls, data } = fixture(t)
    let now = 0, last
    t.mock.method(performance, 'now', () => now)
    for (; now < 60_000; now += interval) {
      data.songs[0].progress = Math.floor(now / 600)
      last = await fetchLibrary(last)
      assert.equal(last.items[0].progress, data.songs[0].progress)
    }
    assert.deepEqual(calls, { songs: Math.ceil(60_000 / interval), health: 5, requests: 5 })
  })
}

test('membership, permissions, ownership and completion refresh history immediately', async (t) => {
  const { calls, data } = fixture(t)
  let last = await fetchLibrary()
  for (const change of [{ canCancel: true }, { requestedByMe: false }, { status: 'ready' }]) {
    Object.assign(data.songs[0], change)
    last = await fetchLibrary(last)
  }
  data.songs = []
  data.requests.songs = []
  last = await fetchLibrary(last)
  assert.deepEqual(last.overview.songs, [])
  assert.deepEqual(calls, { songs: 5, health: 1, requests: 5 })
})

test('queued and processing repairs keep polling through the final result', async (t) => {
  const { calls, data } = fixture(t)
  let last
  for (const status of ['queued', 'processing', 'applied', 'applied']) {
    data.requests.repairs = [{ id: 'fix', songId: 'a', status }]
    last = await fetchLibrary(last)
    assert.equal(last.overview.repairs[0].status, status)
  }
  assert.deepEqual(calls, { songs: 4, health: 1, requests: 3 })
})

test('fresh reads on explicit refresh, account or role mismatch, and desktop polls', async (t) => {
  const { calls, data } = fixture(t)
  const stale = await fetchLibrary()
  data.requests.songs = []
  for (const previous of [undefined, { ...stale, owner: 'other' }, { ...stale, reviewer: true }]) {
    assert.deepEqual((await fetchLibrary(previous)).overview.songs, [])
  }
  data.health.hosted = false
  await fetchLibrary(await fetchLibrary())
  assert.deepEqual(calls, { songs: 6, health: 6, requests: 6 })
})
