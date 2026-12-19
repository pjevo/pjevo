import { accountHeaders, handleStatus, refreshBalance } from './account.ts'
import type { Details, Song, SearchResult } from './types'
export function canRetrySource(song?: Song) {
  return song?.status === 'failed' && (song.hasSource ?? !song.externalId)
}

export function hasSyncedReplacement(details: Details) {
  return (
    !details.lyricsDraft &&
    /^Lyrics repair · (Music catalog|LRCLIB)/i.test(details.repairCredit ?? '')
  )
}
export type Page =
  | 'Home'
  | 'Explore'
  | 'Requests'
  | 'Songs'
  | 'Liked songs'
  | 'Recently played'
  | 'Playlist'
  | 'Crno-bijeli svijet'
export type Modal =
  | { type: 'new-playlist' }
  | { type: 'playlists'; song: Song }
  | { type: 'request'; url?: string }
  | { type: 'import'; song?: Song }
  | { type: 'queue' }
  | { type: 'details'; song: Song }
  | { type: 'acquire'; song: Song }
  | { type: 'about' }
export async function api<T>(url: string, options?: RequestInit): Promise<T> {
  const r = await fetch('/api/' + url, {
    ...options,
    headers: accountHeaders(options?.headers),
  })
  if (!r.ok) handleStatus(r.status)
  else if (
    options?.method === 'POST' &&
    (url === 'requests' || url === 'import' || url.endsWith('/retry'))
  )
    void refreshBalance()
  const data = await r.json().catch(() => ({}))
  if (!r.ok)
    throw Object.assign(new Error(data.error || 'Could not complete the request'), {
      status: r.status,
    })
  return data as T
}
export function send<T>(url: string, data: unknown = {}, method = 'POST') {
  return api<T>(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
}
export function runtime(n: number | null) {
  return n ? Math.floor(n / 60) + ':' + String(Math.floor(n % 60)).padStart(2, '0') : '—'
}
export function getStore<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem('pjevo.' + key) ?? 'null') ?? fallback
  } catch {
    return fallback
  }
}
export function saveStore(key: string, value: unknown) {
  try {
    localStorage.setItem('pjevo.' + key, JSON.stringify(value))
  } catch {}
}
export function matchesVideo(song: Song, id: string) {
  return !!id && (song.externalId === id || song.requestedExternalId === id)
}
// Persist the identifier returned by the catalog. Display URLs and artwork
// are never part of a recording request.
export const asSong = (item: SearchResult) => ({
  externalId: item.externalId,
  catalogSource: item.catalogSource,
  title: item.title,
  artist: item.artist,
  duration: item.duration,
})
export function match(s: Song, q: string) {
  return (s.title + ' ' + s.artist + ' ' + s.album)
    .toLocaleLowerCase()
    .includes(q.trim().toLocaleLowerCase())
}
