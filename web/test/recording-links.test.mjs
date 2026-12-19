import assert from 'node:assert/strict'
import { test } from 'node:test'
import { asSong, matchesVideo } from '../src/api.ts'
import { readRoute, urlFor } from '../src/navigation.ts'
import {
  acceptsLink,
  canAcquire,
  catalogSearch,
  configureProvider,
  creditText,
  isAudioRetry,
  looksLikeLink,
  providerFromHealth,
  supportsCatalog,
  validExternalId,
} from '../src/provider.ts'

const records = {
  id: 'index',
  name: 'Records',
  namespace: 'wax',
  legacyIds: false,
  capabilities: ['search', 'resolve'],
  surfaces: ['music', 'video'],
  domains: ['records.example', 'go.example'],
}
const audio = {
  ...records,
  id: 'archive',
  name: 'Archive',
  capabilities: ['audio'],
  surfaces: ['music'],
  domains: [],
}
const other = {
  ...records,
  id: 'discs',
  name: 'Discs',
  namespace: 'disc-2',
  domains: ['discs.example'],
}
const legacy = {
  ...records,
  id: 'tapes',
  name: 'Tapes',
  namespace: 'tape',
  legacyIds: true,
  capabilities: ['search', 'audio'],
  domains: ['tapes.example'],
}

function service(t, ...plugins) {
  t.after(() => configureProvider())
  return configureProvider(providerFromHealth({ provider: { mode: 'service', plugins } }))
}

test('the requested recording and its replacement match without namespace collisions', () => {
  const song = { externalId: 'wax~short', requestedExternalId: 'wax~longer-alias' }
  assert.ok(matchesVideo(song, song.externalId))
  assert.ok(matchesVideo(song, song.requestedExternalId))
  assert.equal(matchesVideo(song, 'disc-2~short'), false)
  assert.equal(matchesVideo({ externalId: null }, ''), false)
})

test('recording requests contain only the opaque identity and display metadata', () => {
  const item = {
    externalId: 'wax~1', catalogSource: 'video', title: 'Title', artist: 'Artist', duration: 123,
  }
  assert.deepEqual(asSong({ ...item, url: 'https://other.example/', cover: '/cover' }), item)
  for (const id of ['A', 'n~x', 'abc-2~a_B-7', 'x'.repeat(48) + '~' + 'y'.repeat(96)])
    assert.ok(validExternalId(id), id)
  for (const id of [null, 5, '', 'a~', '~x', 'b~p~a', 'Ab~1', '123~1', 'a~../x',
    'x'.repeat(49) + '~1', 'y'.repeat(97), 'a~%2f', 'a~1\n'])
    assert.equal(validExternalId(id), false, id)
})

test('available audio is scoped by namespace and surface, even with separate plugins', (t) => {
  const config = service(t, audio, records, other, legacy)
  assert.ok(supportsCatalog('search', 'video'))
  assert.ok(!supportsCatalog('charts'))
  assert.ok(isAudioRetry('plugin:archive:audio'))
  assert.ok(isAudioRetry('plugin:archive:limit:audio'))
  assert.ok(!isAudioRetry('plugin:index:limit:music'))
  assert.ok(canAcquire('wax~1234'))
  assert.ok(!canAcquire('wax~1234', 'video'))
  assert.ok(!canAcquire('disc-2~1234'))
  assert.ok(!canAcquire('missing~1234'))
  assert.ok(canAcquire('1234'))
  assert.ok(!canAcquire('tape~1234'))
  assert.equal(configureProvider(structuredClone(config)), config)
  service(t, other, records)
  assert.ok(!canAcquire('wax~1234'))
  assert.ok(!canAcquire('1234'))
})

test('empty surfaces allow both recording types for a namespace', (t) => {
  service(t, { ...audio, surfaces: [] })
  assert.ok(canAcquire('wax~short'))
  assert.ok(canAcquire('wax~short', 'video'))
  assert.ok(!canAcquire('other~short'))
  assert.ok(!supportsCatalog('search'))
})

