import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'

function storage() {
  const rows = new Map()
  return {
    get length() { return rows.size },
    getItem: (key) => rows.get(key) ?? null,
    setItem: (key, value) => rows.set(key, value),
    removeItem: (key) => rows.delete(key),
    key: (index) => [...rows.keys()][index],
  }
}

async function fixture(t, health = { hosted: true, snapshotVersion: 1 }) {
  const clock = new Map(), calls = []
  for (const [key, value] of Object.entries({
    window: new EventTarget(), document: new EventTarget(), location: { hostname: 'example.org' },
    localStorage: storage(), sessionStorage: storage(), StorageEvent: Event,
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key])
  }
  t.mock.method(globalThis, 'setInterval', (fn, ms) => clock.set(ms, fn))
  const balance = { available: 5, rewards: 0 }
  const replies = {
    health: { accounts: true, ...health },
    'account/session': { id: 'guest', session: 'session', preferences: {}, balance },
    'account/balance': balance,
    'account/preferences': {},
    'account/sync': {
      balance: { ...balance, available: 4 },
      preferences: { queue: '["a"]' },
      playlists: [{ id: 'list', revision: 1, songIds: ['a'] }],
    },
  }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const key = url.slice('/api/'.length)
    assert.equal(init.credentials, 'same-origin')
    if (key === 'account/session') {
      assert.equal(init.referrerPolicy, 'same-origin')
      assert.equal(init.referrer, '/')
    }
    if (key !== 'health' && key !== 'account/session') {
      assert.equal(init.headers.get('X-Pjevo-Account'), 'guest')
      assert.equal(init.cache, 'no-store')
    }
    calls.push(key)
    const value = await replies[key]
    return value instanceof Response ? value : Response.json(value)
  })
  const account = await import('../src/account.ts?' + encodeURIComponent(t.name))
  await account.bootstrap()
  calls.length = 0
  const pulse = clock.get(15000)
  return { ...account, pulse, calls, replies }
}

test('one visible heartbeat updates credit display, queue and playlists, preserving newer mutations', async (t) => {
  const { pulse, calls, account, wallet, replies, subscribePlaylistSync } = await fixture(t)
  const lists = []
  subscribePlaylistSync(() => (rows) => lists.push(rows))
  document.hidden = true
  pulse()
  await setImmediate()
  assert.deepEqual(calls, [])
  document.hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  window.dispatchEvent(new Event('focus'))
  await setImmediate()
  assert.deepEqual(calls, ['account/sync'])
  assert.equal(account().balance.available, 4)
  assert.equal(localStorage.getItem('pjevo.queue'), '["a"]')
  assert.deepEqual(lists, [replies['account/sync'].playlists])

  const slow = Promise.withResolvers()
  replies['account/sync'] = slow.promise
  pulse()
  await setImmediate()
  wallet({ available: 2, rewards: 0 })
  localStorage.setItem('pjevo.queue', '["b"]')
  slow.resolve({ balance: { available: 3, rewards: 0 }, playlists: [], preferences: {} })
  await setImmediate()
  assert.equal(account().balance.available, 2)
  assert.equal(localStorage.getItem('pjevo.queue'), '["b"]')
  assert.deepEqual(lists.at(-1), [])
})

test('a late response cannot update another account after a storage switch', async (t) => {
  const { pulse, account, subscribePlaylistSync } = await fixture(t)
  let published = false
  subscribePlaylistSync(() => {
    localStorage.setItem('pjevo.account', 'another')
    return () => { published = true }
  })
  pulse()
  await setImmediate()
  assert.equal(published, false)
  assert.equal(account().balance.available, 5)
  assert.equal(localStorage.getItem('pjevo.queue'), null)
})

test('a stuck heartbeat cannot block a newer poll or overwrite its result', async (t) => {
  const { pulse, account, replies, subscribePlaylistSync } = await fixture(t)
  const next = replies['account/sync']
  const slow = Promise.withResolvers()
  replies['account/sync'] = slow.promise
  const updates = []
  subscribePlaylistSync(() => (rows) => updates.push(rows))
  pulse()
  await setImmediate()
  replies['account/sync'] = next
  pulse()
  await setImmediate()
  slow.resolve({ balance: { available: 2, rewards: 0 }, playlists: [], preferences: {} })
  await setImmediate()
  assert.equal(account().balance.available, 4)
  assert.deepEqual(updates, [next.playlists])
  assert.equal(localStorage.getItem('pjevo.queue'), '["a"]')
})

test('a server rollback falls back to legacy reads once, including the playlist listener', async (t) => {
  const { pulse, calls, replies, snapshotsEnabled } = await fixture(t)
  let switched = 0
  window.addEventListener('pjevo:legacy-sync', () => { switched++ })
  replies['account/sync'] = Response.json({}, { status: 404 })
  pulse()
  await setImmediate()
  pulse()
  await setImmediate()
  assert.equal(switched, 1)
  assert.equal(snapshotsEnabled(), false)
  assert.deepEqual(calls, [
    'account/sync', 'account/balance', 'account/preferences', 'account/balance', 'account/preferences',
  ])
})

test('older hosted servers keep separate account reads', async (t) => {
  const { pulse, calls, snapshotsEnabled } = await fixture(t, { hosted: true })
  assert.equal(snapshotsEnabled(), false)
  pulse()
  await setImmediate()
  assert.deepEqual(calls, ['account/balance', 'account/preferences'])
})
