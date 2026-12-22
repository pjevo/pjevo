import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OpusStream } from '../src/opus.ts'
import { OpusPlayback, layout } from '../src/opusMix.ts'

function buffer(numberOfChannels, length, sampleRate) {
  const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length))
  return { numberOfChannels, length, sampleRate, getChannelData: (i) => channels[i] }
}

function fixture(t, { duration = 21.51, high = 100, low = 60, tracks = ['instrumental', 'lead'] } = {}) {
  globalThis.location = new URL('https://pjevo.test/')
  t.after(() => delete globalThis.location)
  const count = 1 + Math.max(0, Math.ceil((duration - 1.5) / 4))
  const pack = (size) =>
    Object.fromEntries(
      tracks.map((slot, i) => [
        slot,
        { offset: size * count * i, sizes: Array(count).fill(size) },
      ]),
    )
  const manifest = {
    v: 1,
    frames: Math.round(duration * 48000),
    low: pack(low),
    high: pack(high),
    urls: { low: '/media/low', high: '/media/high' },
  }
  const ctx = {
    sampleRate: 48000,
    createBuffer: buffer,
    async decodeAudioData(bytes) {
      const i = new Uint8Array(bytes)[0]
      const start = i ? 72000 + 192000 * (i - 1) : 0
      const end = Math.min(manifest.frames, 72000 + 192000 * i + 960)
      const before = i ? 3840 : 0
      const audio = buffer(2, end - start + before, 48000)
      // Distinct levels expose incorrect trims and crossfade weights.
      audio.getChannelData(0).fill(i + 1, before)
      audio.getChannelData(1).fill(-i - 1, before)
      return audio
    },
  }
  const calls = []
  const controller = new AbortController()
  let now = 0
  const network = { delay: 0 }
  t.mock.method(performance, 'now', () => now)
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(opts.headers.get('X-Pjevo-Play'), 'grant')
    assert.equal(opts.mode, 'same-origin')
    assert.equal(opts.redirect, 'error')
    opts.signal.throwIfAborted()
    const tier = url.pathname.split('/').pop()
    const size = tier === 'high' ? high : low
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(opts.headers.get('Range'))
    assert.equal(+a % size, 0)
    assert.equal(+b - a + 1, size)
    const index = +a / size
    const i = index % count
    calls.push([tier, tracks[Math.floor(index / count)], i])
    const body = new Uint8Array(size).fill(i)
    now += network.delay
    return new Response(body, {
      status: 206,
      headers: { 'Content-Range': `bytes ${a}-${b}/${tracks.length * count * size}` },
    })
  })
  const stream = new OpusStream(manifest, 'grant', ctx)
  const read = (a, b, slots = ['instrumental'], ahead = 0) =>
    stream.read(slots, a, b, controller.signal, ahead)
  return { stream, manifest, controller, calls, ctx, read, network }
}

test('loads only audible sections, blends across reads and reuses the overlap on seek', async (t) => {
  const { stream, read, calls } = fixture(t)
  assert.equal(stream.duration, 21.51)
  assert.deepEqual(await read(0, 1.5, []), {})
  const first = await read(0, 1.5)
  assert.equal(first.instrumental.buffer.length, 72000)
  assert.deepEqual(calls, [['high', 'instrumental', 0]])
  const { instrumental, lead } = await read(1.5, 5.5, ['instrumental', 'lead'])
  assert.deepEqual(calls.slice(1), [
    ['high', 'instrumental', 1],
    ['high', 'lead', 1],
  ])
  assert.equal(instrumental.start, 1.5)
  assert.equal(instrumental.buffer.length, 192000)
  const left = instrumental.buffer.getChannelData(0)
  assert.equal(left[0], 1)
  assert.equal(left[480], 1.5)
  assert.equal(left[960], 2)
  assert.equal(lead.buffer.getChannelData(0)[0], 2)
  const seek = await read(1.51, 5.52)
  assert.equal(seek.instrumental.start, 1.51)
  const right = seek.instrumental.buffer.getChannelData(1)
  assert.equal(right[0], -1.5)
  assert.equal(right.at(-480), -2.5)
  assert.deepEqual(calls.slice(3), [['high', 'instrumental', 2]])
})

