import { useEffect, useMemo, useState } from 'react'
import type { Parts } from './lyricParts'
import type { Details } from './types'
import { pitchFrames } from './vocalPitch'
import { openTrack, type AudioBlock, type Clip } from './audioStream.ts'
import { account } from './account.ts'
import { OpusStream } from './opus.ts'

type Pitches = (number | null)[]
type Estimate = { signature: string; pitches: Pitches }
type Source = { key: string; signature: string; parts: Parts; backing?: string }

function source(
  id: string | undefined,
  version: string | undefined,
  url: string | undefined,
  parts: Parts | undefined,
  backingUrl: string | undefined,
): Source | undefined {
  if (!id || !parts || parts.count < 2 || !url) return
  const ensemble = parts.segments.some((part) => part.ensemble)
  const signature = JSON.stringify(
    ensemble ? [2, id, version, url, parts, backingUrl] : [1, id, version, url, parts],
  )
  return {
    key: 'pjevo.pitch.' + id,
    signature,
    parts,
    backing: ensemble ? backingUrl : undefined,
  }
}

function partKey(details: Details | null, part: 'lead' | 'backing') {
  // For Opus-only songs the key identifies the versioned stream and slot.
  // Never send this cache identifier to a legacy track reader.
  const opus = details?.opus
  return opus?.high[part] ? opus.urls.high + '#' + part : details?.audio[part]
}

function songSource(details: Details) {
  return source(
    details.id,
    details.vocalVersion,
    partKey(details, 'lead'),
    details.singers,
    partKey(details, 'backing'),
  )
}

// Keep estimates available within the tab if storage is disabled or full.
const fallback = new Map<string, Estimate>()

function cached({ key, signature, parts }: Source): Estimate | undefined {
  const temporary = fallback.get(key)
  if (temporary?.signature === signature) return temporary
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (
      saved?.signature === signature &&
      Array.isArray(saved.pitches) &&
      saved.pitches.length === parts.count &&
      saved.pitches.every((hz: number | null) => hz === null || (Number.isFinite(hz) && hz > 0))
    )
      return saved
  } catch {
    /* An empty cache just calls for a new measurement. */
  }
}

export function readPitches(details: Details): Pitches | undefined {
  const input = songSource(details)
  return input && cached(input)?.pitches
}

// Copy only short voice samples as blocks arrive. A seek can revisit a
// passage, so key readings by the absolute sample position.
class VoiceSamples {
  rate = 0
  parts: Parts
  groups: Map<number, Float32Array>[]
  constructor(parts: Parts) {
    this.parts = parts
    this.groups = Array.from({ length: parts.count }, () => new Map())
  }
  add({ start, buffer }: Clip, ensemble: boolean) {
    const rate = buffer.sampleRate
    if (this.rate && this.rate !== rate) return
    this.rate = rate
    const width = Math.round(rate * 0.06)
    const segments = this.parts.segments
      .filter((s) => !!s.ensemble === ensemble)
      .map((s) => ({ ...s, start: s.start - start, end: s.end - start }))
    const starts = pitchFrames(buffer.length, rate, { ...this.parts, segments })
    starts.forEach((frames, i) => {
      const group = this.groups[i]
      for (const pos of frames) {
        if (group.size >= 96) break
        const at = Math.round(start * rate) + pos
        if (group.has(at)) continue
        const sample = new Float32Array(width)
        buffer.copyFromChannel(sample, 0, pos)
        group.set(at, sample)
      }
    })
  }
}

