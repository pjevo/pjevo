import { useEffect, useMemo, useState } from 'react'
import type { Parts } from './lyricParts'
import type { Details } from './types'
import { pitchFrames } from './vocalPitch'
import { account } from './account.ts'

type Pitches = (number | null)[]
type Estimate = { signature: string; pitches: Pitches }
type Source = { key: string; signature: string; parts: Parts; url: string; backing?: string }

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
    url,
    backing: ensemble ? backingUrl : undefined,
  }
}

function songSource({ id, vocalVersion, audio, singers }: Details) {
  return source(id, vocalVersion, audio.lead, singers, audio.backing)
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

function analyze(
  { key, signature, parts }: Source,
  lead: AudioBuffer,
  signal: AbortSignal,
  backing?: AudioBuffer,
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
      // Only transfer the short selected frames. The decoded stems stay
      // attached to the transport and playback doesn't wait on the worker.
      const rate = lead.sampleRate
      const width = Math.round(rate * 0.06)
      const starts = pitchFrames(lead.length, rate, parts)
      const samples = new Float32Array(
        starts.reduce((n, frames) => n + frames.length, 0) * width,
      )
      let cursor = 0
      let complete = true
      const offsets = starts.map((group) => {
        // Frame starts increase within each singer's group. Route by the
        // individual turn, since one singer can appear on both stems.
        let turn = 0
        return group.map((start) => {
          while (parts.segments[turn].end * rate <= start) turn++
          const stem = parts.segments[turn].ensemble ? backing : lead
          const offset = cursor
          cursor += width
          if (stem && stem.sampleRate === rate && start + width <= stem.length)
            stem.copyFromChannel(samples.subarray(offset, cursor), 0, start)
          else complete = false // Leave missing frames silent, never substitute the lead.
          return offset
        })
      })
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

/** Queue-only analysis. The player supplies its existing buffer instead. */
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
    async function decode(path: string) {
      const url = new URL(path, location.href)
      if (url.origin !== location.origin || !/^https?:$/.test(url.protocol)) return
      const response = await fetch(url, {
        signal,
        cache: 'no-store',
        mode: 'same-origin',
        redirect: 'error',
      })
      if (!response.ok || signal.aborted) return
      const bytes = await response.arrayBuffer()
      if (!signal.aborted) return context.decodeAudioData(bytes)
    }
    // Keep queue decodes serial. Only ensemble turns need the combined backing.
    const lead = await decode(input.url)
    if (!lead || signal.aborted) return
    const backing = input.backing
      ? await decode(input.backing).catch(() => undefined)
      : undefined
    if (signal.aborted) return
    return (cached(input) ?? (await analyze(input, lead, signal, backing)))?.pitches
  } catch {
    // Previews are optional. Playback can still measure its own decoded lead.
  }
}

export function useVocalPitches(
  details: Details | null,
  lead?: AudioBuffer,
  backing?: AudioBuffer,
) {
  const id = details?.id
  const version = details?.vocalVersion
  const url = details?.audio.lead
  const parts = details?.singers
  const backingUrl = details?.audio.backing
  const input = useMemo(
    () => source(id, version, url, parts, backingUrl),
    [id, version, url, parts, backingUrl],
  )
  const [result, setResult] = useState<Estimate>()
  useEffect(() => {
    if (!input) return
    const saved = cached(input)
    if (saved) {
      setResult(saved)
      return
    }
    if (!lead) return
    const controller = new AbortController()
    void analyze(input, lead, controller.signal, backing).then((value) => {
      if (value && !controller.signal.aborted) setResult(value)
    })
    return () => controller.abort()
  }, [input, lead, backing])
  return result && result.signature === input?.signature ? result.pitches : undefined
}
