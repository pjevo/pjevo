import { test } from 'node:test'
import assert from 'node:assert/strict'
import { albumRows, artistCredits, musicIndex } from '../src/musicIndex.ts'
import { match, asSong } from '../src/api.ts'
import { pageRoute, urlFor, readRoute } from '../src/navigation.ts'

const track = (id, fields = {}) => ({
  id, status: 'ready', title: 'Snijeg', artist: 'Crvena Jabuka', album: 'Tamo', cover: null, ...fields,
})

test('band punctuation stays intact, while structured collaborations appear under each artist', () => {
  const song = track('a', { artist: 'Earth, Wind & Fire' })
  assert.deepEqual(artistCredits(song), [{ name: song.artist }])
  const duet = track('b', { artist: 'Earth, Wind & Fire feat. X', artists: [song.artist, 'X'] })
  const waiting = track('c', { artist: 'Pending', status: 'processing' })
  const { Artists, Albums } = musicIndex([song, duet, waiting], 'en')
  assert.deepEqual(Artists.map((a) => [a.name, a.songs.length]), [['Earth, Wind & Fire', 2], ['X', 1]])
  assert.equal(Albums.length, 1)
  assert.equal(Artists[1].albums.has(Albums[0]), true)
  const { album, artist, artists, title } = duet
  const hints = { externalId: 'external', catalogSource: 'video', artist, artists, album, title, duration: 123 }
  assert.deepEqual(asSong({ ...hints, cover: 'artwork' }), hints)
})

test('name-only tags merge with a unique ID, never between ambiguous artists or album editions', () => {
  const byId = (id) => track(id, { music: { releaseId: id, artists: [{ id, name: 'Crvena Jabuka' }] } })
  const local = track('tag', { artist: ' crvena  jabuka ', album: 'TAMO' })
  const before = musicIndex([local], 'hr')
  const unique = musicIndex([local, byId('one')], 'hr')
  assert.equal(unique.collection('Artists', before.Artists[0].id).id, 'one')
  assert.equal(unique.collection('Albums', before.Albums[0].id).id, 'one')
  assert.equal(unique.Artists.length, 1)
  assert.equal(unique.Albums.length, 1)
  assert.equal(unique.artistFor({ name: 'Crvena jabuka' }).id, 'one')
  const distinct = musicIndex([byId('one'), local, byId('two'), track('other', { artist: 'Other' })], 'hr')
  assert.equal(distinct.Artists.length, 4)
  assert.equal(distinct.Albums.length, 4)
  assert.deepEqual(distinct.artistFor({ name: local.artist }).songs, [local])
  assert.equal(distinct.collection('Albums', 'one').songs.length, 1)
  assert.equal(distinct.collection('Albums', 'absent'), undefined)
})

test('artist aliases and Croatian diacritics match in either order with title or album', () => {
  const song = track('a', {
    album: 'Život',
    music: { albumArtist: 'Čarli', artists: [{ name: 'Đurđa', aliases: ['Šuma'] }] },
  })
  for (const q of ['zivot', 'ŠuMa', 'suma Snijeg', 'djurdja zivot', 'durda', 'snijeg carli']) assert.ok(match(song, q), q)
  assert.equal(match(song, 'zivot winter'), false)
})

test('matched spelling preserves original artist and album bookmarks without claiming other aliases', () => {
  const song = track('song', { artist: 'Prljavo kazaliste' })
  const original = musicIndex([song], 'hr')
  const artist = { id: 'group', name: 'Prljavo kazalište', aliases: [song.artist, 'Other'] }
  const updated = musicIndex([
    { ...song, music: { releaseId: 'album', artists: [artist] } },
    track('unrelated', { artist: 'Other' }),
  ], 'hr')
  assert.equal(updated.collection('Artists', original.Artists[0].id).id, 'group')
  assert.equal(updated.collection('Albums', original.Albums[0].id).id, 'album')
  assert.equal(updated.Artists.length, 2)
})

test('a same-album file can fill a uniquely identified gap without guessing between versions', () => {
  const missing = { disc: 1, track: 1, title: 'Snijeg' }
  const imported = track('local')
  const album = (tracks) => musicIndex([imported, track('linked', {
    title: 'Outro', music: { releaseId: 'known', track: 2, tracks },
  })], 'hr').Albums[0]
  const single = albumRows(album([missing]))
  assert.equal(single.length, 2)
  assert.equal(single[0].song.id, 'local')
  assert.equal(single[0].track, 1)
  const ambiguous = albumRows(album([missing, { ...missing, track: 3 }]))
  assert.equal(ambiguous.filter((row) => row.missing).length, 2)
  assert.equal(ambiguous.find((row) => row.song?.id === 'local').track, undefined)
})

test('album order merges one shared track list, missing tracks and extra local versions', () => {
  const tracks = [
    { disc: 1, track: 1, title: 'Opening', recordingId: 'r1' },
    { disc: 1, track: 2, title: 'Unavailable', recordingId: 'r2' },
    { disc: 2, track: 1, title: 'Finale', recordingId: 'r3' },
  ]
  const songs = [
    track('end', { music: { releaseId: 'release', recordingId: 'r3' } }),
    track('extra', { music: { releaseId: 'release', recordingId: 'live', disc: 1, track: 2 } }),
    track('first', { music: { releaseId: 'release', recordingId: 'r1', tracks } }),
  ]
  const album = musicIndex(songs, 'en').Albums[0]
  assert.deepEqual(albumRows(album).map(({ song, missing }) => song?.id || missing.title), [
    'first', 'extra', 'Unavailable', 'end',
  ])
})

test('library links survive searches, queue and player without leaking into other pages', () => {
  for (const page of ['Artists', 'Albums']) {
    const collection = 'tags:["čč & ë","Hits #1 / 2"]'
    for (const extra of [{}, { q: 'a' }, { sing: 'song', panel: 'closed', queue: { tab: 'up', text: '', local: false } }]) {
      const route = { ...pageRoute(page), collection, ...extra }
      assert.deepEqual(readRoute(new URL(urlFor(route), 'https://pjevo.test')), route)
    }
    assert.equal(urlFor({ ...pageRoute('Songs'), collection }), '/songs')
  }
})

test('a verified recording is playable on another known release at its own position', () => {
  const song = track('song', { music: { releaseId: 'original', recordingId: 'same', disc: 1, track: 8 } })
  const compilation = track('intro', {
    album: 'Hits', title: 'Intro', artist: 'Other',
    music: {
      releaseId: 'hits', recordingId: 'intro', track: 1,
      tracks: [
        { disc: 2, track: 4, title: 'Snijeg', recordingId: 'same' },
        { disc: 2, track: 5, title: 'Snijeg', recordingId: 'live' },
      ],
    },
  })
  const index = musicIndex([compilation, song], 'hr')
  const album = index.collection('Albums', 'hits')
  assert.deepEqual(albumRows(album).map((r) => [r.song?.id, r.disc, r.track]), [
    ['intro', 1, 1], ['song', 2, 4], [undefined, 2, 5],
  ])
  assert.equal(index.artistFor({ name: song.artist }).albums.size, 2)
  assert.equal(index.songAlbums.get(song.id).id, 'original')
  assert.equal(song.music.track, 8)
})
