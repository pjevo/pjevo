import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  CircleMinus,
  GripVertical,
  Library,
  ListMusic,
  ListPlus,
  Pencil,
  Play,
  Plus,
  Trash2,
  X,
} from 'lucide-react'
import { playlistRoute, urlFor } from './navigation'
import PlaylistPicker from './PlaylistPicker'
import { usePlaylists, type Playlist } from './usePlaylists'
import { useQueueDrag } from './useQueueDrag'
import type { Song } from './types'
import './playlists.css'

export function PlaylistLinks({
  selected,
  choose,
}: {
  selected?: string
  choose: (id: string) => void
}) {
  const { playlists, error, refresh } = usePlaylists()
  return (
    <>
      {playlists.map((p) => (
        <a
          key={p.id}
          href={urlFor(playlistRoute(p.id))}
          title={p.name}
          className="pl-link"
          aria-current={p.id === selected ? 'page' : undefined}
          onClick={(event) => {
            if (
              event.metaKey ||
              event.ctrlKey ||
              event.altKey ||
              event.shiftKey ||
              event.button
            )
              return
            event.preventDefault()
            choose(p.id)
          }}
        >
          <ListMusic />
          <b>{p.name}</b>
        </a>
      ))}
      {error && (
        <button className="navBtn" onClick={refresh}>
          Reload playlists
        </button>
      )}
    </>
  )
}

type DialogProps = {
  close: () => void
  created?: (id: string) => void
  song?: Song
  list?: Playlist
  deleting?: boolean
  deleted?: () => void
}

export function PlaylistDialog({ close, created, song, list, deleting, deleted }: DialogProps) {
  const { create, update, remove, enabled, playlists } = usePlaylists()
  const dialog = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState(list?.name ?? '')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  // Keep the revision the user saw when opening the form, even as the
  // library refreshes underneath a rename or delete confirmation.
  const stale = list && playlists.find((p) => p.id === list.id)?.revision !== list.revision
  const title = song
    ? 'Save to playlist'
    : deleting
      ? 'Delete playlist'
      : list
        ? 'Rename playlist'
        : 'Create playlist'
  useEffect(() => {
    dialog.current?.showModal()
    if (!song && !deleting) dialog.current?.querySelector('input')?.select()
  }, [])
  async function save() {
    if (busy || stale) return
    setBusy(true)
    try {
      if (!list) {
        const saved = await create(name.trim(), [])
        created?.(saved.id)
      } else if (deleting) {
        await remove(list)
        deleted?.()
      } else {
        await update(list, { name: name.trim() })
        close()
      }
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return (
    <dialog
      className="modal pl-dialog"
      ref={dialog}
      aria-labelledby="playlist-heading"
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) close()
      }}
      onClick={(event) => {
        if (!busy && event.target === dialog.current) close()
      }}
    >
      <div className="inside">
        <div className="between">
          <h2 id="playlist-heading">{title}</h2>
          <button className="icon" aria-label="Close dialog" disabled={busy} onClick={close}>
            <X />
          </button>
        </div>
        {!enabled ? (
          <p>Playlists are unavailable on this server.</p>
        ) : song ? (
          <PlaylistPicker song={song} />
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault()
              void save()
            }}
          >
            {deleting ? (
              <p>
                Delete “{list?.name}” for everyone using this library? The songs will stay in
                the library.
              </p>
            ) : (
              <label>
                Playlist name
                <input
                  required
                  maxLength={80}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Give your playlist a name"
                />
              </label>
            )}
            {(stale || error) && (
              <div className="err" role="alert">
                {stale
                  ? 'This playlist changed elsewhere. Close this dialog to check the latest version.'
                  : error}
              </div>
            )}
            <div className="flex pl-confirm">
              <button type="button" className="btn" disabled={busy} onClick={close}>
                Cancel
              </button>
              <button
                type="submit"
                className={'btn ' + (deleting ? 'pl-danger' : 'primary')}
                disabled={
                  busy || stale || (!deleting && (!name.trim() || name.trim() === list?.name))
                }
              >
                {deleting ? 'Delete playlist' : list ? 'Save' : 'Create playlist'}
              </button>
            </div>
          </form>
        )}
      </div>
    </dialog>
  )
}

type PageProps = {
  id: string
  songs: Song[]
  upcoming: string[]
  activeId?: string
  row: (song: Song) => ReactNode
  play: (first: Song, order: string[]) => void
  append: (ids: string[]) => void
  library: () => void
  deleted: () => void
}

