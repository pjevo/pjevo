import { test } from 'node:test'
import assert from 'node:assert/strict'
import { localTime, publicCount, rankResults, readCount } from '../src/searchRanking.ts'

const now = 1_800_000_000_000
const day = 86_400_000

test('public counts rank first, with stable ties and separate local listening totals', () => {
  const rows = [
    { id: 'unknown' },
    { id: 'local', listenedMs: 8_000_000 },
    { id: 'views', viewCount: 400, countKind: 'views' },
    { id: 'zero', viewCount: 0 },
    { id: 'plays', viewCount: 400, countKind: 'plays', listenedMs: 100_000 },
    { id: 'cached', externalId: 'video' },
    { id: 'same time', listenedMs: 8_000_000 },
    { id: 'invalid', listenedMs: -1, viewCount: NaN },
  ]
  const original = structuredClone(rows)
  const cache = new Map([['video', { id: 'video', at: now, viewCount: 500 }]])
  const ordered = rankResults(rows, [], cache, now)
  assert.deepEqual(
    ordered.map((r) => r.id),
    ['cached', 'views', 'plays', 'zero', 'local', 'same time', 'unknown', 'invalid'],
  )
  assert.deepEqual(rows, original)
  assert.equal(ordered[0], rows[5])
})

test('online matches inherit local time only for the same recording and absent totals', () => {
  const rows = [
    { externalId: 'other', title: 'Same title' },
    { externalId: 'own', listenedMs: 0 },
    { externalId: 'matched' },
    { externalId: 'direct', listenedMs: 900 },
  ]
  const library = [
    { externalId: 'matched', title: 'Same title', listenedMs: 1_500 },
    { externalId: 'own', listenedMs: 5_000 },
    { externalId: 'direct', listenedMs: 8_000 },
  ]
  assert.deepEqual(rankResults(rows, library, new Map(), now), [
    rows[2],
    rows[3],
    rows[0],
    rows[1],
  ])
})

test('a live count wins, and cached counts expire after exactly one day', () => {
  const saved = { id: 'a', at: now, viewCount: 300, countKind: 'views' }
  const cache = new Map([['a', saved]])
  const track = { externalId: 'a' }
  assert.equal(publicCount({ ...track, viewCount: 0 }, cache, now).viewCount, 0)
  assert.equal(publicCount({ ...track, viewCount: -1 }, cache, now), saved)
  assert.equal(publicCount(track, cache, now + day - 1), saved)
  assert.equal(publicCount(track, cache, now + day), undefined)
  assert.equal(publicCount(track, cache, now - 1), undefined)
  assert.equal(publicCount({ externalId: 'b' }, cache, now), undefined)
})

test('legacy compact labels migrate without overriding exact counts or accepting garbage', () => {
  const entry = { id: 'a', at: now }
  for (const [label, viewCount, countKind] of [
    ['1 play', 1, 'plays'],
    ['1.2K views', 1_200, 'views'],
    ['32.6M plays', 32_600_000, 'plays'],
    ['4B views', 4_000_000_000, 'views'],
    ['2.5T plays', 2_500_000_000_000, 'plays'],
  ]) {
    assert.deepEqual(readCount({ ...entry, label }), { ...entry, viewCount, countKind })
  }
  const exact = { ...entry, viewCount: 1_243, countKind: 'views' }
  assert.deepEqual(readCount({ ...exact, label: '1.2K plays' }), exact)
  for (const invalid of [
    { label: 'ten views' },
    { label: '1.2M likes' },
    { viewCount: -1 },
    { viewCount: 0.1 },
    { viewCount: 2 ** 53 },
    { viewCount: 5, at: NaN },
    { id: '', viewCount: 5 },
  ])
    assert.equal(readCount({ ...entry, ...invalid }), undefined)
})

test('local labels distinguish milliseconds, seconds, minutes and hours', () => {
  for (const value of [undefined, 0, -1, 0.5, Infinity])
    assert.equal(localTime(value), undefined)
  assert.equal(localTime(450), '<1s locally')
  assert.equal(localTime(59_999), '59s locally')
  assert.equal(localTime(61_999), '1m 1s locally')
  assert.equal(localTime(3_600_000), '1h 0m locally')
  assert.equal(localTime(3_726_000), '1h 2m locally')
})
