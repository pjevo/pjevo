import type { Action } from './useUpNext'

export type Mix = [lead: number, backing: number, instruments: number, doubles: number]
export type PartyGrant = { code: string; token: string; generation: number }
export type Track = {
  song: string | null
  generation: number
  revision: number
  playing: boolean
  position: number
  at: number
}
export type Room = {
  code: string
  revision: number
  main: string
  mainAt?: number
  devices: { id: string; name: string }[]
  track: Track
  queue: string[]
  queueRevision: number
  mix: Mix
  volume: number
}

// Ignore wall clock changes and prefer the least congested round trip. Never
// feed a long poll into this estimate, since its server wait is asymmetric.
export class PartyClock {
  private samples: { end: number; offset: number; rtt: number }[] = []
  sample(start: number, end: number, server: number) {
    this.samples = this.samples.filter((s) => end - s.end < 60_000)
    this.samples.push({ end, offset: server - (start + end) / 2, rtt: end - start })
    this.samples.sort((a, b) => a.rtt - b.rtt)
    this.samples.length = Math.min(8, this.samples.length)
  }
  now = (instant = performance.now()) => instant + this.samples[0].offset
}

export function positionAt(track: Track, now: number) {
  return track.position + (track.playing ? Math.max(0, now - track.at) / 1000 : 0)
}

// Schedule the sample for when it should reach the speakers. After a slow
// decode or a late join, skip the elapsed audio instead of delaying the room.
export function partyStart(track: Track, now: number, latency: number) {
  const wait = Math.max(0.025, (track.at - now) / 1000 - latency)
  return { wait, offset: positionAt(track, now + 1000 * (latency + wait)) }
}

// Apply the user's edit to the latest revision. In particular a simultaneous
// addition on another device must survive our reorder or song selection.
export function queueEdit(before: string[], after: string[], action: Action, id?: string) {
  const added = after.filter((v) => !before.includes(v))
  const same = (ids: string[]) => ids.length === after.length && after.every((v, i) => ids[i] === v)
  return (queue: string[]) => {
    if (action === 'clear') return []
    if (action === 'remove') return queue.filter((v) => v !== id)
    if (action === 'move' && id && queue.includes(id)) {
      const next = queue.filter((v) => v !== id)
      const following = after.slice(after.indexOf(id) + 1).find((v) => next.includes(v))
      next.splice(following ? next.indexOf(following) : next.length, 0, id)
      return next
    }
    if (action === 'play') {
      if (same(before)) return queue
      if (same(before.filter((v) => v !== id))) return queue.filter((v) => v !== id)
      // Previous moves the current song to the front. A playlist replaces
      // the order, preserving any concurrent appends on another device.
      const first = after[0]
      if (first && same([first, ...before.filter((v) => v !== first)]))
        return [first, ...queue.filter((v) => v !== first)]
      return [...after, ...queue.filter((v) => !before.includes(v) && !after.includes(v))]
    }
    return [...queue, ...added.filter((v) => !queue.includes(v))]
  }
}
