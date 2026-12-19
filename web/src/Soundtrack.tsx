import { ListPlus, Play } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import type { SearchResult, Song } from './types'
import soundtrack from './playlists/crno-bijeli-svijet.json'

type Props = {
  title: string
  songs: Song[]
  activeId?: string
  upcoming: string[]
  row: (song: Song) => ReactNode
  online: (track: SearchResult) => ReactNode
  play: (first: Song, order: string[]) => void
  append: (ids: string[]) => void
}

// Keep the curated order independent of local song IDs and processing order.
const all = soundtrack.flatMap((group) => group.tracks)
const seasons = [1, 2, 3, 4].map((n) => ({
  name: 'Season ' + n,
  tracks: all
    .filter((track) => track.episode?.startsWith('S0' + n + 'E'))
    .sort((a, b) => a.episode!.localeCompare(b.episode!)),
}))
const filters = ['All', 'Ready', 'Episode titles'] as const

export default function Soundtrack({
  title, songs, activeId, upcoming, row, online, play, append,
}: Props) {
  const [filter, setFilter] = useState<(typeof filters)[number]>('All')
  const byVideo = new Map(songs.map((s) => [s.externalId, s]))
  for (const song of songs) {
    if (song.requestedExternalId) byVideo.set(song.requestedExternalId, song)
  }
  const groups = filter === 'Episode titles' ? seasons : soundtrack
  const tracks = groups.flatMap((group) => group.tracks)
  const available = tracks
    .map((track) => byVideo.get(track.externalId))
    .filter((song): song is Song => song?.status === 'ready')
  const ids = available.map((song) => song.id)
  const additions = ids.filter((id) => id !== activeId && !upcoming.includes(id))
  const minutes = Math.round(
    tracks.reduce((n, t) => n + (byVideo.get(t.externalId)?.duration || t.duration), 0) / 60,
  )
  return (
    <>
      <h1>{title}</h1>
      <div className="between listActions playlistActions">
        <span className="quiet">
          {tracks.length} songs · {Math.floor(minutes / 60)}h {minutes % 60}m · {ids.length} ready
        </span>
        <div className="flex">
          <button
            className="btn compact primary"
            disabled={!available.length}
            onClick={() => play(available[0], [...new Set([...ids, ...upcoming])])}
          >
            <Play fill="currentColor" />
            Play ready
          </button>
          <button
            className="btn compact"
            disabled={!additions.length}
            onClick={() => append(additions)}
          >
            <ListPlus />
            Queue ready
          </button>
        </div>
      </div>
      <div className="pills" role="group" aria-label="Playlist filters">
        {filters.map((name) => (
          <button
            key={name}
            className={filter === name ? 'chosen' : ''}
            aria-pressed={filter === name}
            onClick={() => setFilter(name)}
          >
            {name}
          </button>
        ))}
      </div>
      {filter === 'Ready' && !available.length && (
        <p className="quiet">Songs will appear here as they finish processing.</p>
      )}
      {filter === 'Ready' ? available.map(row) : groups.map((group) => (
        <section key={group.name}>
          <h2 className="sectionTitle">{group.name}</h2>
          {group.tracks.map((track) => {
            const song = byVideo.get(track.externalId)
            if (song?.status === 'ready') return row(song)
            return online({
              ...track,
              catalogSource: track.catalogSource === 'video' ? 'video' : undefined,
              cover: song?.cover ?? null,
            })
          })}
        </section>
      ))}
    </>
  )
}
