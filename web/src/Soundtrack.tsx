import { plural, t, tIfKnown } from './i18n.ts'
import { FolderUp, ListPlus, Music2, Play, Search } from 'lucide-react'
import { Fragment, useState, type ReactNode } from 'react'
import type { SearchResult, Song } from './types'
import { runtime } from './api'
import { soundtrackLookup } from './playlists/recordings'
import soundtrack from './playlists/crno-bijeli-svijet.json'

type Props = {
  title: string
  songs: Song[]
  activeId?: string
  upcoming: string[]
  row: (song: Song) => ReactNode
  online: (track: SearchResult) => ReactNode
  search?: (term: string) => void
  importAudio: (track: Pick<Song, 'title' | 'artist'>) => void
  play: (first: Song, order: string[]) => void
  append: (ids: string[]) => void
}

// Keep the curated order independent of local song IDs and processing order.
const all = soundtrack.flatMap((group) => group.tracks)
const seasons = [1, 2, 3, 4].map((n) => ({
  name: n,
  tracks: all
    .filter((track) => track.episode?.startsWith('S0' + n + 'E'))
    .sort((a, b) => a.episode!.localeCompare(b.episode!)),
}))
const filters = ['All', 'Ready', 'Episode titles'] as const

export default function Soundtrack({
  title, songs, activeId, upcoming, row, online, search, importAudio, play, append,
}: Props) {
  const [filter, setFilter] = useState<(typeof filters)[number]>('All')
  const lookup = soundtrackLookup(songs)
  const groups = (filter === 'Episode titles' ? seasons : soundtrack).map(({ name, tracks }) => ({
    name,
    tracks: tracks.map((track) => ({ track, ...lookup(track) })),
  }))
  const tracks = groups.flatMap((group) => group.tracks)
  const ready = new Map<string, Song>()
  for (const { song } of tracks) {
    if (song?.status === 'ready') ready.set(song.id, song)
  }
  const available = [...ready.values()]
  const ids = available.map((song) => song.id)
  const additions = ids.filter((id) => id !== activeId && !upcoming.includes(id))
  const minutes = Math.round(
    tracks.reduce((n, { track, song }) => n + (song?.duration || track.duration), 0) / 60,
  )
  function render({ track, song, recording }: (typeof tracks)[number]) {
    if (song && (song.status === 'ready' || !recording)) return row(song)
    const { title, artist, duration } = track
    if (recording) return online({ ...recording, title, artist, duration, cover: song?.cover ?? null })
    return (
      <div className="songRow">
        <div className="rowTitle grow">
          <div className="thumb">
            <span className="art fallback"><Music2 size={26} /></span>
          </div>
          <div className="info">
            <strong>{title}</strong>
            <small>{artist}</small>
          </div>
        </div>
        <span className="time">{runtime(duration)}</span>
        {search ? (
          <button className="btn compact" onClick={() => search(title + ' ' + artist)}>
            <Search /> {t('Search')}
          </button>
        ) : (
          <button className="btn compact" onClick={() => importAudio({ title, artist })}>
            <FolderUp /> {t('Import audio')}
          </button>
        )}
      </div>
    )
  }
  return (
    <>
      <h1>{title}</h1>
      <div className="between listActions playlistActions">
        <span className="quiet">
          {plural(tracks.length, '{count} song', '{count} songs')} ·{' '}
          {t('{hours}h {minutes}m', { hours: Math.floor(minutes / 60), minutes: minutes % 60 })} ·{' '}
          {t('{count} ready', { count: ids.length })}
        </span>
        <div className="flex">
          <button
            className="btn compact primary"
            disabled={!available.length}
            onClick={() => play(available[0], [...new Set([...ids, ...upcoming])])}
          >
            <Play fill="currentColor" />
            {t('Play ready')}
          </button>
          <button
            className="btn compact"
            disabled={!additions.length}
            onClick={() => append(additions)}
          >
            <ListPlus />
            {t('Queue ready')}
          </button>
        </div>
      </div>
      <div className="pills" role="group" aria-label={t('Playlist filters')}>
        {filters.map((name) => (
          <button
            key={name}
            className={filter === name ? 'chosen' : ''}
            aria-pressed={filter === name}
            onClick={() => setFilter(name)}
          >
            {t(name)}
          </button>
        ))}
      </div>
      {filter === 'Ready' && !available.length && (
        <p className="quiet">{t('Songs will appear here as they finish processing.')}</p>
      )}
      {filter === 'Ready' ? available.map((song) => row(song)) : groups.map((group) => (
        <section key={group.name}>
          <h2 className="sectionTitle">
            {typeof group.name === 'number'
              ? t('Season {number}', { number: group.name })
              : tIfKnown(group.name)}
          </h2>
          {group.tracks.map((entry) => (
            <Fragment key={entry.track.ref}>{render(entry)}</Fragment>
          ))}
        </section>
      ))}
    </>
  )
}
