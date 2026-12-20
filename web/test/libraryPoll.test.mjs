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

test('hosted library merges deltas, validates sessions and only reuses fresh same-base peer updates', async (t) => {
  const { bootstrap } = await import('../src/account.ts')
  const target = new EventTarget()
  const sent = []
  let peer
  target.BroadcastChannel = class {
    constructor(name) { this.name = name; peer = this }
    postMessage(data) { sent.push(data) }
    close() { this.closed = true }
  }
  const store = new Map()
  const storage = {
    length: 0, getItem: key => store.get(key), setItem: (key, value) => store.set(key, value),
  }
  for (const [key, value] of Object.entries({
    window: target, document: new EventTarget(), location: { hostname: 'example.org' },
    localStorage: storage, sessionStorage: storage,
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { value, configurable: true })
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key])
  }
  t.mock.method(globalThis, 'setInterval', () => 1)
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const user = { id: 'guest', reviewer: false, session: 'one', preferences: {} }
  const health = { accounts: true, hosted: true, snapshotVersion: 1 }
  const items = [{ id: 'a', progress: 10 }, { id: 'b' }]
  const overview = { songs: ['a'], repairs: [] }
  const full = { revision: 'r1', items, health, overview }
  const calls = []
  let response = full
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === '/api/health') return Response.json(health)
    if (url === '/api/account/session') return Response.json(user)
    if (url === '/api/songs') return Response.json(items)
    if (url === '/api/requests') return Response.json(overview)
    assert.equal(init.headers.get('X-Pjevo-Account'), user.id)
    assert.equal(init.cache, 'no-store')
    calls.push([url, init.headers.get('X-Pjevo-Library')])
    return response instanceof Response ? response : Response.json(response)
  })
  await bootstrap()
  let previous = await fetchLibrary()
  assert.deepEqual(calls, [['/api/library', null]])
  const unchanged = { revision: 'r1' }
  response = unchanged
  const next = await fetchLibrary(previous)
  assert.equal(next.items, previous.items)
  assert.equal(next.overview, previous.overview)
  assert.equal(next.health, previous.health)
  assert.deepEqual(sent[0].update, unchanged)
  const delta = { revision: 'r2', changes: [{ id: 'a', progress: 20 }] }
  const offer = (base, age = 0) => peer.onmessage({ data: { base, at: Date.now() - age, update: delta } })
  offer('r1')
  previous = await fetchLibrary(next)
  assert.equal(previous.items[0].progress, 20)
  assert.equal(previous.items[1], next.items[1])
  assert.equal(calls.length, 2)
  assert.equal(sent.length, 1)
  offer('r1')
  response = { revision: 'r2' }
  previous = await fetchLibrary(previous)
  assert.deepEqual(calls.at(-1), ['/api/library', 'r2'])
  offer('r2', 500)
  response = { revision: 'r3', order: ['c', 'a'], changes: [{ id: 'c' }], overview: { songs: [], repairs: [] } }
  previous = await fetchLibrary(previous)
  assert.deepEqual(previous.items.map(song => song.id), ['c', 'a'])
  assert.deepEqual(previous.overview.songs, [])
  assert.equal(sent.length, 2)
  offer('r3')
  now = 12_000
  response = { revision: 'r3', health }
  previous = await fetchLibrary(previous)
  assert.deepEqual(calls.at(-1), ['/api/library?health', 'r3'])
  const old = peer
  offer('r3')
  updateAccount({ ...user, session: 'two' })
  response = full
  previous = await fetchLibrary(previous)
  assert.equal(old.closed, true)
  assert.notEqual(peer.name, old.name)
  assert.deepEqual(calls.at(-1), ['/api/library', null])
  for (const interval of [450, 1200]) {
    const start = calls.length
    for (now = 0; now < 60_000; now += interval) {
      response = now ? { revision: 'r1', health } : full
      previous = await fetchLibrary(now ? previous : undefined)
    }
    assert.equal(calls.length - start, Math.ceil(60_000 / interval))
  }
  response = new Response('{}', { status: 404 })
  previous = await fetchLibrary(previous)
  assert.equal(previous.revision, undefined)
  assert.deepEqual(previous.items, items)
  const count = calls.length
  await fetchLibrary()
  assert.equal(calls.length, count)
})
