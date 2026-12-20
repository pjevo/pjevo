import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openTrack } from '../src/audioStream.ts'
import { compactPath, mp3Size } from '../src/mp3.ts'

const path = '/media/abc/' + 'a'.repeat(32) + '-lead.mp3'
const duration = 12.35
const total = 516 * 384
function fixture(t, response) {
  globalThis.location = new URL('https://pjevo.test/')
  t.after(() => delete globalThis.location)
  t.mock.method(globalThis, 'fetch', response)
  return new AbortController()
}

test('standalone MP3 previews retain their normal complete-file decoder', async (t) => {
  const { signal } = fixture(t, async () => new Response('ID3song', { status: 200 }))
  const decoded = { duration: 1.25 }
  const ctx = {
    async decodeAudioData(bytes) {
      assert.equal(new TextDecoder().decode(bytes), 'ID3song')
      return decoded
    },
  }
  assert.equal(compactPath(path), true)
  assert.equal(compactPath('/media/song/upload.mp3'), false)
  const track = await openTrack('/demo/sample.mp3', undefined, ctx, 0, signal)
  assert.equal((await track.clip(0, 1, signal)).buffer, decoded)
})

function packets(start, end) {
  const body = new Uint8Array(end - start + 1)
  for (let i = 0; i < body.length; i += 384) body.set([0xff, 0xfb, 0x94, 0x44], i)
  return body
}

test('versioned fallback requests only the seek window, preserves review auth and discards tail padding', async (t) => {
  assert.equal(mp3Size(duration), total)
  const calls = []
  const { signal } = fixture(t, async (url, opts) => {
    assert.equal(url.pathname, path)
    assert.equal(opts.headers.get('X-Pjevo-Review'), 'report')
    assert.equal(opts.headers.get('X-Pjevo-Play'), null)
    assert.equal(opts.cache, 'no-store')
    assert.equal(opts.redirect, 'error')
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(opts.headers.get('Range'))
    calls.push([+a, +b])
    return new Response(packets(+a, +b), {
      status: 206,
      headers: { 'Content-Range': `bytes ${a}-${b}/${total}` },
    })
  })
  const ctx = {
    sampleRate: 48000,
    async decodeAudioData(bytes) {
      const length = (bytes.byteLength / 384) * 1152
      const left = new Float32Array(length)
      left[390] = 0.05
      return {
        length,
        sampleRate: 48000,
        numberOfChannels: 2,
        getChannelData: () => left,
        copyFromChannel: (out, c, offset) => {
          out[0] = offset
        },
      }
    },
    createBuffer(channels, length) {
      const left = new Float32Array(length)
      return { length, getChannelData: () => left }
    },
  }
  const track = await openTrack(
    path,
    new Headers({ 'X-Pjevo-Review': 'report' }),
    ctx,
    10,
    signal,
    undefined,
    duration,
  )
  const seek = await track.clip(10, 11.5, signal)
  assert.equal(seek.buffer.length, 72000)
  assert.equal(seek.buffer.getChannelData(0)[0], 2 * 1152 + 576 + 480000 - 415 * 1152)
  const last = await track.clip(11.5, 15, signal)
  assert.equal(last.buffer.length, 40800)
  assert.equal(last.buffer.getChannelData(0)[0], 576 + 552000 - 478 * 1152)
  assert.deepEqual(calls, [
    [415 * 384, 481 * 384 - 1],
    [478 * 384, total - 1],
  ])
})

test('bad range totals, malformed MP3 headers and reservoir dependencies fail before decoding', async (t) => {
  const { signal } = fixture(t, async () => {})
  const track = await openTrack(
    path,
    'grant',
    { sampleRate: 48000 },
    0,
    signal,
    undefined,
    duration,
  )
  for (const [size, bad] of [
    [total + 1, -1],
    [total, 0],
    [total, 384 + 2],
    [total, 384 + 4],
    [total, 384 + 5],
  ]) {
    globalThis.fetch.mock.mockImplementation(async (url, opts) => {
      assert.equal(opts.headers.get('X-Pjevo-Play'), 'grant')
      const body = packets(0, 64 * 384 - 1)
      if (bad >= 0) body[bad] ^= 0x80
      return new Response(body, {
        status: 206,
        headers: { 'Content-Range': `bytes 0-${body.length - 1}/${size}` },
      })
    })
    await assert.rejects(track.clip(0, 1.5, signal), /Audio unavailable|Invalid MP3 frame/)
  }
})
