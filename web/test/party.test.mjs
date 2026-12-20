import test from 'node:test'
import assert from 'node:assert/strict'
import { lyricDelayMs, monitorLead, PartyClock, partyStart, positionAt, queueEdit, StageSync } from '../src/party.ts'
import { forgetParty, partyKey, rememberParty, savedParty } from '../src/partySession.ts'

test('every 10 ms lyric delay survives storage in seconds', () => {
  for (let ms = -1500; ms <= 1500; ms += 10) {
    assert.equal(lyricDelayMs(ms / 1000), ms)
  }
  assert.equal(lyricDelayMs(-20), -1500)
  assert.equal(lyricDelayMs(20), 1500)
  assert.equal(lyricDelayMs(NaN), 0)
})

test('a slower wake sample replaces a clock paused during phone sleep', () => {
  const clock = new PartyClock()
  clock.sample(0, 4, 1002)
  clock.sample(10, 2010, 1020) // asymmetric latency, still consistent
  assert.equal(clock.now(2010), 3010)
  clock.sample(2020, 2060, 123040)
  assert.equal(clock.now(2080), 123080)
})

test('party membership and personal sound belong to this session and the newest tab', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const store = new Map()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, value),
      removeItem: (key) => store.delete(key),
    },
  })
  try {
    const state = {
      session: 'guest', code: 'ABCD2345', token: 'b'.repeat(32), tab: 1,
      monitor: { enabled: true, mix: [100, 25, 0, 0], solo: 0, volume: 65 },
    }
    rememberParty(state)
    assert.deepEqual(savedParty('guest'), state)
    assert.equal(savedParty('different'), undefined)
    const newer = { ...state, tab: 2 }
    rememberParty(newer)
    forgetParty(state)
    assert.deepEqual(savedParty('guest'), newer)
    forgetParty(newer)
    assert.equal(store.has(partyKey), false)
    rememberParty({ ...state, token: 'a'.repeat(64), monitor: { ...state.monitor, volume: 1000 } })
    assert.equal(savedParty('guest').monitor, undefined)
    rememberParty({ ...state, token: 'invalid' })
    assert.equal(savedParty('guest'), undefined)
    store.set(partyKey, '{')
    assert.equal(savedParty('guest'), undefined)
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
    else delete globalThis.localStorage
  }
})

test('party clock uses the fastest midpoint and ages out old estimates', () => {
  const clock = new PartyClock()
  clock.sample(0, 100, 550)
  clock.sample(200, 206, 713)
  clock.sample(400, 900, 920)
  assert.equal(clock.now(1000), 1510)
  clock.sample(61000, 61030, 61535)
  assert.equal(clock.now(62000), 62520)
})

test('outputs with different hardware delays hit the same scheduled downbeat', () => {
  const track = { position: 11, playing: true, at: 10000 }
  for (const [now, latency] of [[9650, 0.13], [9775, 0.01], [9850, -0.07], [8000, 1.5], [9850, -1.5]]) {
    const { wait, offset } = partyStart(track, now, latency)
    assert.equal(offset, 11)
    assert.equal(now + (wait + latency) * 1000, 10000)
  }
  assert.equal(positionAt(track, 9000), 11)
  assert.equal(positionAt({ ...track, playing: false }, 25000), 11)
})

test('late arrivals and refills skip elapsed audio without delaying anyone else', () => {
  const track = { position: 27, playing: true, at: 10000 }
  for (const [now, latency] of [[13500, 0.12], [9998, 0.025], [22500, 0.04], [13500, 1.5], [13500, -1.5]]) {
    const { offset, wait } = partyStart(track, now, latency)
    assert.equal(wait, 0.025)
    assert.equal(offset, positionAt(track, now + 1000 * (latency + wait)))
  }
})

test('stage timing can only report a difference, even after a clock jump', () => {
  const stage = new StageSync()
  const reports = []
  for (let i = 0; i < 50; i++) {
    const change = stage.measure(i < 10 ? -0.02 : 2, 0, monitorLead, true, i * 500)
    if (!change) continue
    assert.deepEqual(Object.keys(change), ['report'])
    reports.push(change.report)
  }
  assert.equal(reports[0], -0.08)
  assert.equal(reports.at(-1), 1.94)
  assert.ok(reports.length < 15)
})

test('a late follower includes the actual stage clock and its output path on each new song', () => {
  for (const [phase, latency, position] of [[-0.09, 0.1, 0], [0.03, 0.22, 38], [0, -0.05, 0]]) {
    const track = { position, playing: true, at: 10000 }
    const { offset, wait } = partyStart(track, 12000, latency + monitorLead, phase)
    assert.ok(Math.abs(offset - wait - latency - monitorLead - position - phase - 2) < 1e-8)
  }
})

test('followers smoothly track different audio clocks without repeatedly seeking', () => {
  const sync = new StageSync()
  let delay = monitorLead
  for (let i = 0; i < 600; i++) {
    const stage = i < 90 ? 0 : -0.025
    const clock = monitorLead + i * 0.00005
    const jitter = i % 53 === 12 ? 0.3 : Math.sin(i) * 0.002
    const action = sync.measure(clock + jitter, stage, delay, false, i * 500)
    if (action) {
      assert.deepEqual(Object.keys(action), ['delay'])
      assert.ok(Math.abs(action.delay - delay) < 0.00401)
      delay = action.delay
    }
    if (i < 90 || i > 110) assert.ok(Math.abs(clock - stage - delay) < 0.006)
  }
  // Only a sustained interruption outside the available buffer needs a join.
  const actions = Array.from({ length: 5 }, (_, i) =>
    sync.measure(-2, 0, delay, false, 310000 + i * 500))
  assert.equal(actions.filter((a) => a?.rejoin).length, 1)
})

test('concurrent queue additions, reorders and removals preserve other edits', () => {
  const ids = ['a', 'b', 'c']
  const add = queueEdit(ids, [...ids, 'd', 'e'], 'add', 'e')
  assert.deepEqual(add(['a', 'c', 'd', 'f']), ['a', 'c', 'd', 'f', 'e'])
  const move = queueEdit(ids, ['b', 'a', 'c'], 'move', 'b')
  assert.deepEqual(move(['a', 'b', 'd']), ['b', 'a', 'd'])
  assert.deepEqual(move(['a', 'c', 'd']), ['a', 'c', 'd'])
  assert.deepEqual(queueEdit(ids, ['a', 'c'], 'remove', 'b')(['b', 'c', 'd']), ['c', 'd'])
})

test('play, previous, replay and playlists merge against current queue', () => {
  const ids = ['a', 'b', 'c']
  const current = ['a', 'b', 'c', 'd']
  assert.deepEqual(queueEdit(ids, ['b', 'c'], 'play', 'a')(current), ['b', 'c', 'd'])
  assert.deepEqual(queueEdit(ids, ['x', ...ids], 'play', 'p')(current), ['x', ...current])
  assert.deepEqual(queueEdit(ids, ids, 'play', 'a')(current), current)
  assert.deepEqual(queueEdit(ids, ['c', 'b', 'a'], 'play', 'x')(current), ['c', 'b', 'a', 'd'])
})
