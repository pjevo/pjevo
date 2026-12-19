import { useState } from 'react'
import { Check, ListMusic, LoaderCircle, Music2, Plus, RefreshCw, X } from 'lucide-react'
import { usePlaylists, type Playlist } from './usePlaylists'
import type { Song } from './types'
import './playlist-picker.css'

// A track change starts a fresh form. A pending response still updates the
// shared playlist store but can't put the old receipt on the new recording.
export default function PlaylistPicker({ song }: { song: Song }) {
  return <Picker key={song.id} song={song} />
}

function Picker({ song }: { song: Song }) {
  const { playlists, enabled, loading, error, refresh, create, update } = usePlaylists()
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [pending, setPending] = useState('')
  const [receipt, setReceipt] = useState('')
  const [problem, setProblem] = useState('')
  const editing = creating || (!loading && !playlists.length)
  const valid = song.status === 'ready' || song.status === 'processing'

  async function save(list?: Playlist) {
    if (!valid || pending || (!list && !name.trim())) return
    setPending(list?.id ?? 'new')
    setProblem('')
    setReceipt('')
    try {
      if (!list) {
        const added = await create(name.trim(), [song.id])
        setReceipt('Created and saved to ' + added.name)
        setCreating(false)
        setName('')
        return
      }
      const remove = list.songIds.includes(song.id)
      const songIds = remove
        ? list.songIds.filter((id) => id !== song.id)
        : [...list.songIds, song.id]
      const saved = await update(list, { songIds })
      setReceipt((remove ? 'Removed from ' : 'Saved to ') + saved.name)
    } catch (e) {
      setProblem(e instanceof Error ? e.message : 'Could not save your playlist. Try again.')
    } finally {
      setPending('')
    }
  }

  return (
    <div className="playlistPicker">
      <div className="pp-track">
        <Music2 size={17} />
        <span>
          <b title={song.title}>{song.title}</b>
          <small>{song.artist}</small>
        </span>
      </div>
      {!valid ? (
        <p role="alert">Start preparing the song before adding it to a playlist.</p>
      ) : !enabled && !loading && !error ? (
        <p role="status">Playlists are unavailable on this server.</p>
      ) : (
        <>
          {error && (
            <div className="pp-error">
              <p role="alert">{error}</p>
              <button type="button" disabled={loading} onClick={() => void refresh()}>
                <RefreshCw size={15} /> Retry
              </button>
            </div>
          )}
          {loading && !playlists.length ? (
            <p role="status">Loading playlists…</p>
          ) : !enabled || (error && !playlists.length) ? null : editing ? (
            <form
              className="pp-create"
              onSubmit={(event) => {
                event.preventDefault()
                void save()
              }}
            >
              <input
                type="text"
                placeholder="Playlist name"
                aria-label="Playlist name"
                maxLength={80}
                value={name}
                onChange={(e) => setName(e.target.value)}
                autoComplete="off"
                autoFocus={creating}
                disabled={!!pending}
              />
              <div>
                {playlists.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setCreating(false)
                      setProblem('')
                    }}
                    disabled={!!pending}
                  >
                    <X size={15} /> Cancel
                  </button>
                )}
                <button
                  className="pp-primary"
                  type="submit"
                  disabled={!name.trim() || !!pending}
                >
                  {pending === 'new' ? (
                    <LoaderCircle className="spin" size={16} />
                  ) : (
                    <Plus size={16} />
                  )}
                  Create
                </button>
              </div>
            </form>
          ) : (
            <button
              type="button"
              className="pp-new"
              disabled={!!pending}
              onClick={() => {
                setReceipt('')
                setProblem('')
                setCreating(true)
              }}
            >
              <Plus size={17} /> New playlist
            </button>
          )}
          {problem ? <p role="alert">{problem}</p> : receipt && <p role="status">{receipt}</p>}
          {playlists.length > 0 && (
            <div className="pp-lists" role="group" aria-label="Your playlists">
              {playlists.map((list) => {
                const count = list.songIds.length
                const checked = list.songIds.includes(song.id)
                const full = !checked && count >= 1000
                return (
                  <button
                    key={list.id}
                    className="pp-option"
                    type="button"
                    aria-pressed={checked}
                    aria-label={list.name}
                    title={full ? 'Playlist full' : list.name}
                    disabled={!!pending || full || !enabled}
                    onClick={() => void save(list)}
                  >
                    <ListMusic size={19} />
                    <span>
                      <b>{list.name}</b>
                      <small>
                        {full ? 'Playlist full' : count + (count === 1 ? ' song' : ' songs')}
                      </small>
                    </span>
                    {pending === list.id ? (
                      <LoaderCircle className="spin" size={19} />
                    ) : (
                      <i>{checked && <Check size={14} />}</i>
                    )}
                  </button>
                )
              })}
            </div>
          )}
        </>
      )}
    </div>
  )
}
