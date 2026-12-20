import type { Track } from './audioStream.ts'

// Processor fallback format: MPEG-1 Layer III at 48 kHz, stereo 128 kbps,
// no bit reservoir, tags, or Xing frame. The Opus index supplies the exact
// sample count, excluding LAME's padding at the end.
const rate = 48_000
const samples = 1152
const bytes = 384
const delay = 1105 // 576 samples at the encoder plus 529 at the decoder

// Other MP3s (including standalone previews) may have tags, a bit reservoir
// and variable bitrate. Only hosted version-slot assets use this layout.
export const compactPath = (path: string) =>
  /^\/media\/[^/]+\/[0-9a-f]{32}-(original|lead|backing|instrumental|harmony|doubles)\.mp3$/.test(
    path,
  )

export const mp3Size = (duration: number) =>
  (Math.ceil(Math.round(duration * rate) / samples) + 1) * bytes

// Some native decoders discard the 529 synthesis samples even without a
// gapless tag. Prepend a known pulse and one silent frame to the first
// decode, outside the playable window. This also works for a silent song.
function withMarker(data: Uint8Array) {
  const input = new Uint8Array(data.length + 2 * bytes)
  const header = [0xff, 0xfb, 0x94, 0x04]
  input.set(header)
  // First left granule: three bits, one coefficient pair, gain 194, table 1.
  input.set([3, 0, 0xe1, 0, 0x20], 7)
  input[36] = 0x40 // (+1, 0)
  input.set(header, bytes)
  input.set(data, 2 * bytes)
  return input
}

function markerDelay(audio: AudioBuffer) {
  const left = audio.getChannelData(0)
  let peak = 0
  for (let i = 1; i < samples; i++) if (Math.abs(left[i]) > Math.abs(left[peak])) peak = i
  // The peak is near sample 922 with synthesis delay and 390 without.
  if (Math.abs(left[peak]) < 0.01) throw new Error('Invalid MP3 timing')
  return peak > samples / 2 ? delay : 576
}

export function mp3(
  duration: number,
  range: (
    start: number,
    length: number,
    signal: AbortSignal,
  ) => Promise<Uint8Array<ArrayBuffer>>,
  ctx: BaseAudioContext,
): Track {
  const frames = Math.round(duration * rate)
  if (!Number.isSafeInteger(frames) || frames <= 0 || frames > 1200 * rate)
    throw new Error('Invalid MP3 duration')
  const decoder = ctx.sampleRate === rate ? ctx : new OfflineAudioContext(2, 1, rate)
  let trim: number | undefined
  return {
    duration: frames / rate,
    async clip(start, end, signal) {
      const from = Math.round(start * rate)
      const until = Math.min(frames, Math.round(end * rate))
      if (!(from >= 0 && until > from)) throw new Error('Invalid MP3 window')
      // One preceding packet primes the synthesis filter after a seek.
      const first = Math.max(0, Math.floor(from / samples) - 1)
      const last = Math.max(first + 2, Math.ceil((until + delay) / samples))
      const data = await range(first * bytes, (last - first) * bytes, signal)
      if (data.length !== (last - first) * bytes) throw new Error('Truncated MP3')
      for (let i = 0; i < data.length; i += bytes) {
        if (
          data[i] !== 0xff ||
          data[i + 1] !== 0xfb ||
          data[i + 2] !== 0x94 ||
          data[i + 3] >= 128 ||
          data[i + 4] !== 0 ||
          data[i + 5] >= 128
        )
          throw new Error('Invalid MP3 frame')
      }
      const marker = trim === undefined
      const input = marker ? withMarker(data) : data
      const decoded = await decoder.decodeAudioData(input.buffer)
      signal.throwIfAborted()
      const prefix = marker ? 2 * samples : 0
      if (
        decoded.length !== (last - first) * samples + prefix ||
        decoded.sampleRate !== rate ||
        decoded.numberOfChannels !== 2
      )
        throw new Error('Invalid MP3 audio')
      trim ??= markerDelay(decoded)
      const offset = prefix + trim + from - first * samples
      const buffer = decoder.createBuffer(2, until - from, rate)
      for (let c = 0; c < 2; c++) decoded.copyFromChannel(buffer.getChannelData(c), c, offset)
      return { start: from / rate, buffer }
    },
  }
}
