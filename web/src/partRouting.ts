import type { AudioBlock } from './audioStream'
import type { Parts } from './lyricParts'

export type PartChoice = { singer: number; mode: 'solo' | 'sing' } | null
export type PartRoute = NonNullable<ReturnType<typeof partRoute>>

export function partRoute(parts: Parts | undefined, choice: PartChoice) {
  if (!parts || !choice) return null
  const phrases = parts.segments.filter((segment) => segment.singer === choice.singer)
  if (!phrases.length) return null
  return { choice, phrases, ensemble: phrases.some((s) => s.ensemble) }
}

// Ensemble cues come from the backing stem, which may be split across
// backing and doubles during playback. Channel 2 is always instrumental.
export function routesPart(route: PartRoute, channel: number) {
  return route.ensemble ? channel === 1 || channel === 3 : channel === 0
}

// Other lead turns act as guides in Sing mode. Keep the listener's chosen
// backing and double levels outside the ensemble's own passages.
export function partLevel(route: PartRoute, inside: boolean, saved: number) {
  if (route.choice.mode === 'solo') return inside ? 100 : 0
  if (inside) return 0
  return route.ensemble ? saved : 100
}

// A zero fader can still play a scheduled solo or a guide between turns.
// Decide for the whole section so a handoff never waits on the network.
export function needsChannel(
  route: PartRoute | null,
  channel: number,
  saved: number,
  start: number,
  end: number,
) {
  if (!route || !routesPart(route, channel)) return saved > 0
  if (route.choice.mode === 'solo')
    return route.phrases.some((s) => s.start < end && s.end > start)
  return (
    partLevel(route, false, saved) > 0 &&
    !route.phrases.some((s) => s.start <= start && s.end >= end)
  )
}

// The transport can advance on a silent clock while a newly enabled stem
// catches up. Only paint intervals with decoded audio for the entire mix.
export function bufferedRanges(
  blocks: AudioBlock[],
  levels: number[],
  route: PartRoute | null,
) {
  const ranges: { start: number; end: number }[] = []
  for (const { start, end, channels, completeMix } of blocks) {
    const edges = new Set([start, end])
    for (const pieces of channels)
      for (const { from, until } of pieces) edges.add(from).add(until)
    const times = [...edges].sort((a, b) => a - b)
    for (let j = 1; j < times.length; j++) {
      const from = times[j - 1]
      const until = times[j]
      const required = channels.filter((pieces, i) =>
        completeMix
          ? pieces.length > 0
          : channels.length === 1 || needsChannel(route, i, levels[i], from, until),
      )
      if (
        !required.length ||
        !required.every((pieces) => pieces.some((p) => p.from <= from && p.until >= until))
      )
        continue
      const last = ranges.at(-1)
      if (last?.end === from) last.end = until
      else ranges.push({ start: from, end: until })
    }
  }
  return ranges
}

// Schedule the same smooth gain envelope after a seek or a live mode change.
export function routeVocal(
  gain: AudioParam,
  route: PartRoute,
  start: number,
  offset: number,
  saved: number,
) {
  const { phrases } = route
  const into = partLevel(route, true, saved) / 100
  const outside = partLevel(route, false, saved) / 100
  gain.cancelScheduledValues(start)
  gain.setTargetAtTime(
    phrases.some((s) => s.start <= offset && s.end > offset) ? into : outside,
    start,
    0.006,
  )
  for (const s of phrases) {
    if (s.start > offset) gain.setTargetAtTime(into, start + s.start - offset, 0.006)
    if (s.end > offset) gain.setTargetAtTime(outside, start + s.end - offset, 0.006)
  }
}
