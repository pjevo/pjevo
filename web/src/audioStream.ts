import { readAudio, type AudioDownload } from './audioDownload.ts'
import { Flac } from './flac.ts'
import { compactPath, mp3, mp3Size } from './mp3.ts'

export const bufferSeconds = 10
export const startSeconds = 1.5
const maxPreviewBytes = 2 * 1024 * 1024
export type Clip = { start: number; buffer: AudioBuffer }
export type Track = {
  duration: number
  clip: (start: number, end: number, signal: AbortSignal) => Promise<Clip>
}
// A late unmute can split the current channel into a short opening and
// the rest of the block. Each piece still uses absolute song times.
export type Piece = Clip & { from: number; until: number }
export type AudioBlock = {
  start: number
  end: number
  channels: Piece[][]
  // A rendered preset or combined vocal can cover several faders at once.
  completeMix?: boolean
}
export function audioBlock(
  start: number,
  end: number,
  clips: (Clip | undefined)[],
): AudioBlock {
  return {
    start,
    end,
    channels: clips.map((clip) => (clip ? [{ ...clip, from: start, until: end }] : [])),
  }
}

// The same grant is required even for a seek probe or a background refill.
export async function openTrack(
  path: string,
  ticket: string | Headers | undefined,
  ctx: BaseAudioContext,
  offset: number,
  signal: AbortSignal,
  progress?: { file: AudioDownload; update: () => void },
  duration?: number,
): Promise<Track> {
  // An embedded player inherits its origin even when its URL is about:srcdoc.
  const url = new URL(path, globalThis.document?.baseURI ?? location.href)
  const origin = globalThis.origin ?? location.origin
  if (!path || url.origin !== origin || !/^https?:$/.test(url.protocol))
    throw new Error('No local audio file')

  const compact = compactPath(url.pathname)
  const review = ticket instanceof Headers
  let size = compact && duration ? mp3Size(duration) : 0
  let first = true
  async function range(start: number, length: number, signal: AbortSignal) {
    const initial = first ? progress : undefined
    first = false
    const headers = new Headers(review ? ticket : undefined)
    headers.set('Range', `bytes=${start}-${start + length - 1}`)
    if (ticket && !review) headers.set('X-Pjevo-Play', ticket)
    const r = await fetch(url, {
      credentials: 'same-origin',
      signal,
      headers,
      cache: review ? 'no-store' : 'default',
      mode: 'same-origin',
      redirect: 'error',
    })
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(r.headers.get('Content-Range') ?? '')
    // Library routes must honor ranges. Keep small standalone preview
    // responses outside /media/ bounded even without a Content-Length.
    const standalone =
      r.status === 200 &&
      !start &&
      !url.pathname.startsWith('/media/') &&
      !/\.flac$/i.test(url.pathname) &&
      Number(r.headers.get('Content-Length')) <= maxPreviewBytes
    if (!standalone) {
      if (
        r.status !== 206 ||
        !match ||
        +match[1] !== start ||
        +match[2] !== Math.min(start + length, +match[3]) - 1 ||
        !Number.isSafeInteger(+match[3]) ||
        (size && +match[3] !== size)
      ) {
        void r.body?.cancel()
        throw new Error('Audio unavailable')
      }
      size = Number(match[3])
    }
    const bytes =
      compact || (!start && (progress || standalone))
        ? await readAudio(
            r,
            initial?.file ?? { received: 0, total: 0, done: false },
            initial?.update ?? (() => {}),
            standalone ? maxPreviewBytes : length,
          )
        : await r.arrayBuffer()
    signal.throwIfAborted()
    if (
      !bytes.byteLength ||
      (!standalone && bytes.byteLength !== Math.min(length, size - start))
    )
      throw new Error('Audio unavailable')
    return new Uint8Array(bytes)
  }

  if (compact) return mp3(duration ?? 0, range, ctx)
  const head = await range(
    0,
    /\.wav$/i.test(url.pathname) ? 8192 : offset > 0 ? 16384 : 192 * 1024,
    signal,
  )
  if (!size) {
    const buffer = await ctx.decodeAudioData(head.buffer)
    return { duration: buffer.duration, clip: async () => ({ start: 0, buffer }) }
  }
  if (new DataView(head.buffer).getUint32(0) === 0x52494646) return pcm(head, range, ctx)
  const flac = new Flac(head, size, range)
  // Decode at the original rate so resampling doesn't round each section to
  // a different number of device samples on a 48 kHz output.
  const decoder = ctx.sampleRate === flac.rate ? ctx : new OfflineAudioContext(2, 1, flac.rate)
  return {
    duration: flac.duration,
    async clip(start, end, signal) {
      const section = await flac.section(start, end, signal)
      signal.throwIfAborted()
      const buffer = await decoder.decodeAudioData(section.bytes)
      if (buffer.length !== section.samples) throw new Error('Audio unavailable')
      return { start: section.start, buffer }
    },
  }
}

