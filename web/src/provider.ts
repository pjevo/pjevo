import { api, linkId, videoLink, catalogSource, configureLinks, type CatalogLinks } from './api.ts'
import type { SearchResult } from './types'

export type Provider = {
  mode: 'service' | 'disabled' | 'remote'
  origin?: string
  links?: CatalogLinks
}
type Health = {
  offline?: boolean
  hosted?: boolean
  provider?: Provider | { mode: 'builtin'; links?: CatalogLinks }
}

export function providerFromHealth({ offline, hosted, provider }: Health): Provider {
  const links = provider?.links ? { links: provider.links } : {}
  if (offline) return { mode: 'disabled', ...links }
  if (provider?.mode === 'service') return { mode: 'service', ...links }
  if (provider?.mode === 'remote') return { mode: 'remote', origin: provider.origin, ...links }
  // Older desktop servers used the same API and had no provider field at first.
  if (!hosted && (!provider || provider.mode === 'builtin')) return { mode: 'service' }
  return { mode: 'disabled', ...links }
}

type Manifest = { capabilities: string[]; surfaces: string[] }
let provider: Provider = { mode: 'disabled' }
let manifest: Manifest | undefined
let lifetime = new AbortController()

export function configureProvider(config: Provider = { mode: 'disabled' }): Provider {
  configureLinks(config.links)
  if (config.mode === provider.mode && config.origin === provider.origin &&
      config.links?.domain === provider.links?.domain &&
      config.links?.shortDomain === provider.links?.shortDomain) return provider
  lifetime.abort()
  lifetime = new AbortController()
  manifest = undefined
  provider = { ...config }
  return provider
}

function providerOrigin(raw?: string) {
  if (!raw || !/^https:\/\/[^@\\/?#\s\u0000-\u001f\u007f]+\/?$/i.test(raw))
    throw new Error('Invalid catalog provider origin')
  return new URL(raw).origin
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function readManifest(value: unknown): Manifest {
  const strings = (list: unknown): list is string[] =>
    Array.isArray(list) && list.every((item) => typeof item === 'string')
  if (
    !record(value) ||
    value.protocolVersion !== 1 ||
    typeof value.id !== 'string' || !value.id.trim() ||
    typeof value.name !== 'string' || !value.name.trim() ||
    !strings(value.capabilities) ||
    !strings(value.surfaces)
  )
    throw new Error('Unsupported catalog provider manifest')
  return { capabilities: value.capabilities, surfaces: value.surfaces }
}

async function get(url: URL, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url.href, {
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
    signal,
  })
  if (!response.ok || !response.body) throw new Error('Catalog provider unavailable')
  // Limit decoded bytes even for compressed responses or missing Content-Length.
  let remaining = 512 * 1024
  const body = response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      remaining -= chunk.byteLength
      if (remaining < 0) throw new Error('Catalog response too large')
      controller.enqueue(chunk)
    },
  }))
  try {
    return await new Response(body).json()
  } catch {
    signal.throwIfAborted()
    throw new Error('Unexpected catalog response')
  }
}

function artwork(value: unknown, origin: string) {
  if (typeof value !== 'string' || value.length > 2048) return null
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && url.origin === origin && !url.username && !url.password)
      return url.href
  } catch {}
  return null
}

// Only the separate catalog promises anonymous CORS for its artwork.
export function catalogImageCors(url: string) {
  return provider.mode === 'remote' && provider.origin && artwork(url, provider.origin)
    ? 'anonymous' as const
    : undefined
}

// Copy only the display fields. Playback and acquisition URLs never come from the provider.
function results(data: unknown, origin: string, surface: string, requestedId: string) {
  let rows: unknown[]
  if (Array.isArray(data)) rows = data
  else if (record(data) && Array.isArray(data.items)) rows = data.items
  else if (requestedId && record(data)) rows = [data]
  else throw new Error('Unexpected catalog response')
  const videos = new Map<string, SearchResult>()
  for (const row of rows) {
    if (!record(row)) continue
    const { externalId: id, title, artist, duration, viewCount, countKind } = row
    if (
      typeof id !== 'string' || !/^[\w-]{11}$/.test(id) ||
      videos.has(id) ||
      (requestedId && requestedId !== id) ||
      (row.surface != null && row.surface !== surface) ||
      (row.catalogSource != null && (row.catalogSource !== 'video' || surface !== 'video')) ||
      typeof title !== 'string' || !title.trim() ||
      typeof artist !== 'string' || !artist.trim()
    )
      continue
    const video: SearchResult = {
      externalId: id,
      title: title.trim().slice(0, 250),
      artist: artist.trim().slice(0, 250),
      cover: artwork(row.cover, origin),
      duration:
        typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : null,
    }
    if (surface === 'video') video.catalogSource = 'video'
    if (typeof viewCount === 'number' && Number.isSafeInteger(viewCount) && viewCount >= 0) {
      video.viewCount = viewCount
      if (countKind === 'views' || countKind === 'plays') video.countKind = countKind
    }
    videos.set(id, video)
    if (requestedId || videos.size >= 100) break
  }
  return [...videos.values()]
}

export async function catalogSearch(
  params: URLSearchParams,
  signal?: AbortSignal,
): Promise<SearchResult[]> {
  if (provider.mode === 'service') return api<SearchResult[]>('search?' + params, { signal })
  if (provider.mode !== 'remote') return []
  const query = params.get('q')?.trim()
  if (!query) return []
  const origin = providerOrigin(provider.origin)
  const link = /^https?:\/\//i.test(query)
  const id = link ? linkId(query) : ''
  if (link && !id) throw new Error('Enter a link to a single video or song')
  const action = link ? 'resolve' : query === '__pjevo_global_top__' ? 'charts' : 'search'
  const linkSource = link ? catalogSource(query) : undefined
  const source = link ? linkSource : params.get('source')
  const surface = action !== 'charts' && source === 'video' ? 'video' : 'music'
  const deadline = AbortSignal.any([
    lifetime.signal,
    AbortSignal.timeout(15_000),
    ...(signal ? [signal] : []),
  ])
  deadline.throwIfAborted()
  if (!manifest) {
    const data = await get(new URL('/v1/manifest', origin), deadline)
    deadline.throwIfAborted()
    manifest = readManifest(data)
  }
  if (!manifest.capabilities.includes(action) || !manifest.surfaces.includes(surface))
    throw new Error('This catalog feature is unavailable')

  const url = new URL('/v1/' + action, origin)
  if (link) url.searchParams.set('url', videoLink(id, linkSource))
  else {
    if (action === 'search') url.searchParams.set('q', query)
    url.searchParams.set('surface', surface)
  }
  const data = await get(url, deadline)
  deadline.throwIfAborted()
  return results(data, origin, surface, id)
}
