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
