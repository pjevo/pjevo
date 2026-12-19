import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readPlayback, savePlayback, tryResume } from '../src/playbackResume.ts'

const playing = { id: 'song-a', duration: 123, time: 31.52, playing: true, played: true }

function browser(t, type = 'reload') {
  t.mock.method(performance, 'getEntriesByType', () => [{ type }])
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  const entries = new Map()
  const storage = {
    setItem: (key, value) => entries.set(key, value),
    getItem: (key) => entries.get(key),
    removeItem: (key) => entries.delete(key),
  }
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage })
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, 'sessionStorage', prior)
    else delete globalThis.sessionStorage
  })
  return storage
}

test('reload preserves the exact playhead and the play-count flag independently of pause', (t) => {
  browser(t)
  for (const saved of [
    playing,
    { ...playing, playing: false },
    { ...playing, playing: false, played: false },
    { ...playing, playing: false, time: 0 },
  ]) {
    savePlayback(saved)
    assert.deepEqual(readPlayback(), saved)
  }
  savePlayback(null)
  assert.equal(readPlayback(), null)
})

for (const type of ['navigate', 'back_forward']) {
  test(type + ' cannot autoplay a previous session', (t) => {
    browser(t, type)
    savePlayback(playing)
    assert.equal(readPlayback(), null)
  })
}

test('bad snapshots do not start playback or re-count a play', (t) => {
  const storage = browser(t)
  storage.setItem('pjevo.playback', '{')
  assert.equal(readPlayback(), null)
  for (const changes of [
    { time: -1 },
    { time: playing.duration },
    { time: '20' },
    { duration: null },
    { id: '' },
    { played: false },
    { playing: 1 },
  ]) {
    savePlayback({ ...playing, ...changes })
    assert.equal(readPlayback(), null)
  }
})

test('storage-denied tabs can still use the player', (t) => {
  browser(t)
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    get() {
      throw new Error('Storage disabled')
    },
  })
  savePlayback(playing)
  savePlayback(null)
  assert.equal(readPlayback(), null)
})

test('resume requires a running context, including after a successful promise', async () => {
  const resumed = {
    state: 'suspended',
    async resume() {
      this.state = 'running'
    },
  }
  assert.equal(await tryResume(resumed), true)
  assert.equal(await tryResume({ state: 'running' }), true)
  assert.equal(await tryResume({ state: 'suspended', async resume() {} }), false)
  assert.equal(await tryResume({ state: 'suspended', resume: () => Promise.reject() }), false)
})

test('an autoplay promise waiting for a future gesture releases the player paused', async () => {
  const state = { state: 'suspended', resume: () => new Promise(() => {}) }
  assert.equal(await tryResume(state), false)
})
