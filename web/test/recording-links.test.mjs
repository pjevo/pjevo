import assert from 'node:assert/strict'
import { test } from 'node:test'
import { asSong, linkId, matchesVideo, catalogSource } from '../src/api.ts'
import { readRoute, urlFor } from '../src/navigation.ts'
import { configureProvider, providerFromHealth } from '../src/provider.ts'

test('the requested link and replacement both identify one song', () => {
  const song = { externalId: 'example0002', requestedExternalId: 'example0003' }
  assert.ok(matchesVideo(song, song.externalId))
  assert.ok(matchesVideo(song, song.requestedExternalId))
  assert.equal(matchesVideo(song, 'unrelated00'), false)
  assert.equal(matchesVideo({ externalId: null }, ''), false)
})

test('regular links keep their source and only request one video', () => {
  const id = 'example0001'
  for (const raw of [
    'https://www.catalog.example/watch?v=example0001&list=RDexample0001&start_radio=1',
    'https://m.catalog.example/watch/?v=' + id,
    'https://catalog.example/embed/' + id,
    'https://www.catalog.example/shorts/' + id + '?si=test',
    'https://www.catalog.example/live/' + id,
    'https://short.example/' + id + '?t=10',
  ]) {
    assert.equal(linkId(raw), id)
    assert.equal(catalogSource(raw), 'video')
    assert.equal(
      asSong({ externalId: id, catalogSource: catalogSource(raw) }).url,
      'https://www.catalog.example/watch?v=' + id,
    )
  }
  const music = 'https://music.catalog.example/watch?v=' + id
  assert.equal(linkId(music), id)
  assert.equal(catalogSource(music), undefined)
  assert.equal(asSong({ externalId: id }).url, music)
})

test('links must refer to one unambiguous HTTPS video', () => {
  for (const raw of [
    'https://catalog.example/watch?v=example0001&v=aaaaaaaaaaa',
    'https://short.example/example0001?v=aaaaaaaaaaa',
    'https://catalog.example/playlist?list=example0001',
    'https://www.catalog.example/embed/videoseries?list=aaaaaaaaaaa',
    'https://music.catalog.example/shorts/example0001',
    'https://catalog.example:8080/watch?v=example0001',
    'https://catalog.example.attacker.test/watch?v=example0001',
    'http://www.catalog.example/watch?v=example0001',
  ]) assert.equal(linkId(raw), '', raw)
})

test('music and video search filters round trip separately', () => {
  for (const [slug, label] of [['music', 'Music catalog'], ['videos', 'Videos']]) {
    const path = '/search?q=hero&scope=' + slug
    const route = readRoute(new URL(path, 'http://localhost:4787'))
    assert.equal(route.scope, label)
    assert.equal(urlFor(route), path)
  }
})

test('only configured catalog hosts can identify recordings and generate links', (t) => {
  t.after(() => configureProvider())
  const links = { domain: 'media.example', shortDomain: 'go.example' }
  const id = 'example0001'
  const service = providerFromHealth({ provider: { mode: 'service', links } })
  configureProvider(service)
  assert.equal(linkId('https://go.example/' + id), id)
  assert.equal(linkId('https://short.example/' + id), '')
  assert.equal(linkId('https://music.media.example/watch?v=' + id), id)
  assert.equal(linkId('https://music.media.example.other.test/watch?v=' + id), '')
  assert.equal(asSong({ externalId: id }).url, 'https://music.media.example/watch?v=' + id)
  assert.equal(
    asSong({ externalId: id, catalogSource: 'video' }).url,
    'https://www.media.example/watch?v=' + id,
  )
  configureProvider({ mode: 'service', links: { domain: 'second.example' } })
  assert.equal(linkId('https://go.example/' + id), '')
  assert.equal(linkId('https://second.example/watch?v=' + id), id)
})

test('rejects credentials, ports and paths in catalog link domains', (t) => {
  t.after(() => configureProvider())
  for (const host of ['a.b@site.example', 'site.example:123', 'host.example/', 'https://site.test',
    'site.example?', 'site.example#other', 'site..example', '127.0.0.1', 'localhost', '']) {
    for (const links of [{ domain: host }, { domain: 'site.example', shortDomain: host }])
      assert.throws(() => configureProvider({ mode: 'service', links }), /Invalid catalog link domain/)
  }
})