test('a concurrent mix switch blends adjacent sections even if they arrive in reverse order', async (t) => {
  const { ctx, calls, read } = fixture(t)
  const decode = ctx.decodeAudioData
  const opening = Promise.withResolvers()
  const second = Promise.withResolvers()
  ctx.decodeAudioData = async (bytes) => {
    if (new Uint8Array(bytes)[0] === 0) await opening.promise
    else second.resolve()
    return decode(bytes)
  }
  const first = read(0, 1.5)
  const next = read(1.5, 5.5)
  await second.promise
  assert.equal(calls.length, 2)
  opening.resolve()
  const [, { instrumental }] = await Promise.all([first, next])
  assert.equal(instrumental.buffer.getChannelData(0)[480], 1.5)
})

test('direct seek, short final tail and bounded cache eviction', async (t) => {
  const { read, calls } = fixture(t)
  const late = await read(21.49, 22)
  assert.deepEqual(
    calls.map((c) => c[2]),
    [5, 6],
  )
  const samples = late.instrumental.buffer.getChannelData(0)
  assert.equal(samples.length, 960)
  assert.equal(samples[0], 6)
  assert.equal(samples[720], 6.5)
  await read(0, 1.5)
  await read(1.5, 5.5)
  await read(5.5, 9.5)
  await read(21.49, 21.51)
  assert.deepEqual(
    calls.map((c) => c[2]),
    [5, 6, 0, 1, 2, 5],
  )
})

test('uses aggregate throughput, buffered lead and three good refills before upgrading', async (t) => {
  const { read, network, calls } = fixture(t)
  network.delay = 600
  await read(0, 1.5)
  network.delay = 10
  // One high section would fit in 70% of the deadline, two would not.
  await read(1.5, 5.5, ['instrumental', 'lead'], 1.5)
  await read(5.5, 9.5, undefined, 4)
  await read(9.5, 13.5, undefined, 4)
  await read(13.5, 17.5, undefined, 4)
  assert.deepEqual(
    calls.map((c) => c[0]),
    ['high', 'low', 'low', 'low', 'low', 'high'],
  )
})

test('chooses low when it fits the 5 MB target', async (t) => {
  const { calls, read } = fixture(t, { duration: 305, high: 67000, low: 50000 })
  await read(0, 1.5)
  assert.equal(calls[0][0], 'low')
})

const mixTracks = ['instrumental', 'backing', 'lead', 'karaoke', 'guide', 'original']

test('a cold fader change leaves the next section to refill only with enough headroom', async (t) => {
  const { stream, read, network } = fixture(t, { tracks: mixTracks })
  const parts = ['lead', 'backing', 'instrumental', undefined]
  const defer = (remaining) => stream.canDeferSection(parts, 1.5, remaining)
  assert.equal(defer(1), false, 'unknown throughput')
  network.delay = 100
  await read(0, 1.5, ['lead', 'karaoke'])
  assert.equal(defer(1), true)
  assert.equal(defer(0.55), false, 'insufficient time for three uncached parts')
  await read(1.5, 5.5, ['lead', 'karaoke'])
  assert.equal(defer(0.55), true, 'the next Lead section is already decoded')
  assert.equal(defer(0.4), false, 'keep both sections ready near a boundary')
  network.delay = 450
  await read(0, 1.5, ['backing', 'instrumental'])
  assert.equal(defer(1), false, 'the first section revealed a slowdown')
})

test('a saved custom lead starts with two ranges, reuses both and seeks only the requested section', async (t) => {
  const { manifest, ctx, controller, calls } = fixture(t, { tracks: mixTracks })
  const player = new OpusPlayback(manifest, Array(3).fill(undefined), 'grant', ctx, [45, 100, 100], null)
  const read = (start, end, lead) =>
    player.read(start, end, controller.signal, 0, layout(3, [lead, 100, 100], null))
  const block = await player.read(0, 1.5, controller.signal, 0, player.active, () => false)
  assert.equal(block.completeMix, true)
  assert.deepEqual(block.channels.map((parts) => parts.length), [1, 0, 1])
  await read(0, 1.5, 65)
  await read(0, 1.5, 0)
  await read(0, 1.5, 25)
  await read(0, 1.5, 26)
  await read(10, 13.5, 26)
  assert.deepEqual(calls, [
    ['high', 'lead', 0], ['high', 'karaoke', 0], ['high', 'guide', 0],
    ['high', 'lead', 3], ['high', 'karaoke', 3],
  ])
})

