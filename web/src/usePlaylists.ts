import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { api, send } from './api'

export type Playlist = { id: string; name: string; songIds: string[]; revision: number }
type Changes = Partial<Pick<Playlist, 'name' | 'songIds'>>
const path = (p: Playlist) => 'playlists/' + encodeURIComponent(p.id)

export function usePlaylistStore(enabled: boolean) {
  const [lists, setLists] = useState<Playlist[]>()
  const [error, setError] = useState('')
  const generation = useRef(0)
  const refresh = useCallback(async () => {
    if (!enabled) return
    const id = ++generation.current
    try {
      const result = await api<Playlist[]>('playlists', { cache: 'no-store' })
      if (id !== generation.current) return
      setLists(result)
      setError('')
    } catch {
      if (id === generation.current) setError('Could not load playlists. Try again.')
    }
  }, [enabled])

  useEffect(() => {
    if (!enabled) return
    void refresh()
    // Other browsers can edit the shared list. Keep this independent of the
    // much faster preparation polls, and stop polling in the background.
    const check = () => {
      if (!document.hidden) void refresh()
    }
    const timer = window.setInterval(check, 15_000)
    document.addEventListener('visibilitychange', check)
    return () => {
      generation.current++
      clearInterval(timer)
      document.removeEventListener('visibilitychange', check)
    }
  }, [enabled, refresh])

  async function commit<T>(request: Promise<T>, apply: (rows: Playlist[], value: T) => Playlist[]) {
    try {
      const result = await request
      // Ignore a GET started before the mutation was acknowledged.
      generation.current++
      setLists((rows) => apply(rows ?? [], result))
      setError('')
      return result
    } catch (e) {
      if ((e as { status?: number }).status === 409) {
        await refresh()
        throw new Error('This playlist changed elsewhere. Check the latest version and try again.')
      }
      throw e
    }
  }
  return {
    enabled,
    savedIds: useMemo(() => new Set(lists?.flatMap((p) => p.songIds)), [lists]),
    playlists: enabled ? (lists ?? []) : [],
    loading: enabled && !lists && !error,
    error: enabled ? error : '',
    refresh,
    create: (name: string, songIds: string[]) =>
      commit(send<Playlist>('playlists', { name: name.trim(), songIds }), (rows, p) => [
        p,
        ...rows.filter((row) => row.id !== p.id),
      ]),
    update: (p: Playlist, changes: Changes) =>
      commit(
        send<Playlist>(path(p), { ...changes, revision: p.revision }, 'PATCH'),
        (rows, saved) =>
          rows.map((row) => (row.id === p.id && row.revision <= saved.revision ? saved : row)),
      ),
    remove: (p: Playlist) =>
      commit(api(path(p) + '?revision=' + p.revision, { method: 'DELETE' }), (rows) =>
        rows.filter((row) => row.id !== p.id),
      ),
  }
}

export const PlaylistContext = createContext<ReturnType<typeof usePlaylistStore> | null>(null)
export function usePlaylists() {
  const store = useContext(PlaylistContext)
  if (!store) throw new Error('Missing PlaylistContext')
  return store
}
