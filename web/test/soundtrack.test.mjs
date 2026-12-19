import { test } from 'node:test'
import assert from 'node:assert/strict'
import groups from '../src/playlists/crno-bijeli-svijet.json' with { type: 'json' }

test('soundtrack keeps one recording per song and indexes the episode songs by season', () => {
  const tracks = groups.flatMap((group) => group.tracks)
  assert.equal(new Set(tracks.map((t) => t.externalId)).size, tracks.length)
  for (const track of tracks) assert.match(track.externalId, /^[A-Za-z0-9_-]{11}$/)
  const expected = [12, 12, 12, 13].flatMap((count, i) =>
    Array.from({ length: count }, (_, n) => 'S0' + (i + 1) + 'E' + String(n + 1).padStart(2, '0')),
  )
  // S02E05 is named after Paraf's album, which has no title track.
  const episodes = tracks.flatMap((t) => (t.episode ? [t.episode] : []))
  assert.deepEqual(episodes.sort(), expected.filter((key) => key !== 'S02E05'))
})
