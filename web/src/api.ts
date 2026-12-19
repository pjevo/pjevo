import { chunkedImports, accountHeaders, handleStatus, refreshBalance } from './account.ts'
import { artistCredits, matchesMusic } from './musicIndex.ts'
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
  | 'Artists'
  | 'Albums'
  | 'Liked songs'
  | 'Recently played'
  | 'Playlist'
export type Modal =
  | { type: 'new-playlist' }
  | { type: 'playlists'; song: Song }
  | { type: 'request'; url?: string }
  | { type: 'import'; song?: Song }
  | { type: 'queue' }
  | { type: 'details'; song: Song }
  | { type: 'acquire'; song: Song }
  | { type: 'cancel'; song: Song }
  | { type: 'about' }
export async function api<T>(url: string, options?: RequestInit): Promise<T> {
  if (chunkedImports && url === 'import' && options?.body instanceof FormData)
    return upload<T>(options.body, options.signal)
  const r = await fetch('/api/' + url, {
    ...options,
    headers: accountHeaders(options?.headers),
  })
  if (!r.ok) handleStatus(r.status)
  else if (
    options?.method === 'POST' &&
    (url === 'requests' || url === 'import' || url.endsWith('/retry') || url.endsWith('/cancel'))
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
  ...(item.artists?.length && { artists: item.artists }),
  ...(item.album && { album: item.album }),
  duration: item.duration,
})
export function match(s: Song, q: string) {
  return matchesMusic([
    s.title, s.artist, s.album, s.music?.albumArtist, s.music?.title,
    ...artistCredits(s).flatMap(({ name, aliases }) => [name, ...(aliases ?? [])]),
  ], q)
}

// Keep each request below both the network ingress limit and isolate memory limit.
// The final metadata request is the only one that can reserve credits.
async function upload<T>(form: FormData, signal?: AbortSignal | null) {
  const { token } = await send<{ token: string }>('import')
  const meta: Record<string, string | number> = {}
  for (const [name, value] of form.entries()) {
    if (typeof value === 'string') {
      meta[name] = value
      continue
    }
    if (!value.size || (name !== 'file' && name !== 'cover')) continue
    const block = 8 * 1024 * 1024
    for (let pos = 0; pos < value.size; pos += block) {
      signal?.throwIfAborted()
      const bytes = await value.slice(pos, pos + block).arrayBuffer()
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
      const checksum = Array.from(digest, (v) => v.toString(16).padStart(2, '0')).join('')
      await api('import/' + token + '/' + name + '/' + pos / block, {
        method: 'PUT',
        headers: { 'X-Content-SHA256': checksum },
        body: bytes,
        signal,
      })
    }
    if (name === 'file') meta.size = value.size
    else {
      meta.coverSize = value.size
      meta.coverType = value.type
    }
  }
  signal?.throwIfAborted()
  const song = await send<T>('import/' + token + '/finish', meta)
  void refreshBalance()
  return song
}
