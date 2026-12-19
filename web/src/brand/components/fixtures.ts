import type { Details, Line, SearchResult, Song } from '../../types'
import type { Repair } from '../../Feedback'
import type { Playlist } from '../../usePlaylists'
import soundtrack from '../../playlists/crno-bijeli-svijet.json'
import { duration, sound, soundURL } from './sound'

const tracks = [
  ['one', 'Night in Bloom', 'Mia & Luka', '#302265', '#ee839b'],
  ['two', 'Falling Stars', 'The Echoes', '#12354b', '#f4be56'],
  ['three', 'Open Skies', 'Sora', '#2b1d3d', '#85d2ed'],
  ['four', 'Morning Light', 'Mia', '#ab3441', '#fabe71'],
  ['five', 'On the Way', 'The Echoes', '#303734', '#c6fa70'],
  ['six', 'Half Past Midnight', 'Luka', '#163045', '#d68cee'],
  ['seven', 'Under the Sun', 'Sora', '#1e3341', '#51d3a2'],
  ['eight', 'A Night Like This', 'Luka', '#50242b', '#ff8162'],
  ['nine', 'Blue Hour', 'Mia', '#162c51', '#70badd'],
  ['ten', 'Night Train', 'Sora', '#371e34', '#d96f94'],
  ['eleven', 'Stay a Little', 'Mia & Luka', '#2a1e58', '#f3ab49'],
  ['twelve', 'Another Night', 'The Echoes', '#1e4250', '#68caae'],
]
const lines: Line[] = [
  'See the lights come on',
  'One by one',
  'Sing it back to me',
  'Till the morning comes',
  'Moving to the beat',
  'Feet above the street',
  'All the stars in tune',
  'Just a little longer',
  'Night in bloom',
].map((text, index) => {
  const start = 6 + index * 2
  const words = text.split(' ')
  const step = 1.9 / words.length
  return {
    text,
    start,
    end: start + 1.9,
    words: words.map((text, i) => ({ text, start: start + i * step, end: start + (i + 1) * step })),
  }
})

function song([id, title, artist, base, light]: string[], i: number): Song {
  const art =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160"><defs><linearGradient id="a" x2="0.4" y2="1"><stop stop-color="' +
    base +
    '"/><stop offset="1" stop-color="' +
    light +
    '"/></linearGradient></defs><rect width="160" height="160" fill="url(#a)"/><circle cx="' +
    (55 + ((i * 23) % 55)) +
    '" cy="64" r="37" fill="' +
    light +
    '"/><path d="M0 94Q54 ' +
    (i % 2 ? 135 : 55) +
    ' 106 94T210 94V160H0Z" fill="' +
    base +
    '"/><path d="M0 125Q50 94 100 125T200 125" fill="none" stroke="' +
    light +
    '" stroke-width="2"/></svg>'
  return {
    id,
    title,
    artist,
    album: 'After Dark',
    duration,
    cover: 'data:image/svg+xml,' + encodeURIComponent(art),
    externalId: 'sample' + String(i).padStart(5, '0'),
    liked: i % 3 === 0,
    createdAt: Date.now() - i * 60000,
    playedAt: i % 2 ? null : Date.now() - i * 120000,
    plays: tracks.length - i,
    hasLyrics: true,
    hasStems: true,
    status: 'ready',
    stage: 'Ready',
    error: null,
  }
}

function details(s: Song, key: string, lyrics: Line[]): Details {
  const count = key === 'lyrics/solo' ? 1 : key.endsWith('/four-parts') ? 4 : 2
  return {
    ...s,
    lyrics,
    credit: 'Music catalog',
    lyricsDraft: key === 'credits/draft',
    catalogLyrics: lyrics.map(({ start, end, text }) => ({
      start: start + 0.1,
      end: end + 0.1,
      text,
    })),
    alignmentModel: 'whisper-large-v3-turbo',
    audio: {
      original: soundURL('instrumental'),
      lead: soundURL('lead'),
      instrumental: soundURL('instrumental'),
    },
    vocalSplit: { backing: soundURL('backing'), doubles: soundURL('doubles') },
    singers: {
      count,
      segments: lyrics.map(({ start, end }, i) => ({
        start,
        end,
        singer: 1 + (Math.floor(i / 2) % count),
      })),
    },
  }
}

