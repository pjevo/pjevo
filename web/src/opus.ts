import { readAudio } from './audioDownload.ts'
import { decodeOpus } from './opusDecoder.ts'
import type { Clip, Track } from './audioStream.ts'

export type Slot =
  | 'original'
  | 'karaoke'
  | 'guide'
  | 'instrumental'
  | 'lead'
  | 'backing'
  | 'harmony'
  | 'doubles'
type Tier = 'low' | 'high'
type Index = Record<string, { offset: number; sizes: number[] }>
export type OpusManifest = {
  v: 1
  frames: number
  low: Index
  high: Index
  urls: Record<Tier, string>
}

// V1 stores independently decodable stereo Ogg files. Offsets and all mixing
// use the encoder clock, even on a 44.1 kHz output device.
const rate = 48_000
const opening = 72_000
const stride = 192_000
const preroll = 3840
const overlap = 960
const section = (frame: number) =>
  frame < opening ? 0 : 1 + Math.floor((frame - opening) / stride)
const boundary = (index: number) => (index ? opening + (index - 1) * stride : 0)

function pack(path: string, index: Index, count: number) {
  const url = new URL(path, globalThis.document?.baseURI ?? location.href)
  if (
    !path ||
    url.origin !== (globalThis.origin ?? location.origin) ||
    !/^https?:$/.test(url.protocol)
  )
    throw new Error('No local audio file')

  // Convert the compact index to exclusive byte boundaries once per song.
  let total = 0
  const offsets = new Map<string, number[]>()
  for (const [slot, entry] of Object.entries(index).sort((a, b) => a[1].offset - b[1].offset)) {
    if (entry.offset !== total || !Array.isArray(entry.sizes) || entry.sizes.length !== count)
      throw new Error('Invalid Opus index')
    const ranges = [total]
    for (const size of entry.sizes) {
      if (!Number.isSafeInteger(size) || size <= 0 || size > 512 * 1024)
        throw new Error('Invalid Opus size')
      total += size
      ranges.push(total)
    }
    offsets.set(slot, ranges)
  }
  function bounds(slot: Slot) {
    const result = offsets.get(slot)
    if (!result) throw new Error('Missing Opus part')
    return result
  }
  function range(slot: Slot, i: number) {
    const positions = bounds(slot)
    return { start: positions[i], size: positions[i + 1] - positions[i] }
  }
  function bytes(slots: Slot[]) {
    return slots.reduce((sum, slot) => sum + (bounds(slot)[count] - bounds(slot)[0]), 0)
  }
  return { url, total, range, bytes, has: (slot: Slot) => offsets.has(slot) }
}

// An access denial or rate limit applies to both renditions.
class AccessError extends Error {}
export class OpusDecodeError extends Error {
  constructor() {
    super('This browser couldn’t decode the audio.')
  }
}

type Pack = ReturnType<typeof pack>
type Parts = Partial<Record<Slot, AudioBuffer>>
type SectionRequest = { slot: Slot; i: number }

export function saveData() {
  return (globalThis.navigator as Navigator & { connection?: { saveData?: boolean } })
    ?.connection?.saveData
}

export class OpusStream {
  readonly duration: number
  private frames: number
  private packs: Record<Tier, Pack>
  private ticket?: string | Headers
  private decoder: BaseAudioContext
  private cache = new Map<number, Parts>()
  private pending = new WeakMap<AbortSignal, { last: number; tail: Promise<Parts> }>()
  private secondsPerByte = 0
  private tier: Tier = 'high'
  private timely = 0

  constructor(
    manifest: OpusManifest,
    ticket: string | Headers | undefined,
    ctx: BaseAudioContext,
  ) {
    const { frames, urls } = manifest
    if (
      manifest.v !== 1 ||
      !Number.isSafeInteger(frames) ||
      frames <= 0 ||
      frames > rate * 1200
    )
      throw new Error('Invalid Opus duration')
    this.frames = frames
    this.duration = frames / rate
    const count = section(frames - 1) + 1
    this.packs = {
      low: pack(urls.low, manifest.low, count),
      high: pack(urls.high, manifest.high, count),
    }
    this.ticket = ticket
    this.decoder = ctx.sampleRate === rate ? ctx : new OfflineAudioContext(2, 1, rate)
  }

  // Review and voice matching need just one slot on the same timeline
  // as a legacy Track. Keep all reads bounded to the requested window.
  track(slot: Slot): Track {
    return {
      duration: this.duration,
      clip: async (start, end, signal) =>
        (await this.read([slot], start, end, signal, 0))[slot]!,
    }
  }