test('a service without a registry accepts legacy IDs but never forwards pasted links', async (t) => {
  t.after(() => configureProvider())
  configureProvider(providerFromHealth({ hosted: true, provider: { mode: 'service' } }))
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json([]))
  assert.ok(canAcquire('4'))
  assert.ok(!canAcquire('other~4'))
  assert.ok(!supportsCatalog('resolve'))
  await assert.rejects(catalogSearch(new URLSearchParams({ q: 'https://records.example/a' })), /HTTPS/)
  assert.equal(request.mock.callCount(), 0)
})

test('empty, offline and malformed plugin registries never enable service fallback', (t) => {
  for (const plugins of [[], null, 'invalid', [null], [{ ...records, namespace: '1' }]]) {
    const config = providerFromHealth({ hosted: true, provider: { mode: 'service', plugins } })
    assert.deepEqual(config, { mode: 'disabled' })
  }
  service(t, legacy)
  configureProvider(providerFromHealth({ offline: true, provider: { mode: 'service', plugins: [legacy] } }))
  assert.ok(!canAcquire('abc'))
})

test('registry changes invalidate pending searches and preserve same-ID tracks in different namespaces', async (t) => {
  service(t, records, other)
  const params = new URLSearchParams({ q: 'a song' })
  const tracks = ['wax~7', 'disc-2~7', 'missing~7', '7'].map((externalId) =>
    ({ externalId, title: 'Track', artist: 'Artist' }),
  )
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json(tracks))
  assert.deepEqual(await catalogSearch(params), tracks.slice(0, 2))
  const stale = catalogSearch(params)
  service(t, other)
  await assert.rejects(stale, { name: 'AbortError' })
  assert.deepEqual(await catalogSearch(params), [tracks[1]])
  service(t, audio)
  assert.deepEqual(await catalogSearch(params), [])
  assert.equal(request.mock.callCount(), 3)
})

test('recording credits omit plugin fields and keep independent attribution', (t) => {
  service(t, records, audio)
  assert.equal(creditText('Records Music · LyricFind · https://records.example/5'), 'LyricFind')
  assert.equal(creditText('Lyrics repair · index · Archive · Whisper'), 'Lyrics repair · Whisper')
  assert.equal(creditText('plugin:missing:audio'), '')
  const credit = 'JamendoLyrics · Example Records · https://creativecommons.org/licenses/by/4.0/'
  assert.equal(creditText(credit), credit)
})

test('only configured HTTPS domains reach the service resolver and only the resolver knows the ID', async (t) => {
  service(t, records, other, legacy)
  const result = { externalId: 'wax~a', title: 'Track', artist: 'Artist', catalogSource: 'video' }
  const submit = (q) => catalogSearch(new URLSearchParams({ q, source: 'video' }))
  let rows = [result]
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json(rows))
  for (const raw of [
    'https://records.example:123/r', 'https://records.example.other.test/r',
    'https://sub.records.example/r', 'https://user:pass@records.example/r',
    'https://@records.example/r', 'http://records.example/r', 'ftp://records.example/r',
    'https://records.example\\@other.example/r', 'https://records.example/\ta',
    'https://tapes.example/r', 'https://127.0.0.1/r', 'https://records.example./r',
  ]) {
    assert.ok(looksLikeLink(raw), raw)
    assert.ok(!acceptsLink(raw), raw)
    await assert.rejects(submit(raw), /HTTPS link/)
  }
  assert.equal(request.mock.callCount(), 0)
  const q = 'https://go.example/x?p=a%20b&record=remote'
  assert.deepEqual(await submit(q), [result])
  assert.equal(request.mock.calls[0].arguments[0], '/api/search?' + new URLSearchParams({ q }))
  rows = [{ ...result, externalId: 'disc-2~a' }]
  assert.deepEqual(await submit(q), [])
  rows = [result, { ...result, externalId: 'wax~b' }]
  await assert.rejects(submit(q), /single recording/)
})

test('music and video search filters round trip separately', () => {
  for (const [slug, label] of [['music', 'Music catalog'], ['videos', 'Videos']]) {
    const path = '/search?q=hero&scope=' + slug
    const route = readRoute(new URL(path, 'http://localhost:4787'))
    assert.equal(route.scope, label)
    assert.equal(urlFor(route), path)
  }
})
