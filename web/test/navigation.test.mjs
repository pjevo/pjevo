import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pageRoute, readRoute, resolveModal, urlFor } from '../src/navigation.ts'

const parse = (path) => readRoute(new URL(path, 'http://localhost:4787'))
test('completed requests survive links, search, song details and singing', () => {
  const completed = { ...pageRoute('Requests'), completed: true }
  assert.equal(urlFor(completed), '/requests/completed')
  assert.deepEqual(parse('/requests/completed/'), completed)
  for (const extra of [
    { dialog: { type: 'details', id: 'song-1' } },
    { q: 'sample', scope: 'Library' },
    { sing: 'song-1', panel: 'feedback', queue: { tab: 'up', text: '', local: false } },
  ]) {
    const view = { ...completed, ...extra }
    assert.deepEqual(parse(urlFor(view)), view)
  }
  assert.equal(urlFor({ ...completed, page: 'Songs' }), '/songs')
  assert.equal(urlFor({ ...completed, completed: undefined }), '/requests')
})
test('all sidebar URLs round trip with their actual page names', () => {
  for (const page of [
    'Home',
    'Songs',
    'Requests',
    'Explore',
    'Recently played',
    'Liked songs',
    'Crno-bijeli svijet',
  ]) {
    const route = pageRoute(page)
    assert.deepEqual(parse(urlFor(route)), route)
  }
})
test('singing from the soundtrack keeps a working return path', () => {
  const route = parse('/playlists/crno-bijeli-svijet')
  assert.equal(route.page, 'Crno-bijeli svijet')
  const stage = { ...route, sing: 'song-1', panel: 'mixer' }
  assert.deepEqual(parse(urlFor(stage)), stage)
})
test('shared playlist links survive search, saving a song and the Sing picker', () => {
  const list = { ...pageRoute('Playlist'), playlist: 'id-2' }
  assert.deepEqual(parse('/playlists/id-2'), list)
  for (const extra of [
    { q: 'sample', scope: 'Library' },
    { dialog: { type: 'new-playlist' } },
    { dialog: { type: 'playlists', id: 'song-1' } },
    { sing: 'song-1', panel: 'playlists' },
  ]) {
    const view = { ...list, ...extra }
    assert.deepEqual(parse(urlFor(view)), view)
  }
  assert.equal(parse('/playlists/a%2Fb').page, 'Home')
  assert.equal(resolveModal(parse('/songs?dialog=playlists&song=missing'), []), null)
})
test('deep links keep Unicode, ampersands and hashes in both searches', () => {
  const view = {
    ...pageRoute('Explore'),
    genre: 'Beyoncé',
    scope: 'Library',
    q: 'A & B — CC #4',
    sort: 'Artist',
    sing: 'song-1',
    panel: 'closed',
    queue: { tab: 'search', text: 'Š & Ž + ㊣', local: true },
  }
  assert.deepEqual(parse(urlFor(view)), view)
})
test('main and queue search orders round trip independently, including while singing', () => {
  for (const main of [false, true]) {
    for (const queue of [false, true]) {
      for (const stage of [false, true]) {
        const view = {
          ...pageRoute('Songs'),
          sort: 'Artist',
          q: 'A & B',
          scope: 'Music catalog',
          ...(main && { order: 'Relevance' }),
          ...(stage && { sing: 'song-1', panel: 'mixer' }),
          queue: {
            tab: 'search',
            text: 'Š + Ž',
            local: true,
            ...(queue && { order: 'Relevance' }),
          },
        }
        const url = new URL(urlFor(view), 'http://localhost:4787')
        assert.equal(url.searchParams.get('order'), main ? 'relevance' : null)
        assert.equal(url.searchParams.get('findOrder'), queue ? 'relevance' : null)
        assert.deepEqual(readRoute(url), view)
      }
    }
  }
})
test('popularity is the implicit default and invalid search orders are ignored', () => {
  const url = '/search?q=song&queue=search&find=artist'
  const route = parse(url + '&order=unknown&findOrder=artist')
  assert.equal(route.order, undefined)
  assert.equal(route.queue.order, undefined)
  assert.equal(
    urlFor({ ...route, order: 'Popularity', queue: { ...route.queue, order: 'Popularity' } }),
    url,
  )
  assert.equal(parse('/search?order=relevance').order, undefined)
  assert.equal(parse('/songs?findOrder=relevance').queue, undefined)
})
test('queue search order survives another queue tab without changing the library sort', () => {
  const url = '/songs?sort=title&queue=suggestions&find=band&findOrder=relevance'
  const route = parse(url)
  assert.equal(route.queue.order, 'Relevance')
  assert.equal(route.order, undefined)
  assert.equal(route.sort, 'Title')
  assert.equal(urlFor(route), url)
})
test('malformed targets cannot select arbitrary files or unexpected actions', () => {
  for (const path of [
    '/sing/%2E%2E%2Fetc',
    '/sing/1/2',
    '/?dialog=details&song=%2Ffile',
    '/?dialog=delete&song=s1',
  ]) {
    const route = parse(path)
    assert.equal(route.sing, undefined)
    assert.equal(resolveModal(route, [{ id: 's1' }]), null)
  }
})
test('details and attachment links resolve solely against known songs', () => {
  const song = { id: 's1', title: 'CC #4' }
  for (const type of ['details', 'acquire', 'import']) {
    const route = parse('/requests?dialog=' + type + '&song=s1')
    assert.deepEqual(resolveModal(route, [song]), { type, song })
    assert.equal(resolveModal(route, []), null)
  }
})
