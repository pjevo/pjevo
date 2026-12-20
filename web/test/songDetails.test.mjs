import assert from 'node:assert/strict'
import test from 'node:test'
import { updateAccount } from '../src/account.ts'
import { invalidateSongDetails, songDetails } from '../src/songDetails.ts'

const song = { id: 'one', status: 'ready', vocalVersion: 'a', alignmentVersion: 'b' }
const profile = { id: 'alice', session: 'first', reviewer: false }
const read = (snapshot = song, revision) => songDetails(snapshot, new AbortController().signal, revision)

function fixture(t) {
  const calls = []
  globalThis.window = new EventTarget()
  t.after(() => delete globalThis.window)
  updateAccount(profile)
  t.mock.method(globalThis, 'fetch', (url, { headers, signal, cache }) => {
    assert.equal(cache, 'no-store')
    assert.equal(headers.get('X-Pjevo-Account'), profile.id)
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      const finish = (extra, status = 200) =>
        resolve(Response.json({ id: url.split('/').pop(), ...extra }, { status }))
      calls.push({ signal, finish, url })
    })
  })
  return calls
}

test('player, queue and dialog share a pending read but no settled song details', async (t) => {
  const calls = fixture(t)
  const first = [read(), read({ ...song }), read()]
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/api/songs/one')
  calls[0].finish()
  assert.deepEqual(await Promise.all(first), Array(3).fill({ id: 'one' }))
  const later = read()
  calls[1].finish({ opus: true })
  assert.equal((await later).opus, true)
})

test('closing one consumer preserves playback, closing the last cancels and allows an immediate retry', async (t) => {
  const calls = fixture(t)
  const a = new AbortController(), b = new AbortController()
  const dialog = songDetails(song, a.signal)
  const player = songDetails(song, b.signal)
  a.abort()
  await assert.rejects(dialog, { name: 'AbortError' })
  assert.equal(calls[0].signal.aborted, false)
  b.abort()
  assert.equal(calls[0].signal.aborted, true)
  const next = read()
  await assert.rejects(player, { name: 'AbortError' })
  await assert.rejects(songDetails(song, b.signal), { name: 'AbortError' })
  const concurrent = read()
  assert.equal(calls.length, 2)
  calls[1].finish()
  await Promise.all([next, concurrent])
})

test('different songs, versions, sessions and roles never share a response', async (t) => {
  const calls = fixture(t)
  const older = [
    read(), read({ ...song, id: 'two' }), read({ ...song, vocalVersion: 'c' }),
    read({ ...song, musicRevision: 'd' }), read({ ...song, alignmentVersion: 'e' }),
    read(song, 'fix:applied'),
  ]
  updateAccount({ ...profile, session: 'second' })
  older.push(read())
  updateAccount({ ...profile, session: 'second', reviewer: true })
  const latest = read()
  assert.equal(calls.length, older.length + 1)
  for (const call of calls) call.finish()
  for (const result of older) await assert.rejects(result, /Song details unavailable/)
  assert.equal((await latest).id, song.id)
})

test('edits refresh waiting consumers and failed reads are retried independently', async (t) => {
  const calls = fixture(t)
  const old = read()
  invalidateSongDetails(song.id)
  const newer = read()
  calls[0].finish({ lyrics: ['stale'] })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.length, 2)
  calls[1].finish({ lyrics: ['updated'] })
  for (const data of await Promise.all([old, newer])) assert.deepEqual(data.lyrics, ['updated'])
  const failed = read()
  calls[2].finish({ error: 'Unavailable' }, 503)
  await assert.rejects(failed, /Unavailable/)
  const retry = read()
  calls[3].finish()
  assert.equal((await retry).id, song.id)
})