// The product's normal polling advances these jobs. No work is queued on a server.
function jobs(key: string, library: Song[]) {
  const pending: Song[] = []
  let started = Date.now()
  let repairStart = Date.now()
  const repairs: Repair[] = []
  function report(songId: string, reasons: string[]) {
    repairStart = Date.now()
    const job: Repair = {
      id: 'repair',
      songId,
      createdAt: repairStart,
      status: 'processing',
      stage: 'Checking vocal changes',
      repairStep: 'parts',
      reasons,
      previewAudio: false,
      previewLyrics: false,
      progress: 8,
    }
    repairs.splice(0, repairs.length, job)
    return job
  }
  function enqueue(track: Song) {
    if (!pending.length) started = Date.now()
    Object.assign(track, {
      status: 'processing',
      stage: 'Queued',
      error: null,
      retry: undefined,
      progress: 0,
    })
    pending.push(track)
  }
  if (key === 'progress/processing') {
    library.slice(7, 11).forEach(enqueue)
    started -= 3500
  }
  if (key === 'progress/repairs' || key === 'feedback/reported') report('one', ['wrong_part'])
  if (key === 'progress/failed')
    Object.assign(library[7], {
      status: 'failed',
      error: 'The audio could not be decoded.',
      hasSource: true,
      stage: 'Failed',
    })
  if (key === 'progress/backoff')
    Object.assign(library[7], {
      status: 'processing',
      stage: 'Queued',
      retry: { provider: 'music', retryAt: Date.now() + 60000, attempt: 1 },
    })
  function update() {
    const elapsed = Date.now() - started
    if (pending.length && elapsed >= 18000) {
      Object.assign(pending.shift()!, {
        status: 'ready',
        progress: 100,
        stage: 'Ready',
        completedAt: Date.now(),
        canPrioritize: false,
      })
      started = Date.now()
    }
    pending.forEach((s, i) => {
      const t = i ? 0 : (Date.now() - started) / 1000
      const stage = i
        ? 'Queued'
        : t < 8
          ? 'Separating vocals · ' + Math.floor((t / 8) * 100) + '%'
          : t < 16
            ? 'Isolating harmonies · ' + Math.floor(((t - 8) / 8) * 100) + '%'
            : 'Saving stems'
      Object.assign(s, {
        stage,
        hasSource: true,
        hasDecoded: true,
        processingPosition: i + 1,
        canPrioritize: i > 1,
        progress: Math.floor(7 + t * 5),
        etaSeconds: Math.ceil(18 * (i + 1) - t),
        stageEtaSeconds: Math.ceil(t < 8 ? 8 - t : 18 - t),
      })
    })
    for (const job of repairs) {
      const progress = Math.min(100, 8 + Math.floor((Date.now() - repairStart) / 220))
      Object.assign(job, {
        progress,
        stepProgress: progress,
        stageEtaSeconds: (100 - progress) * 0.22,
      })
      if (progress === 100 && job.status === 'processing')
        Object.assign(job, { status: 'applied', stage: 'Fix applied', completedAt: Date.now() })
    }
  }
  function prioritize(s: Song) {
    const pos = pending.indexOf(s)
    if (pos > 1) pending.splice(1, 0, ...pending.splice(pos, 1))
  }
  return { repairs, report, enqueue, prioritize, update }
}

function profile(key: string) {
  const registered = key !== 'account/guest',
    reviewer = key === 'account/reviewer' || key.startsWith('review/')
  const allowance = registered ? 100 : 5,
    available = key === 'account/no-credits' ? 0 : allowance - 1
  const balance = {
    unlimited: reviewer,
    monthly: available,
    available,
    earned: 0,
    purchased: 0,
    reserved: 0,
    reset: Date.now() + 864000000,
    allowance,
    rewards: 0,
  }
  const preferences: Record<string, string> = {}
  const member = {
    id: 'sample',
    session: 'preview',
    registered,
    reviewer,
    verified: Date.now(),
    name: registered ? 'Mia' : 'Guest',
    avatar: '🎤',
    balance,
    preferences,
    keys: registered ? [{ id: 'sample', created: Date.now() }] : [],
    sessions: [{ id: 'preview', device: 'Preview', expires: Date.now() + 86400000 }],
    reports: [],
    inbox:
      reviewer && key !== 'review/empty'
        ? [
            {
              id: 'first',
              title: 'Night in Bloom',
              reason: 'wrong_part',
              note: 'The second singer starts here.',
              position: 10,
              repair: null,
              status: 'open',
            },
            {
              id: 'second',
              title: 'Falling Stars',
              reason: 'other',
              note: 'The last line is cut short.',
              position: 22,
              repair: null,
              status: 'open',
            },
          ]
        : [],
    ledger: [{ id: 'sample', at: Date.now(), amount: -1, title: 'Night in Bloom', reason: 'play' }],
  }
  return { member, balance, preferences }
}

