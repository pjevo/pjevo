import { rememberDevice, type DeviceAudio } from './DeviceAudio'
import { calibratedSound, checkTones, measureSound } from './soundCheck'
import captureUrl from './captureSound.js?url&no-inline'
import type { Party } from './useParty'

export type CheckEngine = { context(): AudioContext; devices: DeviceAudio }
const ready = new WeakSet<AudioContext>()

// Use the very same output and latency estimate as music, without either
// device's manual adjustments. The measurement replaces the previous one.
export function tones(engine: CheckEngine, role: 'stage' | 'phone', at: number,
  now: () => number, volume: number, signal: AbortSignal) {
  const ctx = engine.context()
  const samples = checkTones(role, ctx.sampleRate)
  const buffer = ctx.createBuffer(1, samples.length, ctx.sampleRate)
  buffer.getChannelData(0).set(samples)
  const source = ctx.createBufferSource()
  source.buffer = buffer
  const level = ctx.createGain()
  level.gain.value = 0.18 * volume
  const wait = (at - now()) / 1000 - (ctx.baseLatency || 0) - (ctx.outputLatency || 0)
  signal.throwIfAborted()
  if (ctx.state !== 'running' || engine.devices.switching || wait < 0.1 || wait > 3) throw 409
  source.connect(level).connect(engine.devices.destination)
  source.start(ctx.currentTime + wait)
  const stop = () => source.stop()
  signal.addEventListener('abort', stop, { once: true })
  source.onended = () => {
    signal.removeEventListener('abort', stop)
    source.disconnect()
    level.disconnect()
  }
}

function listen(ctx: AudioContext, stream: MediaStream, seconds: number, signal: AbortSignal) {
  const node = new AudioWorkletNode(ctx, 'capture-sound', {
    channelCount: 1, channelCountMode: 'explicit', outputChannelCount: [1],
    processorOptions: { frames: Math.ceil(seconds * ctx.sampleRate) },
  })
  const input = ctx.createMediaStreamSource(stream)
  return new Promise<Float32Array>((resolve, reject) => {
    node.port.onmessage = ({ data }) => resolve(data)
    node.onprocessorerror = () => reject(new Error('Audio capture failed'))
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    input.connect(node).connect(ctx.destination)
  }).finally(() => {
    input.disconnect()
    node.disconnect()
    node.port.postMessage('stop')
    node.port.close()
  })
}

export async function checkSound(engine: CheckEngine, party: Party, controller: AbortController,
  listening: (profile: string) => void) {
  const { signal } = controller
  const ctx = engine.context()
  if (ctx.state !== 'running') await ctx.resume()
  signal.throwIfAborted()
  if (!ready.has(ctx)) {
    await ctx.audioWorklet.addModule(captureUrl)
    ready.add(ctx)
  }
  signal.throwIfAborted()
  const device = rememberDevice('input')
  const stream = await navigator.mediaDevices.getUserMedia({ audio: {
    deviceId: device ? { exact: device } : undefined,
    echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1,
  } })
  const release = () => stream.getTracks().forEach((track) => track.stop())
  const interrupt = () => controller.abort()
  const timeout = window.setTimeout(interrupt, 12000)
  let at: number | undefined
  try {
    // Permission prompts and network requests may outlive the mixer.
    signal.throwIfAborted()
    signal.addEventListener('abort', release, { once: true })
    stream.getAudioTracks()[0].addEventListener('ended', interrupt, { signal })
    engine.devices.addEventListener('change', interrupt, { signal })
    if (ctx.state !== 'running') await ctx.resume()
    signal.throwIfAborted()
    // Permission can reveal the actual output for the first time. Bind the
    // measurement to that route before scheduling either set of tones.
    const profile = await party.calibration.refresh()
    signal.throwIfAborted()
    if (!profile) throw 409
    listening(profile)
    at = await party.soundCheck()
    signal.throwIfAborted()
    ctx.addEventListener('statechange', interrupt, { signal })
    navigator.mediaDevices.addEventListener('devicechange', interrupt, { signal })
    tones(engine, 'phone', at, party.now, 0.7, signal)
    // The last tone is at 1.9 s. Keep the end of the window open for
    // delayed speakers, but finish before the server expires the check.
    const samples = await listen(ctx, stream, (at - party.now()) / 1000 + 3.65, signal)
    release()
    signal.throwIfAborted()
    const finish = party.soundCheck(at)
    at = undefined
    await finish
    signal.throwIfAborted()
    const delta = measureSound(samples, ctx.sampleRate)
    return delta === null ? null : calibratedSound(party.stageTiming.soundMs, delta)
  } finally {
    clearTimeout(timeout)
    release()
    if (at !== undefined) void party.soundCheck(at).catch(() => {})
  }
}
