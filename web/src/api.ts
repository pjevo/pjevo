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
export type CatalogLinks = { domain: string; shortDomain?: string }
const exampleLinks = { domain: 'catalog.example', shortDomain: 'short.example' }
let links: CatalogLinks = exampleLinks

// Only the app's health response configures link destinations. A catalog
// search result may identify a recording but cannot supply a link host.
function domainName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(value)
}
export function configureLinks(config: CatalogLinks = exampleLinks) {
  if (!domainName(config?.domain) ||
      (config.shortDomain !== undefined && !domainName(config.shortDomain)))
    throw new Error('Invalid catalog link domain')
  links = { domain: config.domain, shortDomain: config.shortDomain }
}
export function videoLink(id: string, source?: 'video') {
  const host = source === 'video' ? 'www' : 'music'
  return `https://${host}.${links.domain}/watch?v=${encodeURIComponent(id)}`
}
export const asSong = (item: SearchResult) => ({
  url: videoLink(item.externalId, item.catalogSource),
  title: item.title,
  artist: item.artist,
  cover: item.cover,
  duration: item.duration,
})
export function match(s: Song, q: string) {
  return (s.title + ' ' + s.artist + ' ' + s.album)
    .toLocaleLowerCase()
    .includes(q.trim().toLocaleLowerCase())
}

// Canonicalize a single video. Playlist, radio and sharing parameters never
// become part of the recording identity or the URL submitted for download.
function parseVideo(term: string) {
  try {
    const raw = term.trim()
    if (!/^https:\/\//i.test(raw) || /[\\\u0000-\u001f\u007f]/.test(raw)) return
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return
    const { domain, shortDomain } = links
    const music = url.host === 'music.' + domain
    const path = url.pathname.replace(/\/$/, '')
    const ids = url.searchParams.getAll('v')
    let id: string | undefined
    if (url.host === shortDomain && !ids.length) id = path.slice(1)
    else if (music || [domain, 'www.' + domain, 'm.' + domain].includes(url.host)) {
      if (path === '/watch' && ids.length === 1) id = ids[0]
      else if (!music && !ids.length) {
        const match = /^\/(shorts|live|embed)\/([\w-]{11})$/.exec(path)
        if (match?.[1] === 'embed' && ['videoseries', 'live_stream'].includes(match[2])) return
        id = match?.[2]
      }
    }
    if (id && /^[\w-]{11}$/.test(id)) return { id, music }
  } catch {}
}
export function linkId(term: string) {
  return parseVideo(term)?.id ?? ''
}
export function catalogSource(term: string) {
  return parseVideo(term)?.music === false ? ('video' as const) : undefined
}
