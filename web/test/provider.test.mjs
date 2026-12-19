import assert from 'node:assert/strict'
import { test } from 'node:test'
import { catalogImageCors, catalogSearch, configureProvider, providerFromHealth } from '../src/provider.ts'

const origin = 'https://catalog.example'
const remote = { mode: 'remote', origin }
const manifest = {
  id: 'catalog',
  name: 'Catalog',
  protocolVersion: 1,
  capabilities: ['search', 'resolve', 'charts'],
  surfaces: ['video', 'music'],
  domains: ['tunes.example'],
}
const video = {
  externalId: 'demo~clip_4',
  title: 'Song',
  artist: 'Artist',
  duration: 123,
  cover: null,
}
const params = new URLSearchParams({ q: 'a & b', source: 'video' })

test('only remote catalog artwork opts into anonymous CORS', (t) => {
  const image = origin + '/cover.jpg'
  assert.equal(catalogImageCors(image), undefined)
  configureProvider(remote)
  t.after(() => configureProvider())
  assert.equal(catalogImageCors(image), 'anonymous')
  assert.equal(catalogImageCors('/media/example/cover.jpg'), undefined)
  assert.equal(catalogImageCors(origin + '.other/cover.jpg'), undefined)
})

function provider(t, ...replies) {
  configureProvider(remote)
  t.after(() => configureProvider())
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(url)
    assert.equal(options.credentials, 'omit')
    assert.equal(options.referrerPolicy, 'no-referrer')
    assert.equal(options.redirect, 'error')
    assert.equal(options.headers, undefined)
    const reply = replies.shift()
    return reply instanceof Response ? reply : Response.json(reply)
  })
  return calls
}

test('only an explicitly configured service enables hosted acquisition', () => {
  const service = { mode: 'service' }
  const disabled = { mode: 'disabled' }
  const builtin = { mode: 'builtin' }
  assert.deepEqual(providerFromHealth({ hosted: true, provider: { ...service, origin } }), service)
  assert.deepEqual(providerFromHealth({ hosted: true, provider: remote }), remote)
  assert.deepEqual(providerFromHealth({ hosted: true, provider: builtin }), disabled)
  assert.deepEqual(providerFromHealth({ hosted: true }), disabled)
  assert.deepEqual(providerFromHealth({ offline: true, provider: service }), disabled)
  assert.deepEqual(providerFromHealth({ provider: builtin }), service)
  assert.deepEqual(providerFromHealth({ provider: disabled }), disabled)
})

test('service keeps the same-origin API contract and disabled performs no fetch', async (t) => {
  configureProvider({ mode: 'service' })
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json([video]))
  const controller = new AbortController()
  assert.deepEqual(await catalogSearch(params, controller.signal), [video])
  const [url, options] = request.mock.calls[0].arguments
  assert.equal(url, '/api/search?q=a+%26+b&source=video')
  controller.abort()
  assert.ok(options.signal.aborted)
  configureProvider({ mode: 'disabled' })
  assert.deepEqual(await catalogSearch(params), [])
  assert.equal(request.mock.callCount(), 1)
  configureProvider()
})

test('search and charts use advertised surfaces and only send the expected fields', async (t) => {
  const calls = provider(t, manifest, [video], { items: [video] }, [])
  const search = new URLSearchParams(params)
  search.set('token', 'secret')
  assert.deepEqual(await catalogSearch(search), [{ ...video, catalogSource: 'video' }])
  configureProvider({ ...remote })
  assert.deepEqual(await catalogSearch(new URLSearchParams({ q: 'artist' })), [video])
  await catalogSearch(new URLSearchParams({ q: '__pjevo_global_top__' }))
  assert.deepEqual(calls, [
    origin + '/v1/manifest',
    origin + '/v1/search?q=a+%26+b&surface=video',
    origin + '/v1/search?q=artist&surface=music',
    origin + '/v1/charts?surface=music',
  ])
})

test('browser-only resolve requires a manifest domain and uses the returned surface', async (t) => {
  const calls = provider(t, manifest, { ...video, surface: 'video' }, [video, video])
  const resolve = (q) => catalogSearch(new URLSearchParams({ q }))
  const link = 'https://tunes.example/a?piece=favorite'
  await assert.rejects(resolve('https://other.example/song'), /HTTPS link/)
  assert.deepEqual(await resolve(link), [
    { ...video, catalogSource: 'video' },
  ])
  await assert.rejects(resolve(link), /single recording/)
  assert.deepEqual(calls, [
    origin + '/v1/manifest',
    origin + '/v1/resolve?url=' + encodeURIComponent(link),
    origin + '/v1/resolve?url=' + encodeURIComponent(link),
  ])
})

