import { test } from 'node:test'
import assert from 'node:assert/strict'
import { migrateStorage } from '../src/migrateStorage.ts'

function storage(initial = {}) {
  const entries = new Map(Object.entries(initial))
  return {
    get length() {
      return entries.size
    },
    key: (i) => [...entries.keys()].reverse()[i] ?? null,
    setItem: (key, value) => entries.set(key, value),
    getItem: (key) => entries.get(key) ?? null,
    removeItem: (key) => entries.delete(key),
  }
}

test('preserves the queue identity, history, mixer and per-song settings without overwriting newer values', () => {
  const values = {
    queueSession: JSON.stringify('a'.repeat(32)),
    queueSent: '12345',
    queue: '["a","b"]',
    history: '["a","b","a"]',
    current: '"a"',
    started: '"a"',
    'device.input': 'microphone-id',
    'level.0': '0',
    'players.a': '{"owners":[1,2],"manual":true}',
    'pitch.a': '{"pitches":[120,300]}',
  }
  const localStorage = storage({
    ...Object.fromEntries(Object.entries(values).map(([k, v]) => ['chorus.' + k, v])),
    'chorus.volume': '20',
    'pjevo.volume': '60',
    'other.queue': '[]',
  })
  const browser = { localStorage, sessionStorage: storage() }
  migrateStorage(browser)
  for (const [key, value] of Object.entries(values)) {
    assert.equal(localStorage.getItem('pjevo.' + key), value)
    assert.equal(localStorage.getItem('chorus.' + key), value)
  }
  assert.equal(localStorage.getItem('pjevo.volume'), '60')
  assert.equal(localStorage.getItem('other.queue'), '[]')
  localStorage.removeItem('pjevo.players.a')
  migrateStorage(browser)
  assert.equal(localStorage.getItem('pjevo.players.a'), null)
})

test('each tab keeps its own playhead and a cleared snapshot stays cleared', () => {
  const localStorage = storage()
  for (const time of [12, 31]) {
    const snapshot = JSON.stringify({ id: 'song', time, duration: 123, played: true, playing: true })
    const sessionStorage = storage({ 'chorus.playback': snapshot })
    migrateStorage({ localStorage, sessionStorage })
    assert.equal(sessionStorage.getItem('pjevo.playback'), snapshot)
    sessionStorage.removeItem('pjevo.playback')
    migrateStorage({ localStorage, sessionStorage })
    assert.equal(sessionStorage.getItem('pjevo.playback'), null)
  }
})

test('blocked storage does not prevent the other store from migrating or a later retry', () => {
  const localStorage = storage({ 'chorus.queue': '["a"]' })
  const sessionStorage = storage({ 'chorus.playback': '{}' })
  const write = localStorage.setItem
  localStorage.setItem = () => {
    throw new Error('Quota exceeded')
  }
  migrateStorage({ localStorage, sessionStorage })
  assert.equal(sessionStorage.getItem('pjevo.playback'), '{}')
  localStorage.setItem = write
  migrateStorage({
    localStorage,
    get sessionStorage() {
      throw new Error('Storage disabled')
    },
  })
  assert.equal(localStorage.getItem('pjevo.queue'), '["a"]')
})
