import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Stem, openTrack, readBlock } from '../src/audioStream.ts'

const path = '/media/song/lead.wav'
function fixture(t, request) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'location')
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: new URL('https://pjevo.test/'),
  })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'location', descriptor)
    else delete globalThis.location
  })
  t.mock.method(globalThis, 'fetch', request)
  return new AbortController()
}

test('authorized PCM requests reuse the prefix, seek directly and stop at EOF', async (t) => {
  const wav = Buffer.alloc(44 + 8000 * 120)
  wav.write('RIFF', 0)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt32LE(8000, 24)
  wav.writeUInt16LE(1, 32)
  wav.write('data', 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  const requests = []
  const { signal } = fixture(t, async (url, opts) => {
    assert.equal(url.pathname, path)
    assert.equal(opts.headers.get('X-Pjevo-Play'), 'grant')
    assert.equal(opts.signal, signal)
    assert.equal(opts.redirect, 'error')
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(opts.headers.get('Range'))
    const end = Math.min(+b, wav.length - 1)
    requests.push([+a, end])
    return new Response(wav.subarray(+a, end + 1), {
      status: 206,
      headers: { 'Content-Range': `bytes ${a}-${end}/${wav.length}` },
    })
  })
  const ctx = {
    async decodeAudioData(bytes) {
      const n = new DataView(bytes).getUint32(40, true)
      assert.equal(n + 44, bytes.byteLength)
      return { duration: n / 8000 }
    },
  }
  const track = await openTrack(path, 'grant', ctx, 0, signal)
  assert.equal(track.duration, 120)
  for (const [start, end] of [
    [0, 1.5],
    [1.5, 5.5],
    [5.5, 9.5],
    [119, 120],
  ]) {
    const { channels } = await readBlock([track], start, end, signal)
    assert.equal(channels[0][0].start, start)
    assert.equal(channels[0][0].buffer.duration, end - start)
  }
  assert.equal(requests[0][0], 0)
  for (let i = 1; i < requests.length - 1; i++)
    assert.equal(requests[i][0], requests[i - 1][1] + 1)
  assert.equal(requests.at(-2)[1], 44 + 9.5 * 8000 - 1)
  assert.deepEqual(requests.at(-1), [44 + 119 * 8000, wav.length - 1])
})

test('never send a play grant off origin or consume a full song when Range is ignored', async (t) => {
  let cancelled = 0
  let calls = 0
  const responses = [
    { status: 200 },
    { status: 206, headers: { 'Content-Range': 'bytes 1-8192/120000' } },
    { status: 403 },
  ]
  const { signal } = fixture(t, async () => {
    calls++
    return new Response(
      new ReadableStream({
        cancel() {
          cancelled++
        },
      }),
      responses.shift(),
    )
  })
  const open = (url) => openTrack(url, 'grant', {}, 0, signal)
  await assert.rejects(open('https://other.invalid/file.flac'), /No local audio/)
  assert.equal(calls, 0)
  for (const url of ['/media/song/lead.flac', path, path])
    await assert.rejects(open(url), /Audio unavailable/)
  assert.equal(cancelled, 3)
})

test('reject a truncated range and suppress late decode completions after skip', async (t) => {
  const controller = fixture(
    t,
    async () =>
      new Response(new Uint8Array(4), {
        status: 206,
        headers: { 'Content-Range': 'bytes 0-8191/120000' },
      }),
  )
  await assert.rejects(openTrack(path, 'grant', {}, 0, controller.signal), /Audio unavailable/)
  const track = {
    clip: async () => {
      controller.abort()
      return {}
    },
  }
  await assert.rejects(readBlock([track], 0, 4, controller.signal), { name: 'AbortError' })
})

test('late stems keep their grant, remain in their slot and can be cancelled separately', async (t) => {
  const calls = []
  const { signal } = fixture(t, async (url, opts) => {
    calls.push(url.pathname)
    assert.equal(opts.headers.get('X-Pjevo-Play'), 'grant')
    return new Promise((_, reject) => {
      opts.signal.addEventListener('abort', () => reject(opts.signal.reason))
    })
  })
  const muted = new Stem('/media/song/muted.flac', 'grant', {})
  const audible = { clip: async () => ({ start: 20, buffer: {} }) }
  assert.deepEqual(calls, [])
  const loading = readBlock([muted, undefined, audible], 20, 24, signal)
  muted.cancelUnless(() => false)
  const block = await loading
  assert.deepEqual(calls, ['/media/song/muted.flac'])
  assert.deepEqual(
    block.channels.map((channel) => channel.length),
    [0, 0, 1],
  )
  assert.equal(signal.aborted, false)
})

test('a late stem with a different duration cannot join the mix', async (t) => {
  const { signal } = fixture(t, async () => new Response(new Uint8Array([0, 1])))
  const stem = new Stem('/clip.wav', undefined, {
    decodeAudioData: async () => ({ duration: 41 }),
  })
  stem.expectedDuration = 45
  await assert.rejects(stem.clip(10, 11, signal), /Stems out of sync/)
})
