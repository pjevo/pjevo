import type { Details } from './types'
import type { OpusManifest, Slot } from './opus.ts'

export type ReviewSource = string | { manifest: OpusManifest; slot: Slot }

export function reviewKey(source: ReviewSource) {
  return typeof source === 'string' ? source : source.manifest.urls.high + '#' + source.slot
}

// A report can compare a legacy version and a new Opus-only version. Map each
// side independently. The multi-part Original preset is the repaired mix,
// never the recording against which the reviewer compares it.
export function reviewSources({
  audio,
  opus,
  recording,
}: Pick<Details, 'audio' | 'opus' | 'recording'>) {
  const mixes: Record<string, ReviewSource[]> = {}
  function add(
    name: string,
    manifest: OpusManifest | undefined,
    slot: Slot,
    ...legacy: (string | undefined)[]
  ) {
    if (manifest?.high?.[slot] && manifest.low?.[slot]) mixes[name] = [{ manifest, slot }]
    else if (legacy.every((url): url is string => !!url)) mixes[name] = legacy
  }
  add('Karaoke', opus, 'karaoke', audio.instrumental, audio.backing)
  add('Lead', opus, 'lead', audio.lead)
  add('Backing', opus, 'backing', audio.backing)
  add('Instruments', opus, 'instrumental', audio.instrumental)
  const single =
    opus && Object.keys(opus.high).length === 1 && Object.keys(opus.low).length === 1
  add('Recording', recording ?? (single ? opus : undefined), 'original', audio.original)
  return mixes
}