export function PlaylistPage(props: PageProps) {
  const { playlists, loading, enabled, error, refresh } = usePlaylists()
  const list = playlists.find((p) => p.id === props.id)
  if (loading)
    return (
      <p className="quiet" role="status">
        Loading playlist…
      </p>
    )
  if (!list)
    return (
      <div className="empty">
        <ListMusic />
        <h3>
          {!enabled
            ? 'Playlists are unavailable on this server'
            : error || 'This playlist is no longer available'}
        </h3>
        <button className="btn" onClick={error ? refresh : props.library}>
          {error ? 'Try again' : 'Browse songs'}
        </button>
      </div>
    )
  return <Tracks key={list.id} {...props} list={list} />
}

function Tracks({
  list,
  songs,
  row,
  upcoming,
  activeId,
  play,
  append,
  library,
  deleted,
}: PageProps & { list: Playlist }) {
  const { update } = usePlaylists()
  const [edit, setEdit] = useState<{ list: Playlist; deleting: boolean }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const panel = useRef<HTMLDivElement>(null)
  const byId = new Map(songs.map((s) => [s.id, s]))
  const ids = list.songIds
  const tracks = ids.map((id) => byId.get(id))
  const ready = tracks.filter((s): s is Song => s?.status === 'ready')
  const available = tracks
    .filter((s): s is Song => s?.status === 'ready' || s?.status === 'processing')
    .map((s) => s.id)
  const additions = available.filter((id) => id !== activeId && !upcoming.includes(id))
  const minutes = Math.round(tracks.reduce((t, s) => t + (s?.duration || 0), 0) / 60)
  async function save(songIds: string[]) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await update(list, { songIds })
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const drag = useQueueDrag(panel, ids.join(','), (from, to) => {
    const next = ids.slice()
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved)
    void save(next)
  })
  return (
    <>
      <div className="pl-title">
        <div className="pl-cover" aria-hidden="true">
          {tracks[0]?.cover ? <img alt="" src={tracks[0].cover} /> : <ListMusic />}
        </div>
        <div className="grow">
          <div className="eyebrow">Playlist</div>
          <h1>{list.name}</h1>
          <div className="quiet">
            {ids.length} {ids.length === 1 ? 'song' : 'songs'}
            {minutes > 0 &&
              ' · ' +
                (minutes >= 60 ? Math.floor(minutes / 60) + 'h ' : '') +
                (minutes % 60) +
                'm'}
            {ready.length !== ids.length && ' · ' + ready.length + ' ready'}
          </div>
        </div>
      </div>
      <div className="flex pl-actions">
        <button
          className="btn compact primary"
          disabled={!ready.length}
          onClick={() => play(ready[0], [...new Set([...available, ...upcoming])])}
        >
          <Play fill="currentColor" /> Play
        </button>
        <button
          className="btn compact"
          disabled={!additions.length}
          onClick={() => append(additions)}
        >
          <ListPlus /> Add to queue
        </button>
        <div className="grow" />
        <button
          className="icon"
          title="Rename playlist"
          aria-label="Rename playlist"
          disabled={busy}
          onClick={() => setEdit({ list, deleting: false })}
        >
          <Pencil />
        </button>
        <button
          className="icon"
          title="Delete playlist"
          aria-label="Delete playlist"
          disabled={busy}
          onClick={() => setEdit({ list, deleting: true })}
        >
          <Trash2 />
        </button>
      </div>
      {error && (
        <div role="alert" className="err">
          {error}
        </div>
      )}
      {!ids.length && (
        <div className="empty">
          <Library />
          <h3>Add songs to this playlist</h3>
          <p>Choose “Save to playlist” beside a song in your library.</p>
          <button className="btn" onClick={library}>
            <Plus /> Browse songs
          </button>
        </div>
      )}
      <span className="sq-announcement" role="status">
        {drag.announcement}
      </span>
      <div
        ref={panel}
        className="pl-tracks"
        role="list"
        aria-label="Playlist songs"
        aria-busy={busy}
      >
        <div role="presentation">
          {tracks.map((song, i) => {
            const title = song?.title ?? 'Unavailable song'
            return (
              <div className={'pl-track' + drag.rowClass(i)} key={ids[i]} role="listitem">
                <button
                  className="icon pl-grip"
                  title="Drag to reorder or use the up and down arrow keys"
                  aria-label={
                    'Reorder ' + title + ', position ' + (i + 1) + ' of ' + ids.length
                  }
                  {...(busy ? {} : drag.handle(i, ids.length))}
                  aria-disabled={busy || ids.length < 2}
                >
                  <GripVertical />
                </button>
                {song ? row(song) : <span className="grow quiet">{title}</span>}
                <button
                  className="icon pl-remove"
                  aria-label={'Remove ' + title + ' from playlist'}
                  disabled={busy}
                  title="Remove from playlist"
                  onClick={() => void save(ids.filter((_, index) => index !== i))}
                >
                  <CircleMinus />
                </button>
              </div>
            )
          })}
        </div>
      </div>
      {edit && <PlaylistDialog {...edit} close={() => setEdit(undefined)} deleted={deleted} />}
    </>
  )
}
