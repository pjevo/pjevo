import type { Modal, Page } from './api'
import type { Dock } from './Player'
import type { Song } from './types'

const paths: Record<Exclude<Page, 'Playlist'>, string> = {
  Home: '',
  Explore: 'explore',
  Requests: 'requests',
  Songs: 'songs',
  Artists: 'artists',
  Albums: 'albums',
  'Liked songs': 'liked',
  'Recently played': 'recent',
  'Crno-bijeli svijet': 'playlists/crno-bijeli-svijet',
}
export const artists = [
  'Queen',
  'Adele',
  'ABBA',
  'Lady Gaga',
  'The Weeknd',
  'Beyoncé',
  'Coldplay',
  'Bruno Mars',
  'Taylor Swift',
  'Daft Punk',
  'Billie Eilish',
]
// Keep existing Music bookmarks working.
const scopes = { All: '', Library: 'library', 'Music catalog': 'music', Videos: 'videos' }
const docks = [
  'mixer',
  'devices',
  'feedback',
  'editor',
  'credits',
  'playlists',
  'account',
  'closed',
] as const
const queueTabs = ['up', 'suggestions', 'search'] as const
const dialogs = [
  'details',
  'acquire',
  'import',
  'about',
  'request',
  'new-playlist',
  'playlists',
] as const
type Dialog = { type: (typeof dialogs)[number]; id?: string }
export type SearchOrder = 'Popularity' | 'Relevance'
export type QueueView = {
  tab: (typeof queueTabs)[number]
  text: string
  local: boolean
  order?: SearchOrder
}
export type Route = {
  page: Page
  playlist?: string
  collection?: string
  completed?: boolean
  q: string
  scope: keyof typeof scopes
  order?: SearchOrder
  genre: string
  sort: 'Newest' | 'Title' | 'Artist'
  sing?: string
  panel?: Dock | 'closed'
  dialog?: Dialog
  queue?: QueueView
}
export function pageRoute(page: Page): Route {
  return { page, q: '', scope: 'All', genre: '', sort: 'Newest' }
}
export function playlistRoute(id: string): Route {
  return { ...pageRoute('Playlist'), playlist: id }
}
function oneOf<T extends string>(choices: readonly T[], value: string | null) {
  return choices.find((v) => v === value)
}
function bySlug<T extends string>(choices: Record<T, string>, slug: string | null) {
  return (Object.keys(choices) as T[]).find((key) => choices[key] === slug)
}

export function readRoute(url: URL): Route {
  const path = url.pathname.replace(/^\/|\/$/g, '')
  const params = url.searchParams
  const sing = /^sing\/([\w-]{1,128})$/.exec(path)?.[1]
  const slug = sing || path === 'search' ? params.get('from') : path
  const completed = slug === 'requests/completed'
  const playlist = /^playlists\/([\w-]{1,96})$/.exec(slug ?? '')?.[1]
  const route =
    playlist && slug !== paths['Crno-bijeli svijet']
      ? playlistRoute(playlist)
      : pageRoute(completed ? 'Requests' : (bySlug(paths, slug) ?? 'Home'))
  if (completed) route.completed = true
  const collection = params.get('id')
  if ((route.page === 'Artists' || route.page === 'Albums') && collection)
    route.collection = collection
  if (sing || path === 'search') {
    route.q = params.get('q')?.slice(0, 1024) ?? ''
    if (route.q) route.scope = bySlug(scopes, params.get('scope')) ?? 'All'
    if (route.q && params.get('order') === 'relevance') route.order = 'Relevance'
  }
  if (route.page === 'Explore') route.genre = oneOf(artists, params.get('artist')) ?? ''
  if (params.get('sort') === 'title') route.sort = 'Title'
  if (params.get('sort') === 'artist') route.sort = 'Artist'
  if (sing) {
    route.sing = sing
    route.panel = oneOf(docks, params.get('panel'))
  }
  if (!sing && params.get('panel') === 'devices') route.panel = 'devices'
  const tab = oneOf(queueTabs, params.get('queue'))
  const type = oneOf(dialogs, params.get('dialog'))
  if (!sing && route.panel === 'devices') return route
  if (tab) {
    route.queue = {
      tab,
      text: params.get('find')?.slice(0, 1024) ?? '',
      local: params.get('local') === '1',
      ...(params.get('findOrder') === 'relevance' && { order: 'Relevance' }),
    }
  } else if (!sing && type) {
    const id = params.get('song')
    if (
      type === 'about' ||
      type === 'request' ||
      type === 'new-playlist' ||
      (type === 'import' && !id)
    )
      route.dialog = { type }
    else if (id && /^[\w-]{1,128}$/.test(id)) route.dialog = { type, id }
  }
  return route
}

export function urlFor(route: Route) {
  const { page, q, scope, genre, sort, sing, panel, queue, dialog } = route
  const params = new URLSearchParams()
  const slug =
    page === 'Playlist'
      ? 'playlists/' + encodeURIComponent(route.playlist ?? '')
      : page === 'Requests' && route.completed
        ? 'requests/completed'
        : paths[page]
  const path = sing ? 'sing/' + encodeURIComponent(sing) : q ? 'search' : slug
  if (q) {
    params.set('q', q)
    if (scopes[scope]) params.set('scope', scopes[scope])
    if (route.order === 'Relevance') params.set('order', 'relevance')
  }
  if ((sing || q) && slug) params.set('from', slug)
  if ((page === 'Artists' || page === 'Albums') && route.collection)
    params.set('id', route.collection)
  if (page === 'Explore' && genre) params.set('artist', genre)
  if (sort !== 'Newest') params.set('sort', sort.toLowerCase())
  if ((sing && panel) || panel === 'devices') params.set('panel', panel)
  if (queue) {
    params.set('queue', queue.tab)
    if (queue.text) params.set('find', queue.text)
    if (queue.local) params.set('local', '1')
    if (queue.order === 'Relevance') params.set('findOrder', 'relevance')
  } else if (!sing && dialog) {
    params.set('dialog', dialog.type)
    if (dialog.id) params.set('song', dialog.id)
  }
  return '/' + path + (params.size ? '?' + params : '')
}

// Resolve identifiers against the loaded library. Opening a URL never submits a form.
export function resolveModal(route: Route, songs: Song[]): Modal | null {
  if (route.queue) return { type: 'queue' }
  if (!route.dialog) return null
  const { type, id } = route.dialog
  if (type === 'about' || type === 'new-playlist') return { type }
  if (type === 'request') return { type, url: route.q }
  const song = songs.find((s) => s.id === id)
  if (type === 'import' && !id) return { type }
  return song ? { type, song } : null
}
