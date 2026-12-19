import { test } from 'node:test'
import assert from 'node:assert/strict'
import groups from '../src/playlists/crno-bijeli-svijet.json' with { type: 'json' }
import { configureProvider, providerFromHealth, recordingsFor } from '../src/provider.ts'
import { soundtrackLookup } from '../src/playlists/recordings.ts'

test('soundtrack keeps one recording per song and indexes the episode songs by season', () => {
  const tracks = groups.flatMap((group) => group.tracks)
  assert.equal(new Set(tracks.map((t) => t.ref)).size, tracks.length)
  for (const track of tracks) {
    assert.match(track.ref, /^[a-z][a-z0-9-]+$/)
    assert.ok(!('externalId' in track))
    assert.ok(!('catalogSource' in track))
  }
  const expected = [12, 12, 12, 13].flatMap((count, i) =>
    Array.from({ length: count }, (_, n) => 'S0' + (i + 1) + 'E' + String(n + 1).padStart(2, '0')),
  )
  // S02E05 is named after Paraf's album, which has no title track.
  const episodes = tracks.flatMap((t) => (t.episode ? [t.episode] : []))
  assert.deepEqual(episodes.sort(), expected.filter((key) => key !== 'S02E05'))
})

const track = { ref: 'entry-1', title: 'Title', artist: 'Čovjek' }
const librarySong = { ...track, id: 'local', status: 'ready', externalId: null }
const plugin = {
  id: 'music',
  namespace: 'music',
  name: 'Records',
  legacyIds: false,
  capabilities: ['search', 'audio'],
  domains: [],
  surfaces: ['music', 'video'],
  recordings: { 'entry-1': { externalId: 'music~track', catalogSource: 'video' } },
}

function connect(t, ...plugins) {
  t.after(() => configureProvider())
  configureProvider(providerFromHealth({ provider: { mode: 'service', plugins } }))
}

test('only mappings belonging to the configured plugin and surface can identify a recording', (t) => {
  connect(t, {
    ...plugin,
    recordings: {
      ...plugin.recordings,
      'entry-2': { externalId: 'other~track' },
      'entry-3': { externalId: 'music~../' },
      'entry-4': { externalId: 'music~wrong', catalogSource: 'invalid' },
      'entry-5': { externalId: 'raw' },
    },
  })
  assert.deepEqual(recordingsFor(track.ref), [plugin.recordings[track.ref]])
  for (const ref of ['entry-2', 'entry-3', 'entry-4', 'entry-5', 'entry-6', 'constructor'])
    assert.deepEqual(recordingsFor(ref), [])
  connect(t, { ...plugin, surfaces: ['music'] })
  assert.deepEqual(recordingsFor(track.ref), [])
})

test('mapped IDs and replacement recordings take precedence over titles, across catalogs', (t) => {
  const second = {
    ...plugin,
    id: 'legacy',
    namespace: 'legacy',
    legacyIds: true,
    recordings: { 'entry-1': { externalId: 'original' } },
  }
  connect(t, plugin, second)
  const unmatched = soundtrackLookup([librarySong])(track)
  assert.equal(unmatched.song, undefined)
  assert.deepEqual(unmatched.recording, plugin.recordings[track.ref])
  const direct = { ...librarySong, externalId: 'music~track', title: 'Edited title' }
  assert.equal(soundtrackLookup([direct])(track).song, direct)
  const alternate = {
    ...librarySong, id: 'other', title: 'Replacement', requestedExternalId: 'original', externalId: 'actual',
  }
  const found = soundtrackLookup([librarySong, alternate])(track)
  assert.equal(found.song, alternate)
  assert.deepEqual(found.recording, second.recordings[track.ref])
})

test('unmapped songs match only a unique normalized title and artist pair', (t) => {
  connect(t, plugin)
  const unmapped = { ...track, ref: 'entry-2' }
  const song = { ...librarySong, title: ' title ', artist: 'C\u030covjek' }
  const other = { ...song, artist: 'Covjek' }
  assert.equal(soundtrackLookup([song, other])(unmapped).song, song)
  assert.equal(soundtrackLookup([other])(unmapped).song, undefined)
  assert.equal(soundtrackLookup([song, librarySong])(unmapped).song, undefined)
  configureProvider()
  assert.deepEqual(soundtrackLookup([librarySong])(track), { song: librarySong, recording: undefined })
  assert.equal(soundtrackLookup([])(track).recording, undefined)
})
