import type { Details } from './types'
import type { OpusManifest, Slot } from './opus.ts'

export type ReviewSource = string | { manifest: OpusManifest; slot: Slot }
export type RecordingStatus = 'queued' | 'processing' | 'ready' | 'failed'

export function preparing(status?: string) {
  return status === 'queued' || status === 'processing'
}

export function canPlayRecording(status?: RecordingStatus) {
  // Older servers provide a source directly, without a preparation status.
  return status === undefined || status === 'ready'
}

export function initialReviewMix(reason: string, mixes: Record<string, ReviewSource[]>) {
  if (reason === 'backing' && mixes.Backing) return 'Backing'
  if (reason === 'wrong_part' && mixes.Lead) return 'Lead'
  if (['lead_bleed', 'artifacts', 'other'].includes(reason) && mixes.Karaoke) return 'Karaoke'
  return 'Recording'
}

export function reviewKey(source: ReviewSource) {
  return typeof source === 'string' ? source : source.manifest.urls.high + '#' + source.slot
}

// A report can compare a legacy version and a new Opus-only version. Map each
// side independently. The multi-part Original preset is the repaired mix,
// never the recording against which the reviewer compares it.
export function reviewSources(
  { audio, opus, recording }: Pick<Details, 'audio' | 'opus' | 'recording'>,
  status?: RecordingStatus,
) {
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
  if (canPlayRecording(status))
    add('Recording', recording ?? (single ? opus : undefined), 'original', audio.original)
  return mixes
}
