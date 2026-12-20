// A 20 ms stereo 48 kHz silent Ogg Opus file. Probe the actual Web Audio
// decoder: media-element format support alone doesn't guarantee gapless PCM.
const probe =
  'T2dnUwACAAAAAAAAAABQYteKAAAAAMT+NSsBE09wdXNIZWFkAQI4AYC7AAAAAABPZ2dTAAAAAAAAAAAAAFBi14oBAAAAmZeleAE/T3B1c1RhZ3MNAAAATGF2ZjU4Ljc2LjEwMAEAAAAeAAAAZW5jb2Rlcj1MYXZjNTguMTM0LjEwMCBsaWJvcHVzT2dnUwAE+AQAAAAAAABQYteKAgAAAJ1S6TICAwP8//78//4='
let native: boolean | undefined
let worker: Worker | undefined
let queue = Promise.resolve()

function supported(buffer: AudioBuffer, frames: number) {
  return (
    buffer.length === frames && buffer.sampleRate === 48000 && buffer.numberOfChannels === 2
  )
}

// An in-flight decode is short and cannot be interrupted. Skip queued work
// on navigation and check the signal again before publishing any samples.
function software(bytes: ArrayBuffer, signal?: AbortSignal) {
  const decode = queue.then(() => {
    signal?.throwIfAborted()
    const active = (worker ??= new Worker(new URL('./opusWorker.ts', import.meta.url), {
      type: 'module',
    }))
    return new Promise<Float32Array[]>((resolve, reject) => {
      const fail = () => {
        clearTimeout(timer)
        active.onmessage = active.onerror = active.onmessageerror = null
        active.terminate()
        worker = undefined
        reject(new Error('Opus decoder unavailable'))
      }
      const timer = setTimeout(fail, 8000)
      active.onerror = active.onmessageerror = fail
      active.onmessage = ({ data }) => {
        clearTimeout(timer)
        active.onmessage = active.onerror = active.onmessageerror = null
        if (!data) reject(new Error('Invalid Opus audio'))
        else resolve(data)
      }
      try {
        active.postMessage(bytes, [bytes])
      } catch {
        fail()
      }
    })
  })
  queue = decode.then(
    () => {},
    () => {},
  )
  return decode
}

export async function prepareOpus() {
  if (typeof OfflineAudioContext === 'undefined' || typeof Worker === 'undefined') return
  const bytes = () => Uint8Array.from(atob(probe), (c) => c.charCodeAt(0)).buffer
  try {
    const ctx = new OfflineAudioContext(2, 1, 48000)
    const valid = supported(await ctx.decodeAudioData(bytes()), 960)
    native ??= valid
  } catch {
    native ??= false
  }
  if (!native) await software(bytes()).catch(() => {})
}

export async function decodeOpus(
  ctx: BaseAudioContext,
  bytes: ArrayBuffer,
  frames: number,
  signal: AbortSignal,
) {
  if (native !== false) {
    // decodeAudioData detaches its argument even on rejection. Retain the
    // small compressed section so a failed decode never needs another fetch.
    const canRetry = typeof Worker !== 'undefined'
    try {
      const decoded = await ctx.decodeAudioData(canRetry ? bytes.slice(0) : bytes)
      if (!supported(decoded, frames)) throw new Error('Invalid Opus audio')
      return decoded
    } catch (error) {
      signal.throwIfAborted()
      if (!canRetry) throw error
    }
  }
  const channels = await software(bytes, signal)
  signal.throwIfAborted()
  if (channels.length !== 2 || channels.some((c) => c.length !== frames))
    throw new Error('Invalid Opus audio')
  // Switch only after a successful recovery. A broken pack mustn't disable
  // native decoding for the rest of the session.
  native = false
  const buffer = ctx.createBuffer(2, frames, 48000)
  channels.forEach((pcm, i) => buffer.getChannelData(i).set(pcm))
  return buffer
}
