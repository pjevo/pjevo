import type { AlbumTrack, ArtistCredit, Song } from './types'

// Keep identity stricter than search. Ignore casing and excess whitespace, but
// never split a band name (AC/DC, Earth, Wind & Fire) into individual credits.
const key = (value: string) => value.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase()

// Unicode property escapes arrived after the first module-capable TV engines.
const marks = (() => {
  try {
    return new RegExp('\\p{M}', 'gu')
  } catch {
    return /[\u0300-\u036f]/g
  }
})()
function searchable(value: string) {
  return key(value).normalize('NFD').replace(marks, '')
}

export function matchesMusic(fields: (string | undefined)[], term: string) {
  const text = searchable(fields.join(' '))
  const words = searchable(term).split(' ')
  // Both "d" and "dj" are common substitutes for Croatian "đ".
  return words.every((word) => text.includes(word) || (
    text.includes('đ') && (text.replaceAll('đ', 'dj').includes(word) || text.replaceAll('đ', 'd').includes(word))
  ))
}

export function artistCredits(song: Pick<Song, 'artist' | 'artists' | 'music'>): ArtistCredit[] {
  if (song.music?.artists?.length) return song.music.artists
  if (song.artists?.length) return song.artists.map((name) => ({ name }))
  return song.artist && song.artist !== 'Unknown artist' ? [{ name: song.artist }] : []
}

type Collection = { id: string; name: string; songs: Song[]; cover: string | null }
export type Artist = Collection & {
  page: 'Artists'
  aliases: Set<string>
  type?: string
  albums: Set<Album>
}
export type Album = Collection & {
  page: 'Albums'
  artist: string
  year?: number
  tracks: AlbumTrack[]
  appearances?: Map<string, AlbumTrack>
}
export type MusicCollection = Artist | Album

// A legacy tag can join a known artist/release only if its name identifies
// exactly one. Two MusicBrainz IDs with the same spelling stay distinct.
function remember(ids: Map<string, string | null>, name: string, id: string) {
  ids.set(name, ids.has(name) && ids.get(name) !== id ? null : id)
}

const albumKey = (artist: string, title: string) => JSON.stringify([key(artist), key(title)])

