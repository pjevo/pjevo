import { api } from './api.ts'
import type { SearchResult } from './types'

type Manifest = { capabilities: string[]; surfaces: string[]; domains: string[] }
type Recording = Pick<SearchResult, 'externalId' | 'catalogSource'>
type Plugin = Manifest & {
  id: string
  name: string
  namespace: string
  legacyIds: boolean
  links?: { music?: string; video?: string }
  recordings?: Record<string, Recording>
}
export type Provider = {
  mode: 'service' | 'disabled' | 'remote'
  origin?: string
  plugins?: Plugin[]
}
type Health = {
  offline?: boolean
  hosted?: boolean
  provider?: Provider | { mode: 'builtin' }
}

export function providerFromHealth({ offline, hosted, provider }: Health): Provider {
  if (offline) return { mode: 'disabled' }
  if (provider?.mode === 'service') {
    // An explicitly empty registry must never enable the old single-service fallback.
    if ('plugins' in provider) {
      const plugins = Array.isArray(provider.plugins) ? provider.plugins.filter(isPlugin) : []
      return plugins.length ? { mode: 'service', plugins } : { mode: 'disabled' }
    }
    return { mode: 'service' }
  }
  if (provider?.mode === 'remote') return { mode: 'remote', origin: provider.origin }
  // Older desktop servers used the same API and had no provider field at first.
  if (!hosted && (!provider || provider.mode === 'builtin')) return { mode: 'service' }
  return { mode: 'disabled' }
}

let provider: Provider = { mode: 'disabled' }
let manifest: Manifest | undefined
let lifetime = new AbortController()

