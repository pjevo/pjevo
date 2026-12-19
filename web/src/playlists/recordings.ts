import { recordingsFor } from '../provider.ts'
import type { Song } from '../types'

type Track = Pick<Song, 'title' | 'artist'> & { ref: string }

function metadataKey({ title, artist }: Pick<Song, 'title' | 'artist'>) {
  const clean = (s: string) => s.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase()
  return JSON.stringify([clean(title), clean(artist)])
}

export function soundtrackLookup(songs: Song[]) {
  const byId = new Map<string, Song>()
  const unique = new Map<string, Song | undefined>()
  for (const song of songs) {
    if (song.externalId) byId.set(song.externalId, song)
    if (song.requestedExternalId) byId.set(song.requestedExternalId, song)
    const key = metadataKey(song)
    unique.set(key, unique.has(key) ? undefined : song)
  }
  return (track: Track) => {
    const recordings = recordingsFor(track.ref)
    // Offline and unmapped tracks may have a local copy. Don't guess between
    // different versions or override an explicitly mapped recording.
    if (!recordings.length) return { song: unique.get(metadataKey(track)), recording: undefined }
    const matches = recordings.map((recording) => ({
      recording,
      song: byId.get(recording.externalId),
    }))
    return matches.find(({ song }) => song?.status === 'ready') ??
      matches.find(({ song }) => song) ?? matches[0]
  }
}