test('browser catalog retains ordered artist and album hints without requiring them', async (t) => {
  provider(t, manifest, [
    { ...video, artists: [' Group, Inc. ', { name: 'Other' }, '', 'Guest'], album: ' Studio ' },
    { ...video, externalId: 'legacy', artists: {}, album: false },
    { ...video, externalId: 'large', artists: Array(20).fill('Group'), album: 'a'.repeat(251) },
  ])
  const [collaboration, legacy, large] = await catalogSearch(new URLSearchParams({ q: 'sample' }))
  assert.deepEqual(collaboration, { ...video, artists: ['Group, Inc.', 'Guest'], album: 'Studio' })
  assert.deepEqual(legacy, { ...video, externalId: 'legacy' })
  assert.equal(large.artists.length, 16)
  assert.equal(large.album.length, 250)
})

test('a browser catalog without domains cannot receive a pasted URL', async (t) => {
  const calls = provider(t, { ...manifest, domains: undefined })
  await assert.rejects(catalogSearch(new URLSearchParams({ q: 'https://tunes.example/a' })), /HTTPS/)
  assert.deepEqual(calls, [origin + '/v1/manifest'])
})

test('normalizes DTOs, discards untrusted URLs and rejects malformed or duplicate recordings', async (t) => {
  const cover = origin + '/artwork/abc.jpg'
  const external = { externalId: 'abc-3', title: 'Song', artist: 'Artist', surface: 'video' }
  const unsafe = [
    'https://other.example/art',
    'http://catalog.example/art',
    'https://user:pass@catalog.example/art',
    'data:image/svg+xml,test',
  ]
  provider(t, manifest, [
    null,
    {},
    { ...video, title: ' ' },
    { ...video, artist: {} },
    { ...video, externalId: '../test' },
    { ...video, catalogSource: 'wrong' },
    { ...video, surface: 'music' },
    { ...external, cover, viewCount: 123, countKind: 'views', audio: origin + '/untrusted' },
    { ...video, catalogSource: 'video' },
    { ...video, title: 'Duplicate' },
    ...unsafe.map((cover, i) => ({ ...video, externalId: 'abc_' + i, cover, viewCount: -1 })),
  ])
  const rows = await catalogSearch(params)
  assert.deepEqual(rows[0], {
    ...video,
    externalId: external.externalId,
    duration: null,
    catalogSource: 'video',
    cover,
    viewCount: 123,
    countKind: 'views',
  })
  assert.deepEqual(rows[1], { ...video, catalogSource: 'video' })
  assert.equal(rows.length, 2 + unsafe.length)
  assert.ok(rows.slice(2).every((item) => item.cover === null && item.viewCount === undefined))
})

test('invalid provider URLs and malformed or incompatible manifests fail closed', async (t) => {
  const calls = provider(
    t,
    { ...manifest, protocolVersion: 2 },
    { ...manifest, capabilities: ['search'], surfaces: ['music'] },
  )
  for (const origin of [
    undefined,
    'http://catalog.example',
    'https://user:pass@catalog.example',
    'https://catalog.example/path',
    'https://catalog.example?token=private',
  ]) {
    configureProvider({ mode: 'remote', origin })
    await assert.rejects(catalogSearch(params), /origin/)
  }
  configureProvider(remote)
  await assert.rejects(catalogSearch(params), /manifest/)
  await assert.rejects(catalogSearch(params), /unavailable/)
  await assert.rejects(catalogSearch(new URLSearchParams({ q: '__pjevo_global_top__' })), /unavailable/)
  assert.deepEqual(calls, [origin + '/v1/manifest', origin + '/v1/manifest'])
})

test('malformed and oversized responses fail before exposing any provider data', async (t) => {
  const calls = provider(t, manifest, new Response('private error'), [{ ...video, extra: 'x'.repeat(524288) }])
  for (let i = 0; i < 2; i++)
    await assert.rejects(catalogSearch(params), { message: 'Unexpected catalog response' })
  assert.equal(calls.length, 3)
})

test('errors and cancellations never fall back to same-origin search', async (t) => {
  const calls = provider(t, manifest, new Response('private error', { status: 503 }), [])
  await assert.rejects(catalogSearch(params), /unavailable/)
  const controller = new AbortController()
  const request = catalogSearch(params, controller.signal)
  controller.abort()
  await assert.rejects(request, { name: 'AbortError' })
  await assert.rejects(catalogSearch(params, controller.signal), { name: 'AbortError' })
  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(new DOMException('', 'TimeoutError')))
  await assert.rejects(catalogSearch(params), { name: 'TimeoutError' })
  assert.equal(calls.length, 3)
  assert.ok(calls.every((url) => new URL(url).origin === origin))
})

test('changing providers cancels stale lookups and resets the manifest', async (t) => {
  const calls = provider(t, manifest, manifest, [video])
  const stale = catalogSearch(params)
  configureProvider({ mode: 'remote', origin: 'https://new.example' })
  await assert.rejects(stale, { name: 'AbortError' })
  assert.deepEqual(await catalogSearch(params), [{ ...video, catalogSource: 'video' }])
  assert.equal(calls[1], 'https://new.example/v1/manifest')
})