export function configureProvider(config: Provider = { mode: 'disabled' }): Provider {
  if (JSON.stringify(config) === JSON.stringify(provider)) return provider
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

function strings(list: unknown): list is string[] {
  return Array.isArray(list) && list.every((item) => typeof item === 'string')
}

function isPlugin(value: unknown): value is Plugin {
  return record(value) &&
    typeof value.id === 'string' && !!value.id.trim() &&
    typeof value.name === 'string' && !!value.name.trim() &&
    typeof value.namespace === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(value.namespace) &&
    typeof value.legacyIds === 'boolean' &&
    strings(value.capabilities) && strings(value.surfaces) && strings(value.domains)
}

const externalId = /^(?:([a-z][a-z0-9-]{0,47})~)?([A-Za-z0-9_-]{1,96})$/

export function validExternalId(id: unknown): id is string {
  return typeof id === 'string' && externalId.test(id)
}

function supportsSurface(surfaces: string[], surface: string) {
  return !surfaces.length || surfaces.includes(surface)
}

function recordingPlugins(id: string, source?: 'video') {
  const parsed = externalId.exec(id)
  if (!parsed) return []
  return provider.plugins?.filter((plugin) =>
    (parsed[1] ? parsed[1] === plugin.namespace && !plugin.legacyIds : plugin.legacyIds) &&
    supportsSurface(plugin.surfaces, source ?? 'music'),
  ) ?? []
}

// Curated references are local labels. Only a connected plugin can translate
// one into an ID, and the result must belong to that plugin's namespace.
export function recordingsFor(ref: string): Recording[] {
  const found: Recording[] = []
  for (const plugin of provider.plugins ?? []) {
    if (!record(plugin.recordings) || !Object.hasOwn(plugin.recordings, ref)) continue
    const item = plugin.recordings[ref]
    if (!item || !validExternalId(item.externalId)) continue
    const { externalId, catalogSource } = item
    if (catalogSource != null && catalogSource !== 'video') continue
    if (!recordingPlugins(externalId, catalogSource).includes(plugin)) continue
    found.push(catalogSource ? { externalId, catalogSource } : { externalId })
  }
  return found
}

export function catalogName(id?: string | null, source?: 'video') {
  if (!id) return
  const matches = recordingPlugins(id, source)
  return matches.find((p) => p.capabilities.some((c) => ['search', 'resolve', 'charts'].includes(c)))
    ?.name ?? matches[0]?.name
}

export function pluginName(key: string) {
  const scoped = /^plugin:([a-z][a-z0-9-]{0,47}):/.exec(key)?.[1]
  return provider.plugins?.find((plugin) => plugin.id === (scoped ?? key))?.name ?? scoped
}

export function isAudioRetry(key: string) {
  return key === 'video' || /^plugin:[^:]+:(?:limit:)?audio$/.test(key)
}

export function audioPlugin(id?: string | null, source?: 'video') {
  return id ? recordingPlugins(id, source).find((p) => p.capabilities.includes('audio')) : undefined
}

export function canAcquire(id?: string | null, source?: 'video') {
  if (provider.mode !== 'service' || !validExternalId(id)) return false
  if (!provider.plugins) return !id.includes('~')
  return !!audioPlugin(id, source)
}

export function supportsCatalog(capability: string, surface?: string) {
  if (provider.mode === 'disabled') return false
  if (capability === 'resolve') {
    if (provider.mode === 'remote') return !manifest ||
      (manifest.capabilities.includes(capability) && !!manifest.domains.length)
    return !!provider.plugins?.some((p) => p.capabilities.includes(capability) && p.domains.length)
  }
  if (!provider.plugins) return true
  return provider.plugins.some((p) =>
    p.capabilities.includes(capability) && (!surface || supportsSurface(p.surfaces, surface)),
  )
}

// Only advertised exact HTTPS hosts are eligible. The resolver owns every
// detail of the path, query and recording identity.
export function looksLikeLink(term: string) {
  return /^(?:[a-z][a-z0-9+.-]*:\/\/|https?:|\/\/|data:|javascript:|file:)/i.test(term)
}

function linkHost(raw: string) {
  if (/[\s\\\u0000-\u001f\u007f]/.test(raw)) return
  const host = /^https:\/\/([^/?#]+)/i.exec(raw)?.[1]?.toLowerCase()
  if (!host || host.length > 253 ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) return
  try {
    if (new URL(raw).host === host) return host
  } catch {}
}

export function acceptsLink(raw: string) {
  const host = linkHost(raw)
  if (!host || provider.mode === 'disabled') return false
  // Remote manifests load lazily. Recheck before dispatching the actual URL.
  if (provider.mode === 'remote') return !manifest || manifest.domains.includes(host)
  return !!provider.plugins?.some((p) => p.capabilities.includes('resolve') && p.domains.includes(host))
}

export function recordingLink(id: string, source?: 'video') {
  const rawId = externalId.exec(id)?.[2]
  if (!rawId) return
  for (const plugin of recordingPlugins(id, source)) {
    const template = plugin.links?.[source ?? 'music']
    if (typeof template !== 'string' || template.split('{id}').length !== 2) continue
    const host = linkHost(template)
    if (!host || !plugin.domains.includes(host)) continue
    return template.replace('{id}', rawId)
  }
}

function readManifest(value: unknown): Manifest {
  if (
    !record(value) ||
    value.protocolVersion !== 1 ||
    typeof value.id !== 'string' || !value.id.trim() ||
    typeof value.name !== 'string' || !value.name.trim() ||
    !strings(value.capabilities) ||
    !strings(value.surfaces) ||
    (value.domains !== undefined && !strings(value.domains))
  )
    throw new Error('Unsupported catalog provider manifest')
  return { capabilities: value.capabilities, surfaces: value.surfaces, domains: value.domains ?? [] }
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

function metadataText(value: unknown) {
  if (typeof value !== 'string') return ''
  return [...value.replace(/\p{Cc}/gu, '').trim()].slice(0, 250).join('')
}

// Copy only the display fields. Playback and acquisition URLs never come from the provider.
function results(data: unknown, origin: string, surfaces: string[], requested?: string) {
  let rows: unknown[]
  if (Array.isArray(data)) rows = data
  else if (record(data) && Array.isArray(data.items)) rows = data.items
  else if (!requested && record(data)) rows = [data]
  else throw new Error('Unexpected catalog response')
  if (!requested && rows.length > 1) throw new Error('Choose a single recording')
  const videos = new Map<string, SearchResult>()
  for (const row of rows) {
    if (!record(row)) continue
    const { externalId: id, title, artist, duration, viewCount, countKind } = row
    const surface = requested ?? row.surface ?? row.catalogSource ?? 'music'
    if (
      !validExternalId(id) ||
      videos.has(id) ||
      (surface !== 'video' && surface !== 'music') ||
      !supportsSurface(surfaces, surface) ||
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
    const album = metadataText(row.album)
    if (album) video.album = album
    if (Array.isArray(row.artists)) {
      const artists = row.artists.map(metadataText).filter(Boolean).slice(0, 16)
      if (artists.length) video.artists = artists
    }
    if (surface === 'video') video.catalogSource = 'video'
    if (typeof viewCount === 'number' && Number.isSafeInteger(viewCount) && viewCount >= 0) {
      video.viewCount = viewCount
      if (countKind === 'views' || countKind === 'plays') video.countKind = countKind
    }
    videos.set(id, video)
    if (videos.size >= 100) break
  }
  return [...videos.values()]
}

export async function catalogSearch(
  params: URLSearchParams,
  signal?: AbortSignal,
): Promise<SearchResult[]> {
  if (provider.mode === 'disabled') return []
  const query = params.get('q')?.trim()
  if (!query) return []
  const link = looksLikeLink(query)
  const invalidLink = 'Paste an HTTPS link from a connected catalog.'
  if (link && !acceptsLink(query)) throw new Error(invalidLink)
  const action = link ? 'resolve' : query === '__pjevo_global_top__' ? 'charts' : 'search'
  const surface = link ? undefined :
    action === 'search' && params.get('source') === 'video' ? 'video' : 'music'
  if (!supportsCatalog(action, surface)) return []
  if (provider.mode === 'service') {
    const request = new URLSearchParams({ q: query })
    if (surface === 'video') request.set('source', surface)
    const active = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal
    active.throwIfAborted()
    const rows = await api<SearchResult[]>('search?' + request, { signal: active })
    active.throwIfAborted()
    if (!Array.isArray(rows)) throw new Error('Unexpected catalog response')
    if (link && rows.length > 1) throw new Error('Choose a single recording')
    return rows.filter((row) =>
      validExternalId(row?.externalId) &&
      (!provider.plugins || recordingPlugins(row.externalId, row.catalogSource).some((plugin) =>
        plugin.capabilities.includes(action) && (!link || plugin.domains.includes(linkHost(query)!)),
      )),
    )
  }
  const origin = providerOrigin(provider.origin)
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
  if (!manifest.capabilities.includes(action) || (surface && !supportsSurface(manifest.surfaces, surface)))
    throw new Error('This catalog feature is unavailable')

  const url = new URL('/v1/' + action, origin)
  if (!surface) {
    if (!acceptsLink(query)) throw new Error(invalidLink)
    url.searchParams.set('url', query)
  } else {
    if (action === 'search') url.searchParams.set('q', query)
    url.searchParams.set('surface', surface)
  }
  const data = await get(url, deadline)
  deadline.throwIfAborted()
  return results(data, origin, manifest.surfaces, surface)
}