test('a stem-only version still serves a custom lead using the independent tracks', async (t) => {
  const { manifest, ctx, controller, calls } = fixture(t, { tracks: mixTracks.slice(0, 3) })
  const player = new OpusPlayback(manifest, Array(3).fill(undefined), 'grant', ctx, [45, 100, 100], null)
  await player.read(0, 1.5, controller.signal, 0)
  assert.deepEqual(calls.map(([, slot]) => slot), ['lead', 'backing', 'instrumental'])
})

test('a stream with only Karaoke and Lead can estimate its own budget', async (t) => {
  const { read, calls } = fixture(t, { tracks: ['lead', 'karaoke'] })
  await read(0, 1.5, ['lead', 'karaoke'])
  assert.deepEqual(calls, [['high', 'lead', 0], ['high', 'karaoke', 0]])
})

test('only a committed fader change may recover from a failed preparation with legacy parts', async (t) => {
  const { manifest, ctx, controller } = fixture(t, { tracks: mixTracks })
  const paths = ['/lead.wav', '/backing.wav', '/band.wav']
  const player = new OpusPlayback(manifest, paths, 'grant', ctx, [45, 100, 100], null)
  const plan = layout(3, [45, 75, 100], null)
  let committed = false
  const legacy = []
  globalThis.fetch.mock.mockImplementation(async (url) => {
    if (!paths.includes(url.pathname)) return new Response(null, { status: 503 })
    legacy.push(url.pathname)
    return new Response(new Uint8Array(8))
  })
  const read = () => player.read(0, 1.5, controller.signal, 0, plan, () => committed)
  await assert.rejects(read(), /Audio unavailable/)
  assert.deepEqual(legacy, [])
  const pending = read()
  committed = true
  await pending
  assert.deepEqual(legacy, paths)
})

for (const [duration, expected] of [[201.5, 'low'], [281.5, 'high']]) {
  test(`custom lead keeps the ${expected} stem tier across the 5 MB boundary`, async (t) => {
    const { read, calls } = fixture(t, { tracks: mixTracks, duration, high: 36000, low: 27000 })
    await read(0, 1.5, ['lead', 'karaoke'])
    assert.deepEqual(calls, [[expected, 'lead', 0], [expected, 'karaoke', 0]])
  })
}

test('raising lead from Karaoke estimates only the missing vocal range', async (t) => {
  const { read, calls, network } = fixture(t, { tracks: mixTracks })
  network.delay = 420
  await read(0, 1.5, ['karaoke'])
  await read(0, 1.5, ['lead', 'karaoke'], 0.8)
  await read(1.5, 5.5, ['lead', 'karaoke'], 0.8)
  assert.deepEqual(calls, [
    ['high', 'karaoke', 0], ['high', 'lead', 0], ['low', 'lead', 1], ['low', 'karaoke', 1],
  ])
})

test('respects Save-Data on the first request', async (t) => {
  const { calls, read } = fixture(t, { tracks: mixTracks })
  Object.defineProperty(navigator, 'connection', {
    configurable: true,
    value: { saveData: true },
  })
  t.after(() => delete navigator.connection)
  await read(0, 1.5)
  assert.equal(calls[0][0], 'low')
  await read(1.5, 5.5, ['lead', 'karaoke'])
  assert.deepEqual(calls.slice(1), [['low', 'lead', 1], ['low', 'karaoke', 1]])
})

test('a transient pack outage retries once at the other quality', async (t) => {
  const { calls, read } = fixture(t)
  globalThis.fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 503 }))
  const { instrumental } = await read(0, 1.5)
  assert.equal(instrumental.buffer.length, 72000)
  assert.deepEqual(calls, [['low', 'instrumental', 0]])
  assert.equal(globalThis.fetch.mock.callCount(), 2)
})

