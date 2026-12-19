import { createContext, Fragment, useContext, useState, type ReactNode } from 'react'
import { ChevronLeft, Disc3, FolderUp, ListPlus, Play, Search, Users } from 'lucide-react'
import { plural, t } from './i18n'
import { pageRoute, urlFor, type Route } from './navigation'
import {
  albumRows, artistCredits, matchesMusic,
  type MusicCollection, type MusicIndex,
} from './musicIndex'
import type { Song } from './types'
import './MusicLibrary.css'

type BrowsePage = 'Artists' | 'Albums'
type Browse = { index: MusicIndex; open: (route: Route) => void }
export const MusicContext = createContext<Browse | null>(null)

function Link({ route, children, className }: {
  route: Route; children: ReactNode; className?: string
}) {
  const browse = useContext(MusicContext)
  return (
    <a
      className={className ?? 'music-link'}
      href={urlFor(route)}
      onClick={(event) => {
        if (!browse || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.button) return
        event.preventDefault()
        browse.open(route)
      }}
    >
      {children}
    </a>
  )
}

const detail = (item: MusicCollection) => ({ ...pageRoute(item.page), collection: item.id })

export function LibraryCredits({ song, artistsOnly }: {
  song: Pick<Song, 'artist' | 'artists' | 'music'> & { id?: string; album?: string }
  artistsOnly?: boolean
}) {
  const browse = useContext(MusicContext)
  const album = !artistsOnly && song.id && browse?.index.songAlbums.get(song.id)
  const credits = artistCredits(song)
  const billed = song.music?.artist || song.artist
  // Preserve the original join phrases when structured credits are available.
  let start = 0
  const separators = credits.map((credit) => {
    const at = billed.indexOf(credit.name, start)
    const separator = at >= 0 ? billed.slice(start, at) : undefined
    start = at + credit.name.length
    return separator
  })
  const preserve = !separators.includes(undefined) && start === billed.length
  const links = credits.map((credit, i) => {
    const artist = browse?.index.artistFor(credit)
    const route = artist ? detail(artist) : !song.id && { ...pageRoute('Explore'), q: credit.name }
    return (
      <Fragment key={i}>
        {preserve ? separators[i] : i ? ', ' : ''}
        {route ? <Link route={route}>{credit.name}</Link> : credit.name}
      </Fragment>
    )
  })
  return (
    <>
      {credits.length ? links : t('Unknown artist')}
      {!artistsOnly && song.album && <> · {album ? <Link route={detail(album)}>{song.album}</Link> : song.album}</>}
    </>
  )
}

function Artwork({ item }: { item: MusicCollection }) {
  const [failed, setFailed] = useState<string>()
  const artist = item.page === 'Artists'
  const words = item.name.trim().split(/\s+/u)
  const initials = words.slice(0, 2).map((word) => [...word][0]).join('').toUpperCase()
  const hue = [...item.name].reduce((value, char) => (value * 31 + char.charCodeAt(0)) % 360, 0)
  return (
    <span
      className={'music-art' + (artist ? ' music-portrait' : '')}
      style={{ color: `hsl(${hue} 72% 86%)` }}
      aria-hidden="true"
    >
      {item.cover && failed !== item.cover ? (
        <img src={item.cover} alt="" loading="lazy" referrerPolicy="no-referrer"
          onError={() => setFailed(item.cover ?? undefined)} />
      ) : artist ? <b>{initials}</b> : <Disc3 />}
    </span>
  )
}

const countSongs = (item: MusicCollection) => plural(item.songs.length, '{count} song', '{count} songs')
function Grid({ items, compact }: { items: MusicCollection[]; compact?: boolean }) {
  return (
    <div className={'music-grid' + (compact ? ' music-strip' : '')}>
      {items.map((item) => (
        <Link key={item.id} route={detail(item)} className="music-card">
          <Artwork item={item} />
          <span className="info">
            <strong title={item.name}>{item.name}</strong>
            <small>
              {item.page === 'Artists'
                ? (item.type === 'Group' ? t('Band') + ' · ' : '') + countSongs(item)
                : [item.year, item.artist].filter(Boolean).join(' · ')}
            </small>
          </span>
        </Link>
      ))}
    </div>
  )
}

export function MusicResults({ index, term }: { index: MusicIndex; term: string }) {
  const artists = index.Artists.filter((item) => matchesMusic([...item.aliases], term))
  const albums = index.Albums.filter((item) => matchesMusic([item.name, item.artist], term))
  return (
    <>
      {!!artists.length && <><h3>{t('Artists')}</h3><Grid compact items={artists} /></>}
      {!!albums.length && <><h3>{t('Albums')}</h3><Grid compact items={albums} /></>}
      {!!(artists.length || albums.length) && <h3>{t('Songs')}</h3>}
    </>
  )
}