  // A fader change may leave the following section to the regular refill
  // only with ample time to fetch and decode it, even at the high bitrate.
  canDeferSection(slots: (Slot | undefined)[], start: number, remaining: number) {
    if (remaining < 0.5 || !this.secondsPerByte) return false
    const i = section(Math.round(start * rate))
    const cached = this.cache.get(i)
    let bytes = 0
    for (const slot of slots) {
      if (!slot || cached?.[slot]) continue
      bytes += this.packs.high.range(slot, i).size
    }
    return remaining > 2 * this.secondsPerByte * bytes
  }

  private quality(slots: Slot[], needed: SectionRequest[], deadline: number): Tier {
    // Keep both sides of a reviewer comparison at the same quality.
    if (this.ticket instanceof Headers) return 'high'
    const { low, high } = this.packs
    // Prefer a complete play below 5 MB when a tier change can achieve it.
    const budget = 5_000_000
    // Keep the custom mix's original quality policy when two stems are
    // carried by Karaoke. Estimate the deadline from actual uncached bytes.
    const budgetSlots: Slot[] =
      slots.length === 2 && slots.includes('karaoke') && slots.includes('lead') &&
        [low, high].every((pack) => pack.has('backing') && pack.has('instrumental'))
        ? ['lead', 'backing', 'instrumental']
        : slots
    if (
      saveData() ||
      (high.bytes(budgetSlots) > budget && (slots.length === 1 || low.bytes(budgetSlots) <= budget))
    )
      return 'low'

    // All simultaneous parts share one throughput estimate.
    const bytes = needed.reduce((sum, { slot, i }) => sum + high.range(slot, i).size, 0)
    const expected = this.secondsPerByte * bytes
    if (expected > deadline * 0.7) return 'low'
    if (this.tier === 'low' && (this.timely < 3 || expected > deadline * 0.5)) return 'low'
    return 'high'
  }

  private async load(pack: Pack, { slot, i }: SectionRequest, signal: AbortSignal) {
    const { start, size } = pack.range(slot, i)
    const end = start + size - 1
    const review = this.ticket instanceof Headers
    const headers = new Headers(this.ticket instanceof Headers ? this.ticket : undefined)
    headers.set('Range', `bytes=${start}-${end}`)
    if (typeof this.ticket === 'string') headers.set('X-Pjevo-Play', this.ticket)
    const response = await fetch(pack.url, {
      credentials: 'same-origin',
      headers,
      signal,
      mode: 'same-origin',
      cache: review ? 'no-store' : 'default',
      redirect: 'error',
    })
    if (
      response.status !== 206 ||
      response.headers.get('Content-Range') !== `bytes ${start}-${end}/${pack.total}`
    ) {
      void response.body?.cancel()
      if ([401, 403, 429].includes(response.status)) throw new AccessError('Audio unavailable')
      throw new Error('Audio unavailable')
    }
    const bytes = await readAudio(
      response,
      { received: 0, total: 0, done: false },
      () => {},
      size,
    )
    signal.throwIfAborted()
    if (bytes.byteLength !== size) throw new Error('Audio unavailable')
    const first = Math.max(0, boundary(i) - preroll)
    const last = Math.min(this.frames, boundary(i + 1) + overlap)
    const decoded = await decodeOpus(this.decoder, bytes, last - first, signal).catch(() => {
      signal.throwIfAborted()
      throw new OpusDecodeError()
    })
    signal.throwIfAborted()
    return { slot, i, decoded, size }
  }

  private async part(tier: Tier, request: SectionRequest, signal: AbortSignal) {
    const pack = this.packs[tier]
    try {
      return await this.load(pack, request, signal)
    } catch (error) {
      signal.throwIfAborted()
      // Retry the same samples once on a missing, truncated or damaged pack.
      // The true recording is a single object shared by both tier entries.
      const other = this.packs[tier === 'low' ? 'high' : 'low']
      if (error instanceof AccessError || other.url.href === pack.url.href) throw error
      return this.load(other, request, signal)
    }
  }