export function previewFetch(key: string): typeof fetch {
  const all = tracks.map(song)
  const library = all.slice(0, key.startsWith('progress/') && key !== 'progress/empty' ? 11 : 7)
  if (key === 'songs/empty') library.forEach((s) => (s.liked = false))
  if (key === 'lyrics/no-lyrics') library[0].hasLyrics = false
  if (key === 'cover/missing-cover') library[0].cover = null
  if (key === 'soundtrack/mixed')
    soundtrack[0].tracks.slice(0, 3).forEach(({ externalId, title, artist }, i) => {
      Object.assign(library[i + 4], { externalId, title, artist })
    })
  const catalog: SearchResult[] = all
    .slice(6)
    .map((s, i) => ({
      ...s,
      externalId: s.externalId!,
      viewCount: 250000 * (1 + ((i * 3) % 7)),
      countKind: 'plays',
    }))
  const lists: Playlist[] =
    key === 'picker/no-playlists'
      ? []
      : [
          {
            id: 'sample',
            name: 'Friday night',
            revision: 1,
            songIds: key === 'playlists/empty' ? [] : ['one', 'four', 'three'],
          },
          { id: 'encore', name: 'Encore', revision: 1, songIds: ['six', 'two'] },
        ]
  const edits = new Map<string, Line[]>()
  const { member, balance, preferences } = profile(key)
  const { repairs, report, enqueue, prioritize, update } = jobs(key, library)
  const json = (value: unknown) => Response.json(value)
  const blocked = () =>
    Response.json({ error: 'This action is unavailable in the preview.' }, { status: 403 })
  let sequence = 0
  return async (input, init) => {
    init?.signal?.throwIfAborted()
    const url = new URL(input instanceof Request ? input.url : input, document.baseURI)
    if (url.protocol === 'data:') return sound(url.href)
    if (!url.pathname.startsWith('/api/')) return blocked()
    const path = url.pathname.slice(5)
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    const [resource, id, action] = path.split('/')
    update()
    if (path === 'health')
      return json({
        accounts: key.startsWith('account/') || key.startsWith('review/'),
        offline: key === 'discovery/offline',
        playlists: true,
        provider: { mode: 'service' },
        astra: false,
      })
    if (path === 'account/review' && method === 'POST') {
      member.inbox = member.inbox.filter((issue) => issue.id !== body.id)
      return json({})
    }
    if (path === 'account/session' || path === 'account') {
      if (body.name) member.name = body.name
      if (body.avatar) member.avatar = body.avatar
      return json(member)
    }
    if (path === 'account/preferences') {
      if (method === 'GET') return json(preferences)
      Object.assign(preferences, body.values)
      return json({ conflicts: {} })
    }
    if (path === 'account/balance' || path === 'playback') return json(balance)
    if (path === 'songs') return json(library)
    if (path === 'repairs') return json(repairs)
    if (path === 'queue/events') return json({})
    if (path === 'search') {
      const q = (url.searchParams.get('q') ?? '').toLowerCase()
      const matches = catalog.filter(
        (t) => q.startsWith('__') || (t.artist + ' ' + t.title).toLowerCase().includes(q),
      )
      return json(
        url.searchParams.get('source') === 'video'
          ? matches.map((m) => ({ ...m, catalogSource: 'video' }))
          : matches,
      )
    }
    if (path === 'suggestions') {
      const exclude = url.searchParams.get('exclude')?.split(',') ?? []
      const items = catalog
        .filter((t) => !exclude.includes(t.externalId))
        .map((t) => ({ ...t, source: 'catalog' }))
      return json({ items, nextCursor: null })
    }
    if (path === 'requests' || path === 'import') {
      const externalId = body.url ? new URL(body.url).searchParams.get('v') : null
      const sample = all.find((s) => s.externalId === externalId) ?? all[7]
      const created = {
        ...sample,
        id: 'new' + ++sequence,
        externalId,
        createdAt: Date.now(),
        title: body.title || sample.title,
        artist: body.artist || sample.artist,
      }
      library.unshift(created)
      enqueue(created)
      return json(created)
    }
    if (resource === 'playlists') {
      if (!id && method === 'GET') return json(lists)
      if (!id && method === 'POST') {
        const row = { ...body, id: 'list' + ++sequence, revision: 1 }
        lists.unshift(row)
        return json(row)
      }
      const row = lists.find((l) => l.id === id)
      if (!row) return blocked()
      if (method === 'DELETE') lists.splice(lists.indexOf(row), 1)
      if (method === 'PATCH') Object.assign(row, body, { revision: row.revision + 1 })
      return json(row)
    }
    if (resource === 'songs') {
      const s = library.find((s) => s.id === id)
      if (!s) return blocked()
      if (action === 'feedback') {
        if (body.rating === 'bad') report(id, body.reasons)
        const job = repairs.find((r) => r.songId === id)
        return json({
          good: Number(body.rating === 'good'),
          bad: Number(!!job),
          job: job ? { ...job, summary: 'Checking the reported section.' } : null,
        })
      }
      if (action === 'retry') enqueue(s)
      if (action === 'prioritize') prioritize(s)
      if (action === 'played') s.playedAt = Date.now()
      if (action === 'listening') return json({ listenedMs: body.elapsedMs ?? 0 })
      if (method === 'DELETE') library.splice(library.indexOf(s), 1)
      if (method === 'PATCH') {
        if (body.lyrics) {
          edits.set(id, body.lyrics)
          s.hasLyrics = true
        }
        if (body.title) s.title = body.title
        if (body.artist) s.artist = body.artist
        if (typeof body.liked === 'boolean') s.liked = body.liked
      }
      return json(details(s, key, edits.get(id) ?? (s.hasLyrics ? lines : [])))
    }
    return blocked()
  }
}