type PageProps = {
  page: BrowsePage
  selected?: string
  index: MusicIndex
  activeId?: string
  upcoming: string[]
  row: (song: Song) => ReactNode
  play: (first: Song, order: string[]) => void
  append: (ids: string[]) => void
  search?: (term: string) => void
  importAudio: (song: Pick<Song, 'artist' | 'title' | 'album'>) => void
}

export function MusicPage({ page, selected, index, activeId, upcoming, row, play, append, search, importAudio }: PageProps) {
  const items = index[page]
  const item = index.collection(page, selected)
  if (!item) {
    const artists = page === 'Artists'
    const Icon = artists ? Users : Disc3
    return (
      <>
        <h1>{t(page)}</h1>
        {selected ? (
          <div className="empty">
            <Icon />
            <h3>{t(artists ? 'This artist is no longer in your library' : 'This album is no longer in your library')}</h3>
            <Link route={pageRoute(page)}>{t(page)}</Link>
          </div>
        ) : !items.length ? (
          <div className="empty">
            <Icon />
            <h3>{t(artists ? 'No artists yet' : 'No albums yet')}</h3>
            <p>{t(artists ? 'Add an artist in the song details to see their music here.' : 'Add an album in the song details to group its tracks here.')}</p>
            <Link route={pageRoute('Songs')}>{t('Browse songs')}</Link>
          </div>
        ) : (
          <>
            <div className="quiet listActions">
              {artists ? plural(items.length, '{count} artist', '{count} artists') : plural(items.length, '{count} album', '{count} albums')}
            </div>
            <Grid items={items} />
          </>
        )}
      </>
    )
  }

  const album = item.page === 'Albums' ? item : undefined
  const tracks = album && albumRows(album)
  const discs = tracks?.some((track) => track.disc > 1)
  const songs = tracks ? tracks.flatMap(({ song }) => song ?? []) : item.songs
  const ids = songs.map((song) => song.id)
  const additions = ids.filter((id) => id !== activeId && !upcoming.includes(id))
  const albumArtist = album && index.artistFor({ name: album.artist })
  const albums = item.page === 'Artists' && [...item.albums].sort((a, b) => (b.year ?? 0) - (a.year ?? 0))
  return (
    <>
      <Link route={pageRoute(page)} className="music-back"><ChevronLeft size={17} />{t(page)}</Link>
      <div className="pl-title music-title">
        <Artwork item={item} />
        <div className="grow">
          <div className="eyebrow">{t(item.page === 'Albums' ? 'Album' : item.type === 'Group' ? 'Band' : 'Artist')}</div>
          <h1>{item.name}</h1>
          <div className="quiet">
            {album && <>
              {albumArtist ? <Link route={detail(albumArtist)}>{album.artist}</Link> : album.artist}
              {album.year && ' · ' + album.year} · </>
            }
            {tracks?.some((track) => track.missing)
              ? plural(tracks.length, '{count} song', '{count} songs') + ' · ' + t('{count} ready', { count: songs.length })
              : countSongs(item)}
          </div>
        </div>
      </div>
      <div className="flex pl-actions music-actions">
        <button className="btn compact primary" aria-label={t('Play')} onClick={() => play(songs[0], [...new Set([...ids, ...upcoming])])}>
          <Play fill="currentColor" /><span>{t('Play')}</span>
        </button>
        <button className="btn compact" disabled={!additions.length} onClick={() => append(additions)}>
          <ListPlus />{t('Add to queue')}
        </button>
        {search && <button className="btn compact" onClick={() => search(album ? album.artist + ' ' + album.name : item.name)}>
          <Search />{t('Find more songs')}
        </button>}
      </div>
      {albums && !!albums.length && (
        <>
          <h2 className="sectionTitle">{t('Albums')}</h2>
          <Grid items={albums} compact />
          <h2>{t('Songs')}</h2>
        </>
      )}
      {tracks && album ? tracks.map(({ disc, track, song, missing }, i) => {
        const artist = missing?.artist || album.artist
        return (
          <Fragment key={song?.id ?? disc + '.' + track}>
            {discs && tracks[i - 1]?.disc !== disc && <h3 className="sectionTitle">{t('Disc {number}', { number: disc })}</h3>}
            <div className="music-track">
              <span className="quiet">{track}</span>
              {song && row(song)}
              {missing && (
                <div className="songRow grow">
                  <div className="info grow">
                    <strong className="quiet">{missing.title}</strong>
                    <small>{artist}</small>
                  </div>
                  {search ? (
                    <button className="btn compact" onClick={() => search(artist + ' ' + missing.title)}>
                      <Search />{t('Search')}
                    </button>
                  ) : (
                    <button className="btn compact" onClick={() => importAudio({ title: missing.title, artist, album: album.name })}>
                      <FolderUp />{t('Import audio')}
                    </button>
                  )}
                </div>
              )}
            </div>
          </Fragment>
        )
      }) : songs.map((song) => row(song))}
    </>
  )
}
