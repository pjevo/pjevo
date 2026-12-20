import type { Action } from './useUpNext'

export type Mix = [lead: number, backing: number, instruments: number, doubles: number]
// Both faders use positive offsets for later, in whole milliseconds.
export type StageTiming = { soundMs?: number; lyricsMs?: number }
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
  isHost: boolean
  revision: number
  main: string
  mainAt?: number
  phase?: number
  stageTiming?: StageTiming
  stageOutput?: string
  soundCheck?: { from: string; at: number }
  devices: { id: string; name: string }[]
  track: Track
  queue: string[]
  queueRevision: number
  mix: Mix
  volume: number
}

export const maxTimingMs = 1500
export const timingStepMs = 10

// Per-song latency preferences are stored in seconds, including on older clients.
export function lyricDelayMs(seconds: number) {
  if (!Number.isFinite(seconds)) return 0
  const ms = Math.round(seconds * 1000 / timingStepMs) * timingStepMs
  return Math.min(maxTimingMs, Math.max(-maxTimingMs, ms))
}

// Ignore wall clock changes and prefer the least congested round trip. Never
// feed a long poll into this estimate, since its server wait is asymmetric.
export class PartyClock {
  private samples: { end: number; offset: number; rtt: number }[] = []
  sample(start: number, end: number, server: number) {
    const offset = server - (start + end) / 2
    const rtt = end - start
    // On some phones performance.now() stops during sleep. A previous
    // fast sample can then look recent despite being seconds out of date.
    // Only discard it when even the possible network delays can't explain
    // the jump. This estimate never moves a running stage's playhead.
    this.samples = this.samples.filter((s) =>
      end - s.end < 60_000 && Math.abs(offset - s.offset) <= 250 + (rtt + s.rtt) / 2,
    )
    this.samples.push({ end, offset, rtt })
    this.samples.sort((a, b) => a.rtt - b.rtt)
    this.samples.length = Math.min(8, this.samples.length)
  }
  now = (instant = performance.now()) => instant + this.samples[0].offset
}

export function positionAt(track: Track, now: number, phase = 0) {
  return track.position + (track.playing ? Math.max(0, (now - track.at) / 1000 + phase) : 0)
}

// Schedule the sample for when it should reach the speakers. After a slow
// decode or a late join, skip the elapsed audio instead of delaying the room.
export function partyStart(track: Track, now: number, latency: number, phase = 0) {
  const wait = Math.max(0.025, (track.at - now) / 1000 - phase - latency)
  return { wait, offset: positionAt(track, now + 1000 * (latency + wait), phase) }
}

// Schedule the monitor slightly ahead, then return that time to the audio
// path. A single delay after the mix lets all stems move together without
// stopping sources, retiming chunks or adding latency to the downbeat.
export const monitorLead = 0.06
export const monitorRange = 0.18

// Compare the local audio clock to the unmodified transport command. A
// median rejects an occasional late timer or quantized currentTime reading.
export class StageSync {
  private samples: number[] = []
  private lastReport = -Infinity
  private outside = 0

  measure(rawPhase: number, stagePhase: number, delay: number, main: boolean, now: number) {
    this.samples.push(rawPhase)
    if (this.samples.length > 5) this.samples.shift()
    const ordered = [...this.samples].sort((a, b) => a - b)
    const phase = ordered[Math.floor(ordered.length / 2)]
    const error = phase - delay - stagePhase
    if (main) {
      // The stage only reports observations. No correction ever flows
      // back to its transport, even on a large clock discrepancy.
      if (Math.abs(error) < 0.005 || now - this.lastReport < 2000) return
      this.lastReport = now
      return { report: Math.round((phase - delay) * 1000) / 1000 }
    }
    const target = phase - stagePhase
    const excess = Math.max(-target, target - monitorRange)
    this.outside = excess > 0.015 ? this.outside + 1 : 0
    // A suspended tab can miss whole seconds. A new scheduled join is
    // reserved for a sustained gap outside the monitor's adjustment range.
    if (this.outside >= 3) {
      this.outside = 0
      this.samples = []
      return { rejoin: true }
    }
    if (Math.abs(error) < 0.003 || this.samples.length < 3) return
    // At two observations per second, limit ordinary drift correction to
    // 0.4% and converge gently as the clocks approach one another.
    const step = Math.abs(error) > 0.025 ? 0.004 : 0.002
    const next = delay + Math.max(-step, Math.min(step, error / 3))
    return { delay: Math.max(0, Math.min(monitorRange, next)) }
  }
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