export function musicIndex(songs: Song[], language: string) {
  const artists = new Map<string, Artist>()
  const albums = new Map<string, Album>()
  const artistIds = new Map<string, string | null>()
  const albumIds = new Map<string, string | null>()
  const songAlbums = new Map<string, Album>()
  const items = songs.filter((s) => s.status === 'ready').map((song) => {
    const credits = artistCredits(song)
    for (const { id, name } of credits) if (id) remember(artistIds, key(name), id)
    // Keep an old artist link working after a match restores diacritics.
    // Only link the original spelling if it is an alias on this very song.
    const solo = credits.length === 1 ? credits[0] : undefined
    if (solo?.id && solo.aliases?.includes(song.artist)) remember(artistIds, key(song.artist), solo.id)
    const albumArtist = song.music?.albumArtist || credits[0]?.name || song.artist
    const release = song.music?.releaseId || song.music?.releaseGroupId
    const name = song.album && albumKey(albumArtist, song.album)
    if (release && name) remember(albumIds, name, release)
    if (release && name && solo?.name === albumArtist && solo.aliases?.includes(song.artist))
      remember(albumIds, albumKey(song.artist, song.album), release)
    return { song, credits, albumArtist, release, name }
  })
  const artistId = ({ id, name }: ArtistCredit) => id || artistIds.get(key(name)) || 'name:' + key(name)
  for (const { song, credits, albumArtist, release, name } of items) {
    let album: Album | undefined
    if (name) {
      const id = release || albumIds.get(name) || 'tags:' + name
      album = albums.get(id)
      if (!album) {
        album = { id, page: 'Albums', name: song.album, artist: albumArtist, cover: null, songs: [], tracks: [] }
        albums.set(id, album)
      }
      album.cover ||= song.cover
      album.year ??= song.music?.year
      // The list endpoint includes each release's track list only once.
      if (song.music?.tracks?.length) album.tracks = song.music.tracks
      album.songs.push(song)
      songAlbums.set(song.id, album)
    }
    for (const credit of credits) {
      const id = artistId(credit)
      let artist = artists.get(id)
      if (!artist) {
        artist = {
          id, page: 'Artists', name: credit.name, aliases: new Set(), albums: new Set(),
          cover: null, songs: [],
        }
        artists.set(id, artist)
      }
      artist.cover ||= song.cover
      artist.type ||= credit.type
      artist.aliases.add(credit.name)
      for (const alias of credit.aliases ?? []) artist.aliases.add(alias)
      if (artist.songs.at(-1) !== song) artist.songs.push(song)
      if (album) artist.albums.add(album)
    }
  }
  // One recording may appear on a studio album and a compilation at
  // different positions. Only reuse a file across releases on an exact MBID.
  const recordings = new Map<string, Song>()
  for (const { song } of items) {
    const id = song.music?.recordingId
    if (id && !recordings.has(id)) recordings.set(id, song)
  }
  for (const album of albums.values()) {
    if (!album.tracks.length) continue
    const included = new Set(album.songs.map((s) => s.music?.recordingId))
    for (const track of album.tracks) {
      if (!track.recordingId || included.has(track.recordingId)) continue
      const song = recordings.get(track.recordingId)
      if (!song) continue
      included.add(track.recordingId)
      album.songs.push(song)
      album.appearances ??= new Map()
      album.appearances.set(song.id, track)
      for (const credit of artistCredits(song)) artists.get(artistId(credit))?.albums.add(album)
    }
  }
  const compare = new Intl.Collator(language, { numeric: true, sensitivity: 'base' })
  const byName = (a: Collection, b: Collection) => compare.compare(a.name, b.name)
  const artistFor = (credit: ArtistCredit) => artists.get(artistId(credit))
  // A background match can replace a legacy tag while its page is open.
  // Keep the original bookmark useful when there is a unique replacement.
  function collection(page: string, id?: string) {
    if (!id) return
    if (page === 'Artists')
      return artists.get(id.startsWith('name:') ? artistIds.get(id.slice(5)) ?? id : id)
    if (page === 'Albums')
      return albums.get(id.startsWith('tags:') ? albumIds.get(id.slice(5)) ?? id : id)
  }
  return {
    Artists: [...artists.values()].sort(byName),
    Albums: [...albums.values()].sort(byName),
    artistFor,
    songAlbums,
    collection,
  }
}
export type MusicIndex = ReturnType<typeof musicIndex>

export type TrackRow = { disc: number; track?: number; song?: Song; missing?: AlbumTrack }

// A local import may have no track number. Only infer its position within this
// album when there is a single exact recording or artist/title match.
function inferPosition(album: Album, song: Song) {
  const { disc, track, recordingId } = song.music ?? {}
  if (track) return
  const matches = album.tracks.filter((candidate) => {
    if (disc && disc !== candidate.disc) return false
    if (recordingId) return candidate.recordingId === recordingId
    return key(candidate.title) === key(song.title) &&
      key(candidate.artist || album.artist) === key(song.artist)
  })
  return matches.length === 1 ? matches[0] : undefined
}

// A position alone is not enough to replace a different known recording.
// Keep extra local versions playable, even if they share a track number.
export function albumRows(album: Album): TrackRow[] {
  const rows: TrackRow[] = album.songs.map((song) => {
    const appearance = album.appearances?.get(song.id)
    if (appearance) return { song, disc: appearance.disc, track: appearance.track }
    const metadata = song.music
    const position = inferPosition(album, song)
    return {
      song,
      disc: metadata?.disc ?? position?.disc ?? 1,
      track: metadata?.track ?? position?.track,
    }
  })
  for (const track of album.tracks) {
    const present = rows.some((row) => {
      if (!row.song || row.disc !== track.disc || row.track !== track.track) return false
      const id = row.song.music?.recordingId
      return !id || !track.recordingId || id === track.recordingId
    })
    if (!present) rows.push({ disc: track.disc, track: track.track, missing: track })
  }
  return rows.sort((a, b) => a.disc - b.disc || (a.track ?? Infinity) - (b.track ?? Infinity))
}