function analyze(
  { key, signature }: Source,
  { rate, groups }: VoiceSamples,
  signal: AbortSignal,
): Promise<Estimate | undefined> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(undefined)
    let worker: Worker | undefined
    function finish(value?: Estimate) {
      signal.removeEventListener('abort', cancel)
      worker?.terminate()
      worker = undefined
      resolve(value)
    }
    function cancel() {
      finish()
    }
    try {
      const width = Math.round(rate * 0.06)
      const samples = new Float32Array(
        groups.reduce((sum, group) => sum + group.size, 0) * width,
      )
      let cursor = 0
      const offsets = groups.map((group) =>
        Array.from(group.values(), (frame) => {
          const pos = cursor
          samples.set(frame, pos)
          cursor += width
          return pos
        }),
      )
      // Never permanently cache a partial result from an intro or a missing stem.
      const complete = groups.every((group) => group.size >= 16)
      worker = new Worker(new URL('./vocalPitch.worker.ts', import.meta.url), {
        type: 'module',
      })
      signal.addEventListener('abort', cancel, { once: true })
      worker.onmessage = ({ data }: MessageEvent<Pitches>) => {
        if (!worker || signal.aborted) return
        const value = { signature, pitches: data }
        if (!complete) return finish(value)
        try {
          localStorage.setItem(key, JSON.stringify(value))
          fallback.delete(key)
        } catch {
          fallback.set(key, value)
        }
        finish(value)
      }
      worker.onerror = worker.onmessageerror = cancel
      worker.postMessage({ samples, rate, offsets }, [samples.buffer])
    } catch {
      cancel()
    }
  })
}

/** For local queue previews, sample one short phrase per singer. */
export async function previewPitches(
  details: Details,
  signal: AbortSignal,
): Promise<Pitches | undefined> {
  if (signal.aborted) return
  const input = songSource(details)
  if (!input) return
  const saved = cached(input)
  if (saved) return saved.pitches
  // Upcoming tracks have no playback grant. Never start a paid session for a preview.
  if (account()) return
  if (typeof OfflineAudioContext === 'undefined' || typeof Worker === 'undefined') return
  try {
    const context = new OfflineAudioContext(1, 1, 16000)
    const samples = new VoiceSamples(input.parts)
    const stream = details.opus ? new OpusStream(details.opus, undefined, context) : undefined
    const turns = samples.groups
      .map(
        (_, i) =>
          input.parts.segments
            .filter((s) => s.singer === i + 1)
            .sort((a, b) => b.end - b.start - (a.end - a.start))[0],
      )
      .filter(Boolean)
    for (const ensemble of [false, true]) {
      const slot = ensemble ? 'backing' : 'lead'
      const path = details.audio[slot]
      const selected = turns.filter((s) => !!s.ensemble === ensemble)
      if ((!path && !stream) || !selected.length) continue
      try {
        const track = stream
          ? stream.track(slot)
          : await openTrack(
              path!, undefined, context, selected[0].start, signal, undefined, details.duration,
            )
        for (const turn of selected) {
          const start = Math.max(0, (turn.start + turn.end) / 2 - 0.75)
          const clip = await track.clip(start, Math.min(start + 1.5, track.duration), signal)
          samples.add(clip, ensemble)
          if (clip.buffer.length / clip.buffer.sampleRate >= track.duration) break
        }
      } catch {
        if (!ensemble || signal.aborted) return
      }
    }
    if (signal.aborted || !samples.rate) return
    return (cached(input) ?? (await analyze(input, samples, signal)))?.pitches
  } catch {
    // Previews are optional. Playback can still measure its own decoded lead.
  }
}

export function useVocalPitches(details: Details | null, block?: AudioBlock) {
  const id = details?.id
  const version = details?.vocalVersion
  const url = partKey(details, 'lead')
  const parts = details?.singers
  const backingUrl = partKey(details, 'backing')
  const input = useMemo(
    () => source(id, version, url, parts, backingUrl),
    [id, version, url, parts, backingUrl],
  )
  const samples = useMemo(() => input && new VoiceSamples(input.parts), [input])
  const [result, setResult] = useState<Estimate>()
  useEffect(() => {
    if (!input) return
    const saved = cached(input)
    if (saved) {
      setResult(saved)
      return
    }
    if (!block || !samples) return
    const [lead, backing] = block.channels
    for (const clip of lead) samples.add(clip, false)
    if (input.backing) for (const clip of backing) samples.add(clip, true)
    if (!samples.rate) return
    if (samples.groups.some((group) => group.size < 16) && block.end < (details?.duration ?? 0))
      return
    const controller = new AbortController()
    void analyze(input, samples, controller.signal).then((value) => {
      if (value && !controller.signal.aborted) setResult(value)
    })
    return () => controller.abort()
  }, [input, samples, block, details?.duration])
  return result && result.signature === input?.signature ? result.pitches : undefined
}
