import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { framePitches } from '../src/vocalPitch.ts'

// Resolve the hook's extensionless Vite import when running directly in Node.
const hooks = registerHooks({
  resolve(name, context, next) {
    return next(name === './vocalPitch' ? './vocalPitch.ts' : name, context)
  },
})
const { previewPitches, readPitches } = await import('../src/useVocalPitches.ts')
hooks.deregister()

function fixture(t) {
  function provide(name, value) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { value, configurable: true })
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original)
      else delete globalThis[name]
    })
  }
  const store = new Map()
  provide('localStorage', { getItem: store.get.bind(store), setItem: store.set.bind(store) })
  provide('location', new URL('http://localhost/'))
  provide(
    'Worker',
    class {
      postMessage({ samples, rate, offsets }) {
        this.onmessage({ data: framePitches(samples, rate, offsets) })
      }
      terminate() {}
    },
  )
  provide(
    'OfflineAudioContext',
    class {
      async decodeAudioData(bytes) {
        const rate = 16000
        const hz = new Uint16Array(bytes)[0]
        return {
          length: 4 * rate,
          sampleRate: rate,
          copyFromChannel(frame, channel, start) {
            for (let i = 0; i < frame.length; i++)
              frame[i] = Math.sin((2 * Math.PI * hz * (start + i)) / rate)
          },
        }
      }
    },
  )
  const paths = []
  t.mock.method(globalThis, 'fetch', async ({ pathname }) => {
    paths.push(pathname)
    return new Response(new Uint16Array([pathname === '/lead' ? 120 : 280]))
  })
  const details = {
    id: 'song',
    audio: { lead: '/lead', backing: '/backing' },
    vocalSplit: { backing: '/split', doubles: '/doubles' },
    singers: {
      count: 2,
      segments: [
        { singer: 1, start: 0, end: 2 },
        { singer: 2, start: 2, end: 4 },
      ],
    },
  }
  return {
    details,
    paths,
    preview: () => previewPitches(details, new AbortController().signal),
  }
}

test('ensemble queue previews use the combined backing only for those turns', async (t) => {
  const { details, paths, preview } = fixture(t)
  assert.deepEqual((await preview()).map(Math.round), [120, 120])
  assert.deepEqual(paths, ['/lead'])
  details.singers.segments[1].ensemble = true
  assert.deepEqual((await preview()).map(Math.round), [120, 280])
  assert.deepEqual((await preview()).map(Math.round), [120, 280])
  assert.deepEqual(paths, ['/lead', '/lead', '/backing'])
})

test('an unavailable backing leaves ensemble pitch unknown and uncached', async (t) => {
  const { details, paths, preview } = fixture(t)
  details.singers.segments[1].ensemble = true
  details.audio.backing = 'https://other.invalid/audio'
  const [lead, ensemble] = await preview()
  assert.equal(Math.round(lead), 120)
  assert.equal(ensemble, null)
  assert.equal(readPitches(details), undefined)
  assert.deepEqual(paths, ['/lead'])
})