// Legacy local libraries can also contain uncompressed PCM WAVs.
function pcm(
  head: Uint8Array,
  range: (start: number, length: number, signal: AbortSignal) => Promise<Uint8Array>,
  ctx: BaseAudioContext,
): Track {
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength)
  const rate = view.getUint32(24, true)
  const stride = view.getUint16(32, true)
  let pos = 12
  while (view.getUint32(pos) !== 0x64617461) {
    const length = view.getUint32(pos + 4, true)
    pos += 8 + length + (length % 2)
  }
  const bytes = view.getUint32(pos + 4, true)
  if (!bytes || !rate || !stride) throw new Error('Audio unavailable')
  const base = pos + 8
  return {
    duration: bytes / (rate * stride),
    async clip(start, end, signal) {
      const from = base + Math.round(start * rate) * stride
      const to = base + Math.min(bytes, Math.round(end * rate) * stride)
      const part = new Uint8Array(base + to - from)
      part.set(head.subarray(0, base))
      part.set(head.subarray(from, to), base)
      const next = Math.max(head.length, from)
      if (next < to) part.set(await range(next, to - next, signal), base + next - from)
      const header = new DataView(part.buffer)
      header.setUint32(4, part.length - 8, true)
      header.setUint32(base - 4, to - from, true)
      return { start, buffer: await ctx.decodeAudioData(part.buffer) }
    },
  }
}

// Preserve each channel's index even while it has no decoder or samples.
// A muted channel can relinquish its range without cancelling its siblings.
export class Stem {
  private open: (offset: number, signal: AbortSignal) => Promise<Track>
  private reader?: Track
  private request?: AbortController
  private window?: { start: number; end: number }
  expectedDuration?: number
  constructor(
    path: string,
    ticket: string | undefined,
    ctx: BaseAudioContext,
    progress?: { file: AudioDownload; update: () => void },
  ) {
    this.open = (offset, signal) =>
      openTrack(path, ticket, ctx, offset, signal, progress, this.expectedDuration)
  }

  get duration() {
    return this.reader?.duration
  }

  cancelUnless(needed: (start: number, end: number) => boolean) {
    if (this.window && !needed(this.window.start, this.window.end)) this.request?.abort()
  }

  async clip(start: number, end: number, signal: AbortSignal) {
    this.request?.abort()
    const request = new AbortController()
    this.request = request
    this.window = { start, end }
    const active = AbortSignal.any([signal, request.signal])
    try {
      const track = this.reader ?? (await this.open(start, active))
      active.throwIfAborted()
      if (this.expectedDuration && Math.abs(track.duration - this.expectedDuration) > 0.2)
        throw new Error('Stems out of sync')
      this.reader = track
      const from = Math.min(start, Math.max(0, track.duration - 0.02))
      const clip = await track.clip(
        from,
        Math.min(from + (end - start), track.duration),
        active,
      )
      active.throwIfAborted()
      return clip
    } catch (error) {
      if (!request.signal.aborted) throw error
    } finally {
      if (this.request === request) {
        this.request = undefined
        this.window = undefined
      }
    }
  }
}

export async function readBlock(
  tracks: (Track | Stem | undefined)[],
  start: number,
  end: number,
  signal: AbortSignal,
): Promise<AudioBlock> {
  const clips = await Promise.all(tracks.map((track) => track?.clip(start, end, signal)))
  signal.throwIfAborted()
  return audioBlock(start, end, clips)
}