  private async prepare(
    sections: Map<number, Parts>,
    slots: Slot[],
    first: number,
    last: number,
    signal: AbortSignal,
    ahead: number,
  ) {
    const needed: SectionRequest[] = []
    for (let i = first; i <= last; i++)
      for (const slot of slots) if (!sections.get(i)?.[slot]) needed.push({ slot, i })

    if (!needed.length) return sections.get(last)!
    const span = (Math.min(this.frames, boundary(last + 1)) - boundary(first)) / rate
    // A seek or mix change starts with no buffered lead.
    const deadline = ahead > 0 ? Math.min(ahead, span) : span
    const tier = this.quality(slots, needed, deadline)
    const controller = new AbortController()
    // Older WebKit builds that need the software decoder can also lack
    // AbortSignal.any. Forward cancellation only while this batch is live.
    const batch = controller.signal
    const cancel = () => controller.abort(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    const started = performance.now()
    try {
      const loaded = await Promise.all(needed.map((request) => this.part(tier, request, batch)))
      signal.throwIfAborted()
      const elapsed = (performance.now() - started) / 1000
      const sample = elapsed / loaded.reduce((sum, item) => sum + item.size, 0)
      // React immediately to a slowdown, cautiously to a fast cache hit.
      this.secondsPerByte = Math.max(sample, (sample + this.secondsPerByte) / 2)
      this.timely = tier === 'low' && elapsed < 0.5 * deadline ? this.timely + 1 : 0
      this.tier = tier
      for (const { slot, i, decoded } of loaded)
        sections.set(i, { ...sections.get(i), [slot]: decoded })
    } catch (error) {
      controller.abort()
      throw error
    } finally {
      signal.removeEventListener('abort', cancel)
    }
    return sections.get(last)!
  }

  async read(
    slots: Slot[],
    start: number,
    end: number,
    signal: AbortSignal,
    ahead: number,
  ): Promise<Partial<Record<Slot, Clip>>> {
    signal.throwIfAborted()
    const from = Math.round(start * rate)
    const until = Math.min(this.frames, Math.round(end * rate))
    if (!(from >= 0 && until > from)) throw new Error('Invalid Opus window')
    const first = section(from)
    const last = section(until - 1)
    if (!slots.length) return {}
    slots = [...new Set(slots)]
    const sections = new Map(this.cache)
    // A mix change requests adjacent blocks concurrently. Keep downloads
    // parallel but blend the predecessor even when it finishes second.
    const previous = this.pending.get(signal)
    const tail = this.prepare(sections, slots, first, last, signal, ahead)
    this.pending.set(signal, { last, tail })
    try {
      const [, prior] = await Promise.all([
        tail,
        previous?.last === first - 1 ? previous.tail : undefined,
      ])
      signal.throwIfAborted()
      if (prior) sections.set(first - 1, prior)
    } finally {
      if (this.pending.get(signal)?.tail === tail) this.pending.delete(signal)
    }

    // A ten-second window can straddle four sections. Retain the untrimmed
    // tails so a later off-grid refill or a fader change reuses those bytes.
    for (let i = first; i <= last; i++) {
      const parts = { ...this.cache.get(i), ...sections.get(i) }
      this.cache.delete(i)
      this.cache.set(i, parts)
    }
    while (this.cache.size > 4) this.cache.delete(this.cache.keys().next().value!)
    const clips: Partial<Record<Slot, Clip>> = {}
    for (const slot of slots) {
      const buffer = this.render(sections, slot, from, until)
      clips[slot] = { start: from / rate, buffer }
    }
    return clips
  }

  private render(sections: Map<number, Parts>, slot: Slot, from: number, until: number) {
    const buffer = this.decoder.createBuffer(2, until - from, rate)
    for (let i = section(from); i <= section(until - 1); i++) {
      const offset = boundary(i)
      const left = Math.max(offset, from)
      const right = Math.min(boundary(i + 1), until)
      const source = left - offset + (i ? preroll : 0)
      const current = sections.get(i)![slot]!
      const previous = sections.get(i - 1)?.[slot]
      for (let c = 0; c < 2; c++) {
        const output = buffer.getChannelData(c)
        output.set(
          current.getChannelData(c).subarray(source, source + right - left),
          left - from,
        )
        // Both decodes represent the same samples. Linear weights sum to
        // unity. A direct seek never needs to download a predecessor.
        if (!previous || left >= offset + overlap) continue
        const tail = previous.getChannelData(c)
        const fade = Math.min(overlap, this.frames - offset)
        for (let frame = left; frame < Math.min(right, offset + fade); frame++) {
          const k = frame - offset
          const weight = k / fade
          output[frame - from] =
            tail[tail.length - fade + k] * (1 - weight) + output[frame - from] * weight
        }
      }
    }
    return buffer
  }
}
