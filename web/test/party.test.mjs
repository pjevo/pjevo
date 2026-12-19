import test from 'node:test'
import assert from 'node:assert/strict'
import { PartyClock, partyStart, positionAt, queueEdit } from '../src/party.ts'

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
  for (const [now, latency] of [[9650, 0.13], [9775, 0.01], [9850, -0.07]]) {
    const { wait, offset } = partyStart(track, now, latency)
    assert.equal(offset, 11)
    assert.equal(now + (wait + latency) * 1000, 10000)
  }
  assert.equal(positionAt(track, 9000), 11)
  assert.equal(positionAt({ ...track, playing: false }, 25000), 11)
})

test('late arrivals and refills skip elapsed audio without delaying anyone else', () => {
  const track = { position: 27, playing: true, at: 10000 }
  for (const [now, latency] of [[13500, 0.12], [9998, 0.025], [22500, 0.04]]) {
    const { offset, wait } = partyStart(track, now, latency)
    assert.equal(wait, 0.025)
    assert.equal(offset, positionAt(track, now + 1000 * (latency + wait)))
  }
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
