import { audioBlock, readBlock, Stem, startSeconds } from './audioStream.ts'
import { OpusStream, type OpusManifest, type Slot } from './opus.ts'
import { needsChannel, type PartRoute } from './partRouting.ts'

// Opus-only versions intentionally have no legacy audio URLs. Derive the
// mixer layout from the streams available in both renditions.
export function opusChannels({ high, low }: OpusManifest) {
  const has = (slot: Slot) => !!high?.[slot] && !!low?.[slot]
  if (!has('lead') || !has('instrumental') || !has('backing')) return 1
  return has('harmony') && has('doubles') ? 4 : 3
}

export type Layout = {
  route: PartRoute | null
  levels: number[]
  slots: (Slot | undefined)[]
}

// Presets always have unity instrumental gain. Reuse that fader for the
// complete render so pitch estimation never mistakes a mix for a vocal.
export function layout(count: number, levels: number[], route: PartRoute | null): Layout {
  const [lead, backing, band, doubles] = levels
  const slots: Layout['slots'] = Array(count).fill(undefined)
  if (count === 1) slots[0] = 'original'
  else if (
    !route &&
    band === 100 &&
    backing === 100 &&
    (count === 3 || doubles === 100) &&
    [0, 25, 100].includes(lead)
  ) {
    slots[2] = lead === 0 ? 'karaoke' : lead === 25 ? 'guide' : 'original'
  } else {
    const combined = count === 3 || backing === doubles
    const names: Slot[] = ['lead', combined ? 'backing' : 'harmony', 'instrumental', 'doubles']
    for (let i = 0; i < count; i++) {
      if (combined && i === 3) continue
      if (needsChannel(route, i, levels[i], 0, Infinity)) slots[i] = names[i]
    }
  }
  return { route, levels, slots }
}

export function sameLayout(a: Layout, b: Layout) {
  return a.route === b.route && a.slots.every((name, i) => name === b.slots[i])
}

// A seek may land anywhere inside a section. Finish that section first so
// steady-state refills need exactly one range per audible stream.
export function sectionEnd(start: number, duration: number) {
  const n = Math.floor((start - startSeconds) / 4) + 1
  const end = startSeconds + 4 * n
  return Math.min(duration, end - start < 0.1 ? end + 4 : end)
}

export class OpusPlayback {
  stream: OpusStream
  tracks: Stem[]
  active: Layout
  private makeTracks: () => Stem[]
  private legacy: boolean

  constructor(
    manifest: OpusManifest,
    paths: (string | undefined)[],
    ticket: string | undefined,
    ctx: BaseAudioContext,
    levels: number[],
    route: PartRoute | null,
  ) {
    this.stream = new OpusStream(manifest, ticket, ctx)
    this.legacy = paths.every(Boolean)
    this.makeTracks = () =>
      paths.map((path) => {
        const track = new Stem(path ?? '', ticket, ctx)
        track.expectedDuration = this.stream.duration
        return track
      })
    this.tracks = this.makeTracks()
    this.active = layout(paths.length, levels, route)
  }

  async read(
    start: number,
    end: number,
    signal: AbortSignal,
    ahead: number,
    plan = this.active,
    opening = false,
  ) {
    const needed = (i: number) =>
      plan.slots.length === 1 || needsChannel(plan.route, i, plan.levels[i], start, end)
    const slots = plan.slots.map((name, i) => (needed(i) ? name : undefined))
    try {
      const clips = await this.stream.read(
        slots.filter((name): name is Slot => !!name),
        start,
        end,
        signal,
        ahead,
      )
      return {
        ...audioBlock(
          start,
          end,
          slots.map((name) => name && clips[name]),
        ),
        completeMix: true,
      }
    } catch (error) {
      signal.throwIfAborted()
      // Let normal startup handle an unsupported codec, including its
      // existing recovery for unavailable split vocals or missing stems.
      if (opening || !this.legacy) throw error
    }
    // A replacement may overlap refills of the old mix. Never cancel their
    // decoders until the entire replacement is ready for the audio clock.
    const tracks = plan === this.active ? this.tracks : this.makeTracks()
    return readBlock(
      tracks.map((track, i) => (needed(i) ? track : undefined)),
      start,
      end,
      signal,
    )
  }
}