test('a malformed section retries only the requested samples in the other pack', async (t) => {
  const { ctx, calls, read } = fixture(t)
  const decode = ctx.decodeAudioData
  ctx.decodeAudioData = (bytes) =>
    bytes.byteLength === 100 ? buffer(2, 42, 48000) : decode(bytes)
  const { lead } = await read(6, 8, ['lead'])
  assert.equal(lead.buffer.length, 96000)
  assert.deepEqual(calls, [
    ['high', 'lead', 2],
    ['low', 'lead', 2],
  ])
})

test('reports decoding failure after both renditions arrive but neither decodes', async (t) => {
  const { ctx, calls, read } = fixture(t)
  ctx.decodeAudioData = async () => {
    throw new Error('EncodingError')
  }
  await assert.rejects(read(0, 1.5), /couldn’t decode the audio/)
  assert.deepEqual(calls.map(([tier]) => tier), ['high', 'low'])
})

test('authorization and rate-limit failures are final for both packs', async (t) => {
  const { read } = fixture(t)
  for (const status of [401, 403, 429]) {
    globalThis.fetch.mock.mockImplementationOnce(async () => new Response(null, { status }))
    await assert.rejects(read(0, 1.5), /Audio unavailable/)
  }
  assert.equal(globalThis.fetch.mock.callCount(), 3)
})

test('reviewing a source recording uses session credentials without caching or duplicate requests', async (t) => {
  const { manifest, ctx, controller } = fixture(t)
  manifest.urls.low = manifest.urls.high
  manifest.low = manifest.high
  const headers = new Headers({ 'X-Pjevo-Review': 'issue', 'X-Pjevo-Account': 'user' })
  const stream = new OpusStream(manifest, headers, ctx)
  globalThis.fetch.mock.mockImplementation(async (url, opts) => {
    assert.equal(opts.headers.get('X-Pjevo-Review'), 'issue')
    assert.equal(opts.headers.get('X-Pjevo-Account'), 'user')
    assert.equal(opts.headers.has('X-Pjevo-Play'), false)
    assert.equal(opts.headers.get('Range'), 'bytes=0-99')
    assert.equal(opts.mode, 'same-origin')
    assert.equal(opts.cache, 'no-store')
    return new Response(null, { status: 503 })
  })
  await assert.rejects(
    stream.read(['instrumental'], 0, 1.5, controller.signal, 0),
    /Audio unavailable/,
  )
  assert.equal(globalThis.fetch.mock.callCount(), 1)
  assert.equal(headers.has('Range'), false)
})

test('rejects foreign URLs, missing parts, invalid ranges, overlong and truncated bodies', async (t) => {
  const { manifest, ctx, read, calls } = fixture(t)
  manifest.urls.low = 'https://other.invalid/file'
  assert.throws(() => new OpusStream(manifest, 'grant', ctx), /No local audio/)
  await assert.rejects(read(0, 1.5, ['harmony']), /Missing Opus part/)
  assert.equal(calls.length, 0)
  for (const [status, range, size] of [
    [200, 'bytes 0-99/1400', 100],
    [206, 'bytes 1-100/1400', 100],
    [206, 'bytes 0-99/1500', 100],
    [206, 'bytes 0-99/1400', 99],
    [206, 'bytes 0-99/1400', 101],
  ]) {
    globalThis.fetch.mock.mockImplementation(
      async () =>
        new Response(new Uint8Array(size), {
          status,
          headers: { 'Content-Range': range },
        }),
    )
    await assert.rejects(read(0, 1.5), /Audio unavailable/)
  }
})

test('skip during decode discards completed bytes and permits a fresh request', async (t) => {
  const { ctx, read, controller, stream, calls } = fixture(t)
  const decode = ctx.decodeAudioData
  ctx.decodeAudioData = async (bytes) => {
    controller.abort()
    return decode(bytes)
  }
  await assert.rejects(read(0, 1.5), { name: 'AbortError' })
  ctx.decodeAudioData = decode
  await stream.read(['instrumental'], 0, 1.5, new AbortController().signal, 0)
  assert.equal(calls.length, 2)
})
