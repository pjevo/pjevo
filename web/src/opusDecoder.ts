import type { Section } from './opusSection.ts'

// 20 ms stereo silence at 48 kHz. Two audio pages exercise normal decoding
// without needing the single-page padding correction during startup.
const probe =
  'T2dnUwACAAAAAAAAAAAxI9fTAAAAAHzWfe8BE09wdXNIZWFkAQI4AYC7AAAAAABPZ2dTAAAAAAAAAAAAADEj19MBAAAAr3n2mgE/T3B1c1RhZ3MNAAAATGF2ZjU4Ljc2LjEwMAEAAAAeAAAAZW5jb2Rlcj1MYXZjNTguMTM0LjEwMCBsaWJvcHVzT2dnUwAAwAMAAAAAAAAxI9fTAgAAAPIiL1YBA/z//k9nZ1MABPgEAAAAAAAAMSPX0wMAAABel3bSAQP8//4='
let native: boolean | undefined
let worker: Promise<Worker> | undefined
let queue = Promise.resolve()

function supported(buffer: AudioBuffer, frames: number) {
  return (
    buffer.length === frames && buffer.sampleRate === 48000 && buffer.numberOfChannels === 2
  )
}

function decodeFile(active: Worker, bytes: ArrayBuffer, frames: number) {
  return new Promise<Float32Array[] | null>((resolve, reject) => {
    const fail = () => {
      clearTimeout(timer)
      active.onmessage = active.onerror = active.onmessageerror = null
      active.terminate()
      reject(new Error('Opus decoder unavailable'))
    }
    const timer = setTimeout(fail, 8000)
    active.onerror = (error) => {
      error.preventDefault()
      fail()
    }
    active.onmessageerror = fail
    active.onmessage = ({ data }) => {
      clearTimeout(timer)
      active.onmessage = active.onerror = active.onmessageerror = null
      resolve(data)
    }
    try {
      active.postMessage({ bytes, frames } satisfies Section, [bytes])
    } catch {
      fail()
    }
  })
}

const probeBytes = () => Uint8Array.from(atob(probe), (c) => c.charCodeAt(0)).buffer

// Test with a known-good file before transferring any song data. Some TVs
// support workers but cannot load a module or compile the bundled WebAssembly.
async function verify(active: Worker) {
  const samples = await decodeFile(active, probeBytes(), 960)
  if (samples?.length === 2 && samples.every((c) => c.length === 960)) return active
  active.terminate()
  throw new Error('Opus decoder unavailable')
}

async function openDecoder() {
  try {
    return await verify(new Worker(new URL('./opusWorker.ts', import.meta.url), { type: 'module' }))
  } catch {
    // Vite serves imports during development and bundles a single classic
    // script for production, including the Ogg parser and libopus.
    if (import.meta.env.DEV)
      return verify(new Worker(new URL('./opusLegacyWorker.ts', import.meta.url), { type: 'module' }))
    return verify(new Worker(new URL('./opusLegacyWorker.ts', import.meta.url)))
  }
}

function decoder() {
  return worker ??= openDecoder().catch((error) => {
    worker = undefined
    throw error
  })
}

// An in-flight decode is short and cannot be interrupted. Skip queued work
// on navigation and check the signal again before publishing any samples.
function software(bytes: ArrayBuffer, frames: number, signal: AbortSignal) {
  const decode = queue.then(async () => {
    signal.throwIfAborted()
    const active = await decoder()
    signal.throwIfAborted()
    return decodeFile(active, bytes, frames).catch((error) => {
      // Only a terminated worker needs replacement. A damaged section
      // returns null and can still be retried from the other rendition.
      worker = undefined
      throw error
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
  try {
    const ctx = new OfflineAudioContext(2, 1, 48000)
    const valid = supported(await ctx.decodeAudioData(probeBytes()), 960)
    native ??= valid
  } catch {
    native ??= false
  }
  if (!native) await decoder().catch(() => {})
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
  const channels = await software(bytes, frames, signal)
  signal.throwIfAborted()
  if (channels?.length !== 2 || channels.some((c) => c.length !== frames))
    throw new Error('Invalid Opus audio')
  // Switch only after a successful recovery. A broken pack mustn't disable
  // native decoding for the rest of the session.
  native = false
  const buffer = ctx.createBuffer(2, frames, 48000)
  channels.forEach((pcm, i) => buffer.getChannelData(i).set(pcm))
  return buffer
}
