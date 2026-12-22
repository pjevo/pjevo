import { t, plural, tIfKnown, useLanguage, type MessageKey } from './i18n.ts'
import { LibraryCredits } from './MusicLibrary'
import { AccountButton, AccountDock } from './AccountButton'
import { account, accountFetch, librarian } from './account'
import { invalidateSongDetails, songDetails } from './songDetails'
import { audioProgress, type AudioDownload, type AudioProgress } from './audioDownload'
import { OpusDecodeError, saveData } from './opus'
import { karaokeWithLead, layout, sameLayout, sectionEnd, opusChannels, OpusPlayback, type Layout } from './opusMix'
import {
  bufferSeconds,
  startSeconds,
  Stem,
  readBlock,
  type AudioBlock,
  audioBlock,
  type Piece,
} from './audioStream'
import {
  activeTurn,
  beginTurn,
  finishTurn,
  renewTurn,
  startedAt,
  stoppedAt,
  checkpoint as creditCheckpoint,
} from './creditPlay'
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'
import {
  AlertCircle,
  AudioLines,
  ArrowRight,
  ArrowLeftRight,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Disc3,
  FilePenLine,
  Guitar,
  Headphones,
  Heart,
  Library,
  ListMusic,
  BookmarkPlus,
  BookmarkCheck,
  Layers2,
  LoaderCircle,
  Maximize,
  Mic2,
  Minimize,
  Music2,
  Pause,
  Play,
  RotateCcw,
  SkipBack,
  SkipForward,
  SlidersVertical,
  Speech,
  ThumbsDown,
  ThumbsUp,
  UsersRound,
  Volume1,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import type { Details, Line, Song } from './types'
import Fader, { TimingFader } from './Fader'
import './Player.css'
import { AmbientCover, type useCoverTheme } from './CoverTheme'
import { useMediaControls } from './useMediaControls'
import { focusSelector, useIdleControls } from './useIdleControls'
import { useScreenWakeLock } from './useScreenWakeLock'
import { readPlayback, savePlayback, tryResume } from './playbackResume'
import { listening } from './listening'
import LeadParts, { PartLabel, partAt } from './LeadParts'
import {
  bufferedRanges,
  needsChannel,
  partLevel,
  partRoute,
  routesPart,
  routeVocal,
  type PartRoute,
  type PartChoice,
} from './partRouting'
import { cueAt, lyricParts, partColor, partColors, type LyricPart } from './lyricParts'
import { useVocalPitches } from './useVocalPitches'
import {
  loadPlayers,
  resolvePlayers,
  playerLabels,
  reverseParts,
  savePlayers,
  type PlayerSetup,
} from './players'
import Feedback, { rateGood, repairVersion, type Repair } from './Feedback'
import RecordingCredits, { CreditsDetails } from './RecordingCredits'
import type { DeviceAudio } from './DeviceAudio'
import DeviceControls, { DeviceButton } from './DeviceControls'
import PlaylistPicker from './PlaylistPicker'
import { usePlaylists } from './usePlaylists'
import PartyControls from './PartyControls'
import { SoundCheck, useStageSoundCheck } from './SoundCheckPanel'
import type { Party } from './useParty'
import { pop } from './motion'
import {
  lyricDelayMs, monitorLead, monitorRange, partyStart, positionAt,
  StageSync, type Mix, type Room,
} from './party'

export type Dock =
  | 'mixer'
  | 'devices'
  | 'feedback'
  | 'editor'
  | 'credits'
  | 'playlists'
  | 'account'
// The same transport and event handlers can drive a smaller control surface.
export type PlayerLayout = (controls: {
  levels: ReactNode
  leadParts: ReactNode
  timing: ReactNode
  lyrics: ReactNode
  panel: ReactNode
  devices: ReactNode
  transport: ReactNode
  seek: ReactNode
  clock: ReactNode
  identity: ReactNode
  receipt: string
}) => ReactNode
export type PlayerProps = {
  party: Party
  layout?: PlayerLayout
  theme: ReturnType<typeof useCoverTheme>
  song: Song | null
  expanded: boolean
  dock: Dock | null
  onDockChange: (dock: Dock | null) => void
  onExpand: (expanded: boolean) => void
  onNext: () => void
  onPrev: () => void
  hasNext: boolean
  hasPrev: boolean
  onLike: (song: Song) => void
  onPlayed: (id: string) => void
  onAssignments: (setup?: PlayerSetup) => void
  onQueue: () => void
  queuePanel?: ReactNode
  queueCount?: number
  queueVisible?: boolean
  onCloseQueue?: () => void
  astra?: boolean
  repair?: Repair
  repairPlay?: number
  onTryFix: (song: Song) => void
  onFeedbackUpdated?: () => void
  playToken: number
  onTimeChange?: (elapsed: number) => void
  onStatusChange?: (isPlaying: boolean) => void
  onLyricsSaved?: (details: Details) => void
}
// Keep the original three storage and audio channels stable. The optional
// doubles stem is appended on the audio bus but shown next to backing vocals.
const channels = [
  { index: 0, name: 'Lead vocals', Icon: Mic2, color: 'var(--active)' },
  { index: 1, name: 'Backing vocals', Icon: UsersRound, color: '#c3aeff' },
  { index: 3, name: 'Doubled vocals', Icon: Layers2, color: '#79dce5' },
  { index: 2, name: 'Instruments', Icon: Music2, color: '#ffb580' },
] as const
function MixFader({
  id,
  label,
  level,
  onPrepare,
  onChange,
}: {
  id: string
  label: string
  level: number
  onPrepare?: () => void
  onChange: (level: number) => void
}) {
  return (
    <Fader
      id={id}
      left={label}
      right={level + '%'}
      aria-valuetext={level + '%'}
      value={level}
      onPrepare={onPrepare}
      onChange={onChange}
    />
  )
}

const presets = {
  Original: { Icon: Disc3, levels: [100, 100, 100, 100] },
  Guide: { Icon: Speech, levels: [25, 100, 100, 100] },
  Karaoke: { Icon: Mic2, levels: [0, 100, 100, 100] },
  Instrumental: { Icon: Guitar, levels: [0, 0, 100, 0] },
} satisfies Record<string, { Icon: typeof Music2; levels: Mix }>
function savedMix(): Mix {
  const level = (i: number, fallback = presets.Karaoke.levels[i]) =>
    clamp(read('level.' + i, fallback), 0, 100)
  const backing = level(1)
  return [level(0), backing, level(2), level(3, backing)]
}
const number = (n: number) => String(n).padStart(2, '0')
const clock = (s: number) => Math.floor(s / 60) + ':' + number(Math.floor(s % 60))
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n))
const progress = (percent: number) =>
  ({ '--progress': clamp(percent, 0, 100) + '%' }) as CSSProperties
function read(key: string, fallback: number) {
  try {
    const value = Number(localStorage.getItem('pjevo.' + key) ?? fallback)
    return Number.isFinite(value) ? value : fallback
  } catch {
    return fallback
  }
}
function write(key: string, value: number) {
  try {
    localStorage.setItem('pjevo.' + key, String(value))
  } catch {
    /* Private browsing */
  }
}

type MixChange = { plan: Layout; request: AbortController; preparing: boolean }

// The gain graph and the clock span every section of a performance. A refill
// schedules new sources on that same clock without restarting the mixer.
class Transport {
  devices: DeviceAudio
  constructor(devices: DeviceAudio) {
    this.devices = devices
  }
  ctx: AudioContext | null = null
  tracks: Stem[] = []
  blocks: AudioBlock[] = []
  bufferedUntil = 0
  opus?: OpusPlayback
  private transition?: MixChange
  private output?: GainNode
  private monitor?: DelayNode
  private scheduledRevision?: number
  private outputLead = 0
  private fadeEnd = 0
  private pending?: AbortController
  private timer?: number
  onWaiting = () => {}
  onReady = () => {}
  onBlock = (_block: AudioBlock) => {}
  onError = () => {}
  bus: GainNode | null = null
  private sources = new Map<AudioBlock, AudioScheduledSourceNode[]>()
  private joining = new Map<number, AbortController>()
  private failed = new Set<number>()
  onPartError = (_failed: boolean) => {}
  get running() {
    return this.sources.size > 0
  }
  faders: GainNode[] = []
  duration = 0
  offset = 0
  started = 0
  onEnd = () => {}
  mix: Mix = [...presets.Karaoke.levels]
  route: PartRoute | null = null
  volume = 0.8
  wanted = false
  played = false
  recording = ''
  listenedMs?: number
  recovery = readPlayback()
  inParty = false
  advance = 0
  get latency() {
    // The Web Audio processing clock runs ahead of the sound at the speaker.
    return (this.ctx?.baseLatency || 0) + (this.ctx?.outputLatency || 0) + this.advance / 1000
  }
  get monitorTime() {
    return this.monitor?.delayTime.value ?? 0
  }
  speakerTime() {
    if (!this.running || !this.ctx) return this.offset
    // Pin the visible playhead to the same audio clock for this segment.
    // A changed browser latency estimate must not jump the lyrics.
    return clamp(
      this.offset + this.ctx.currentTime - this.started - this.outputLead - this.monitorTime,
      0,
      this.duration,
    )
  }
  follow(delay: number) {
    if (!this.ctx || !this.output || !this.bus || delay === this.monitorTime) return
    // A solo graph which became a party has no monitor until it hands
    // off the stage. Insert the zero-delay path only on the follower.
    if (!this.monitor) {
      this.monitor = this.ctx.createDelay(monitorRange)
      this.monitor.connect(this.bus)
      this.output.disconnect(this.bus)
      this.output.connect(this.monitor)
    }
    const now = this.ctx.currentTime
    const param = this.monitor.delayTime
    const current = param.value
    param.cancelScheduledValues(now)
    param.setValueAtTime(current, now)
    param.linearRampToValueAtTime(delay, now + 0.5)
    const last = this.blocks.at(-1)
    if (last && last.end >= this.duration)
      this.sources.get(last)?.[0].stop(this.started + this.duration - this.offset + delay)
  }
  adopt(revision: number) {
    this.scheduledRevision = revision
    this.outputLead = this.latency
  }
  forgetPlayback() {
    this.recovery = null
    savePlayback(null)
  }
  remember(flush = false) {
    // Keep the previous checkpoint throughout fetching and decoding, even if
    // a second reload interrupts the first one.
    if (!this.recording || !this.duration) return
    const time = this.position()
    creditCheckpoint(time, flush)
    listening.checkpoint(time, flush)
    if (this.inParty) return
    savePlayback({
      id: this.recording,
      duration: this.duration,
      time,
      playing: this.wanted && this.played,
      played: this.played,
    })
  }
  context() {
    if (!this.ctx) {
      this.ctx = new AudioContext({ latencyHint: 'interactive' })
      this.devices.setup(this.ctx)
    }
    return this.ctx
  }
  unlock() {
    const ctx = this.context()
    if (ctx.state !== 'running') void ctx.resume().catch(() => {})
  }
  position() {
    if (!this.running || !this.ctx) return this.offset
    return Math.min(
      this.bufferedUntil,
      this.offset + Math.max(0, this.ctx.currentTime - this.started),
    )
  }
  stop(flush = true, keepRefill = false) {
    clearTimeout(this.timer)
    this.transition?.request.abort()
    this.transition = undefined
    this.output = undefined
    this.fadeEnd = 0
    if (!keepRefill) {
      this.pending?.abort()
      this.pending = undefined
    }
    this.offset = this.position()
    stoppedAt(this.offset, flush)
    listening.stop(this.offset, flush)
    const t = this.ctx?.currentTime ?? 0
    if (this.bus) {
      this.bus.gain.cancelScheduledValues(t)
      this.bus.gain.setTargetAtTime(0, t, 0.002)
    }
    for (const join of this.joining.values()) join.abort()
    this.joining.clear()
    for (const nodes of this.sources.values()) {
      for (const src of nodes) {
        src.onended = null
        src.stop(t + 0.015)
      }
    }
    this.sources.clear()
    this.faders = []
    this.bus = null
    this.monitor = undefined
  }
  unload() {
    this.stop()
    this.recording = ''
    this.listenedMs = undefined
    this.tracks = []
    this.opus = undefined
    this.failed.clear()
    this.blocks = []
    this.onBlock = () => {}
    this.wanted = this.played = false
    this.offset = this.duration = 0
    this.scheduledRevision = undefined
  }
  prepareFader(i: number) {
    const opus = this.opus
    if (!opus || !this.running || !this.volume || this.transition || saveData()) return
    if (!karaokeWithLead(opus.active)) return
    // Predict the parts needed just off unity. Keep playing the current
    // mix and fetch only the sections needed for an immediate handover.
    const levels = [...this.mix]
    levels[i] = 99
    this.beginMix(opus, layout(this.tracks.length, levels, null), true)
  }
  private beginMix(opus: OpusPlayback, plan: Layout, preparing = false) {
    const request = new AbortController()
    const change = { plan, request, preparing }
    this.transition = change
    void this.replaceMix(opus, change).catch(() => {
      if (request.signal.aborted) return
      request.abort()
      this.transition = undefined
      if (!change.preparing) this.onPartError(true)
    })
  }
  setLevels(mix: Mix, volume: number, route: PartRoute | null, handoff = 0) {
    this.route = route
    this.volume = volume
    this.mix = mix
    const t = this.ctx?.currentTime ?? 0
    if (this.bus) {
      // Both devices already have scheduled audio. Change the gain at the
      // agreed speaker time, leaving the sample clock running through a handoff.
      if (this.inParty) this.bus.gain.cancelScheduledValues(t)
      this.bus.gain.setTargetAtTime(volume, t + handoff, 0.008)
    }
    if (this.opus) {
      if (!this.running) return
      const plan = layout(this.tracks.length, mix, route)
      const active = this.opus.active
      // On the way back to unity the separate parts can already play the
      // requested levels, even if the Karaoke section is still in transit.
      if (karaokeWithLead(plan) && !active.route && active.slots[0] === 'lead' &&
          active.slots[2] === 'instrumental' &&
          (active.slots[1] === 'backing' || (active.slots[1] && active.slots[3]))) {
        this.setGains(t)
      }
      if (this.transition && sameLayout(this.transition.plan, plan)) {
        this.transition.preparing = false
        return
      }
      this.transition?.request.abort()
      this.transition = undefined
      if (!sameLayout(this.opus.active, plan)) {
        this.beginMix(this.opus, plan)
        return
      }
      this.opus.active = plan
      this.onPartError(false)
    }
    this.tracks.forEach((track, i) => {
      track.cancelUnless((start, end) => this.needs(i, start, end))
      if (!this.needs(i, 0, this.duration) && this.failed.delete(i))
        this.onPartError(this.failed.size > 0)
    })
    this.setGains(t)
    this.joinMissing()
  }
  private setGains(t: number) {
    const { mix, route } = this
    this.faders.forEach((g, i) => {
      if (route && this.faders.length > 1 && routesPart(route, i)) {
        routeVocal(g.gain, route, Math.max(this.started, t), this.position(), mix[i])
      } else {
        g.gain.cancelScheduledValues(t)
        g.gain.setTargetAtTime(this.faders.length === 1 ? 1 : mix[i] / 100, t, 0.008)
      }
    })
  }
  private needs(i: number, start: number, end: number) {
    return this.tracks.length === 1 || needsChannel(this.route, i, this.mix[i], start, end)
  }
  start(room: Room | undefined, now: () => number, main: boolean) {
    this.stop()
    // On a stage refill continue at the next missing sample. Only a new
    // transport command can move the main stage to another position.
    const continuing = main && this.scheduledRevision === room?.track.revision
    const lead = room && !main ? monitorLead : 0
    this.outputLead = this.latency
    const planStart = room && !continuing
      ? partyStart(room.track, now(), this.outputLead + lead, room.phase)
      : undefined
    if (planStart) {
      this.offset = planStart.offset
      if (this.offset >= this.duration) {
        this.onEnd()
        return false
      }
    } else if (this.offset >= this.duration - 0.01) this.offset = 0
    const index = this.blocks.findIndex((b) => b.start <= this.offset && this.offset < b.end)
    const current = this.blocks[index]
    // Starting straight into a solo selected while paused must include its
    // first sample even when nothing in the old mix is audible anymore.
    const plan = this.opus && layout(this.tracks.length, this.mix, this.route)
    const empty =
      this.opus && plan
        ? !sameLayout(this.opus.active, plan)
        : current &&
          this.tracks.some(
            (_, i) => !this.failed.has(i) && this.needs(i, this.offset, current.end),
          ) &&
          !current.channels.some(
            (pieces, i) =>
              pieces.length &&
              pieces[0].from <= this.offset &&
              this.needs(i, this.offset, current.end),
          )
    if (index < 0 || empty) {
      if (this.opus && plan) this.opus.active = plan
      this.blocks = []
      this.onWaiting()
      // During a drag, only request the position the listener settles on.
      this.timer = window.setTimeout(() => this.refill(this.offset, startSeconds), 80)
      return false
    }
    this.blocks = this.blocks.slice(index)
    const ctx = this.context()
    this.bus = ctx.createGain()
    this.bus.gain.value = 0
    this.bus.connect(this.devices.destination)
    this.scheduledRevision = room?.track.revision
    if (room) {
      this.monitor = ctx.createDelay(monitorRange)
      this.monitor.delayTime.value = lead
      this.monitor.connect(this.bus)
    }
    this.started = ctx.currentTime + (planStart?.wait ?? 0.025)
    this.connectMix(this.started, this.offset)
    this.bus.gain.setValueAtTime(0, this.started)
    this.bus.gain.linearRampToValueAtTime(this.volume, this.started + 0.008)
    for (const block of this.blocks) this.schedule(block)
    this.joinMissing()
    startedAt(this.offset)
    listening.start(this.recording, this.offset, this.listenedMs)
    this.fill()
    return true
  }
  private connectMix(when: number, offset: number) {
    const ctx = this.context()
    const route = this.route
    const output = ctx.createGain()
    output.connect(this.monitor ?? this.bus!)
    this.output = output
    this.faders = this.tracks.map((_, i) => {
      const gain = ctx.createGain()
      gain.gain.value = this.tracks.length === 1 ? 1 : this.mix[i] / 100
      gain.connect(output)
      if (route && this.tracks.length > 1 && routesPart(route, i))
        routeVocal(gain.gain, route, when, offset, this.mix[i])
      return gain
    })
    return output
  }
  private async replaceMix(opus: OpusPlayback, change: MixChange) {
    const { plan, request } = change
    const { signal } = request
    const splittingKaraoke = karaokeWithLead(opus.active) && !plan.route && plan.slots[0] === 'lead'
    // Let the old mix refill normally while we prepare the current section
    // and, close to a boundary, its successor. Don't wait for distant audio.
    const ready = new Map<AudioBlock, AudioBlock>()
    for (;;) {
      const position = this.position()
      // Prioritize the section under the finger. Recheck both the playhead
      // and the measured link after decoding before releasing the old mix.
      const needed = this.blocks.filter((block) => {
        const remaining = block.start - position
        if (remaining >= startSeconds || ready.has(block)) return false
        return !splittingKaraoke || !opus.stream.canDeferSection(plan.slots, block.start, remaining)
      })
      if (!needed.length) break
      await Promise.all(
        needed.map(async (block) => {
          const next = await opus.read(block.start, block.end, signal, 0, plan, () => !change.preparing)
          ready.set(block, next)
        }),
      )
      signal.throwIfAborted()
      if (change.preparing) break
    }
    this.transition = undefined
    // A hover or focus alone must never change playback or start refilling
    // individual stems. The decoder cache retains the prepared sections.
    if (change.preparing) return
    this.pending?.abort()
    this.pending = undefined
    clearTimeout(this.timer)
    this.onPartError(false)
    const faderChange = !plan.route && !opus.active.route &&
      plan.slots[0] === 'lead' && opus.active.slots[0] === 'lead' &&
      (karaokeWithLead(plan) || karaokeWithLead(opus.active))
    opus.active = { ...plan, levels: this.mix }
    // Refill the rest on the new layout. Already decoded parts are cached.
    while (!ready.has(this.blocks.at(-1)!)) {
      const block = this.blocks.pop()!
      for (const node of this.sources.get(block)!) {
        node.onended = null
        node.stop()
      }
      this.sources.delete(block)
    }
    this.bufferedUntil = this.blocks.at(-1)!.end
    // Both graphs share the transport clock and master volume. Linear
    // weights preserve the level of material common to both mixes.
    // Match the fader response when switching between a custom vocal
    // level and individual parts. Keep the longer fade for presets.
    const leadTime = faderChange ? 0.006 : 0.015
    const when = Math.max(this.context().currentTime + leadTime, this.started, this.fadeEnd)
    this.fadeEnd = when + (faderChange ? 0.012 : 0.03)
    const old = this.output!
    const output = this.connectMix(when, this.offset + when - this.started)
    output.gain.setValueAtTime(0, when)
    output.gain.linearRampToValueAtTime(1, this.fadeEnd)
    old.gain.setValueAtTime(1, when)
    old.gain.linearRampToValueAtTime(0, this.fadeEnd)
    for (const block of this.blocks) {
      // Keep the original silent clock and its end callback.
      for (const node of this.sources.get(block)!.splice(1)) node.stop(this.fadeEnd)
      const next = ready.get(block)!
      block.channels = next.channels
      block.completeMix = next.completeMix
      block.channels.forEach((pieces, i) => {
        for (const clip of pieces) this.playClip(block, clip, i, false, when)
      })
      this.onBlock({ ...block })
    }
    this.fill()
  }
  private playClip(
    block: AudioBlock,
    clip: Piece,
    i: number,
    late = false,
    earliest = this.started,
  ) {
    const nodes = this.sources.get(block)
    if (!nodes) return
    const ctx = this.context()
    const origin = this.started - this.offset
    const scheduled = Math.max(origin + clip.from, earliest)
    const when = late ? Math.max(scheduled, ctx.currentTime + 0.015) : scheduled
    const start = when - origin
    if (start >= clip.until) return
    const source = ctx.createBufferSource()
    source.buffer = clip.buffer
    if (when > scheduled) {
      const fade = ctx.createGain()
      fade.gain.setValueAtTime(0, when)
      fade.gain.linearRampToValueAtTime(1, when + 0.008)
      source.connect(fade).connect(this.faders[i])
    } else source.connect(this.faders[i])
    source.start(when, Math.max(0, start - clip.start), clip.until - start)
    nodes.push(source)
  }
  private schedule(block: AudioBlock) {
    this.bufferedUntil = block.end
    // A silent clock keeps lyrics, seeks and the end event independent of
    // which channel happens to be audible, even with every fader at zero.
    const clock = this.context().createConstantSource()
    clock.offset.value = 0
    clock.connect(this.bus!)
    this.sources.set(block, [clock])
    clock.onended = () => {
      if (this.blocks[0] !== block) return
      this.blocks.shift()
      if (block.end >= this.duration) return this.onEnd()
      if (this.blocks.length) {
        this.sources.delete(block)
        return
      }
      this.stop(true, true)
      this.offset = block.end
      this.onWaiting()
      if (!this.pending) this.refill(block.end, startSeconds)
    }
    clock.start(this.started + Math.max(0, block.start - this.offset))
    // Let the monitor play the tail before releasing the performance.
    clock.stop(this.started + (block.end - this.offset) + (block.end >= this.duration ? this.monitorTime : 0))
    block.channels.forEach((pieces, i) => {
      // A late join might cover only the tail of a block we just rewound.
      if (pieces.length && pieces[0].from > Math.max(block.start, this.offset))
        pieces.length = 0
      for (const clip of pieces) this.playClip(block, clip, i)
    })
  }
  private missing(i: number) {
    const now = this.position()
    for (const block of this.blocks) {
      if (!this.running && (now < block.start || now >= block.end)) continue
      const from = Math.max(now, block.channels[i].at(-1)?.until ?? block.start)
      if (from < block.end && this.needs(i, from, block.end)) return { block, from }
    }
  }
  // Bring a newly audible channel up to the rolling window independently.
  // Existing stems can keep scheduling even if the new one is slow.
  private joinMissing() {
    if (this.opus) return
    // When paused, only prepare the current block. A suspended paid turn
    // refreshes its play grant on Play before making any more requests.
    if (!this.running && (this.wanted || account())) return
    this.tracks.forEach((track, i) => {
      if (this.joining.has(i) || this.failed.has(i) || !this.missing(i)) return
      const join = new AbortController()
      this.joining.set(i, join)
      void this.joinChannel(track, i, join.signal)
        .catch(() => {
          if (join.signal.aborted) return
          this.failed.add(i)
          this.onPartError(true)
        })
        .finally(() => {
          if (this.joining.get(i) === join) this.joining.delete(i)
        })
    })
  }
  private async joinChannel(track: Stem, i: number, signal: AbortSignal) {
    let first = true
    while (!signal.aborted) {
      const next = this.missing(i)
      if (!next) return
      const { block, from } = next
      // Only wait on a short first slice, even in a four-second block.
      const until = first && this.running && block.end - from > 1.5 ? from + 1 : block.end
      const clip = await track.clip(from, until, signal)
      if (!clip || signal.aborted || !this.blocks.includes(block)) continue
      const piece = { ...clip, from, until }
      block.channels[i].push(piece)
      this.playClip(block, piece, i, true)
      this.onBlock({ ...block })
      if (this.position() < until) first = false
    }
  }
  private fill() {
    if (this.pending || !this.running || this.bufferedUntil >= this.duration) return
    const ahead = this.bufferedUntil - this.position()
    const seconds = this.opus
      ? sectionEnd(this.bufferedUntil, this.duration) - this.bufferedUntil
      : Math.min(4, this.duration - this.bufferedUntil)
    const wait = ahead + seconds - bufferSeconds
    if (wait > 0) {
      this.timer = window.setTimeout(() => this.fill(), Math.ceil(wait * 1000))
      return
    }
    this.refill(this.bufferedUntil, seconds)
  }
  private refill(start: number, seconds: number) {
    const request = new AbortController()
    this.pending = request
    const end = this.opus
      ? sectionEnd(start, this.duration)
      : Math.min(this.duration, start + seconds)
    const active = this.tracks.map((track, i) =>
      this.needs(i, start, end) && !this.joining.has(i) && !this.failed.has(i)
        ? track
        : undefined,
    )
    const load = this.opus
      ? this.opus.read(start, end, request.signal, Math.max(0, start - this.position()))
      : readBlock(active, start, end, request.signal)
    void load
      .then((block) => {
        if (request.signal.aborted) return
        this.pending = undefined
        // An ended event can still be queued when the main thread is busy.
        // Never schedule a late section in the past and skip over its beginning.
        if (this.running && this.position() >= start) {
          this.stop()
          this.blocks = []
          this.offset = start
        }
        this.blocks.push(block)
        this.onBlock(block)
        if (!this.running) this.onReady()
        else {
          this.schedule(block)
          this.joinMissing()
          this.fill()
        }
      })
      .catch(() => {
        if (!request.signal.aborted) this.onError()
      })
  }
}

function lrc(lines: Line[]) {
  return lines
    .map((l) => {
      const n = Math.round(l.start * 100)
      return (
        '[' +
        number(Math.floor(n / 6000)) +
        ':' +
        number(Math.floor(n / 100) % 60) +
        '.' +
        number(n % 100) +
        '] ' +
        l.text
      )
    })
    .join('\n')
}
function parseLrc(src: string, duration: number) {
  const offset = Number(src.match(/\[offset:([+-]?\d+)\]/i)?.[1] ?? 0) / 1000
  const lines: Line[] = []
  for (const raw of src.split(/\r?\n/)) {
    const tags = /\[(\d{1,3}):([0-5]?\d)(?:[.:](\d{1,3}))?\]/g
    const text = raw
      .replace(tags, '')
      .replace(/<\d+:\d+(?:\.\d+)?>/g, '')
      .trim()
    if (!text) continue
    for (const [, m, s, f] of raw.matchAll(tags)) {
      const start = Math.max(0, Number(m) * 60 + Number(s) + Number('0.' + (f ?? 0)) - offset)
      if (start < duration) lines.push({ text, start, end: 0 })
    }
  }
  lines.sort((a, b) => a.start - b.start)
  lines.forEach(
    (l, i) =>
      (l.end = Math.min(duration, Math.max(l.start + 0.1, lines[i + 1]?.start ?? duration))),
  )
  return lines
}

function Editor({
  song,
  drafts,
  onClose,
  onSave,
}: {
  song: Details
  drafts: Map<string, string>
  onClose: () => void
  onSave: (d: Details) => void
}) {
  const [src, updateSrc] = useState(() => drafts.get(song.id) ?? lrc(song.lyrics))
  function setSrc(value: string) {
    drafts.set(song.id, value)
    updateSrc(value)
  }
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const parsed = parseLrc(src, song.duration)
  async function save() {
    setBusy(true)
    try {
      const existing = new Map(
        song.lyrics.map((l) => [l.text + ':' + Math.round(l.start * 100), l]),
      )
      const lyrics = parsed.map(
        (l) => existing.get(l.text + ':' + Math.round(l.start * 100)) ?? l,
      )
      const r = await accountFetch('songs/' + encodeURIComponent(song.id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lyrics }),
      })
      const data = await r.json()
      if (!r.ok) throw new Error(data.error || 'Unable to save lyrics')
      invalidateSongDetails(song.id)
      if (drafts.get(song.id) === src) drafts.delete(song.id)
      onSave(data)
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return (
    <aside className="cp-mix cp-dock-top cp-editor" aria-label={t('Timed lyrics')}>
      <div className="cp-between">
        <h3>
          <FilePenLine size={17} /> {t('Timed lyrics')}
        </h3>
        <button
          className="cp-icon"
          onClick={() => {
            drafts.delete(song.id)
            onClose()
          }}
          disabled={busy}
          aria-label={t('Close lyrics editor')}
        >
          <X />
        </button>
      </div>
      <p>
        {t(
          'Paste LRC text or choose a .lrc file. Start each line with a timestamp like [00:12.50]. Edited lines use line-level timing.',
        )}
      </p>
      <textarea
        aria-label={t('LRC text')}
        autoFocus={matchMedia('(pointer: fine)').matches}
        value={src}
        maxLength={250000}
        disabled={busy}
        onChange={(e) => {
          setSrc(e.target.value)
          setError('')
        }}
        placeholder={t('[00:04.25] First line\n[00:08.90] Second line')}
      />
      <div className="cp-between">
        <label className="cp-file">
          {t('Choose file')}
          <input
            type="file"
            accept=".lrc,.txt"
            disabled={busy}
            onChange={async (e) => {
              const file = e.target.files?.[0]
              if (!file) return
              if (file.size > 250000) return setError('Choose a file smaller than 250 KB.')
              try {
                setSrc(await file.text())
                setError('')
              } catch {
                setError('Could not read this file.')
              }
            }}
          />
        </label>
        <small>{plural(parsed.length, '{count} timed line', '{count} timed lines')}</small>
      </div>
      {error && <p role="alert">{tIfKnown(error)}</p>}
      <button className="cp-save" disabled={busy || !parsed.length} onClick={save}>
        {t(busy ? 'Saving…' : 'Save lyrics')}
      </button>
    </aside>
  )
}

function SwapParts({ onSwap }: { onSwap: () => void }) {
  const [swapped, setSwapped] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  return (
    <button
      type="button"
      className="cp-swap-parts"
      aria-label={t('Swap parts')}
      title={t('Swap parts for this song')}
      onClick={() => {
        onSwap()
        setSwapped(true)
        window.clearTimeout(timer.current)
        timer.current = window.setTimeout(() => setSwapped(false), 1200)
      }}
    >
      {swapped ? (
        <Check size={15} aria-hidden="true" />
      ) : (
        <ArrowLeftRight size={15} aria-hidden="true" />
      )}
      <span role="status">{t(swapped ? 'Swapped' : 'Swap parts')}</span>
    </button>
  )
}

const TURN_PREVIEW_SECONDS = 5
const MIN_COUNT_IN = 2

function TurnCue({
  cue,
  singing,
  players,
  elapsed,
  line,
}: {
  cue: LyricPart
  singing?: number
  players?: string[]
  elapsed: number
  line: Line
}) {
  const { singer, next } = cue
  const waiting = line.start > elapsed
  const soon =
    next && next.start > elapsed && next.start - elapsed <= TURN_PREVIEW_SECONDS && !waiting
  if (!singer && !soon) return null
  return (
    <span className="cp-turn">
      {singer && (
        <span className="cp-turn-label">
          {singing === singer && <Mic2 size={14} aria-hidden="true" />}
          <span>{players?.[singer - 1] ?? t('Part {number}', { number: singer })}</span>
          {!waiting && singing === singer && elapsed < line.end ? ' · ' + t('Your turn') : ''}
        </span>
      )}
      {soon && (
        <Countdown
          nextSinger={next.singer}
          title={
            players?.[next.singer - 1] ??
            (next.singer === singing ? t('Your turn') : t('Part {number}', { number: next.singer }))
          }
          duration={TURN_PREVIEW_SECONDS}
          remaining={next.start - elapsed}
        />
      )}
    </span>
  )
}

function Countdown({
  title,
  duration,
  remaining,
  nextSinger,
  longBreak,
}: {
  title: string
  duration: number
  remaining: number
  nextSinger?: number
  longBreak?: boolean
}) {
  const seconds = Math.ceil(remaining)
  const label = t('{title} in {seconds}s', { title, seconds })
  // Use the audio clock so seeking, pausing and lyric delay also move the pulse.
  // Each tick rises and settles in the first half of the displayed second.
  const pulse =
    longBreak && remaining <= 3 && remaining > 0
      ? Math.sin(Math.PI * Math.min(1, (seconds - remaining) * 2)) ** 2
      : undefined
  // Keep the pill width stable when the remaining time loses a digit.
  const space = (String(Math.ceil(duration)).length - String(seconds).length) / 2
  const icon = nextSinger ? (
    <ArrowRight size={15} aria-hidden="true" />
  ) : (
    <AudioLines size={16} aria-hidden="true" />
  )
  const style = {
    ...progress((100 * (duration - remaining)) / duration),
    '--pulse': pulse,
    '--cue-color': nextSinger ? partColor(nextSinger) : undefined,
  } as CSSProperties
  return (
    <span
      className={nextSinger ? 'cp-turn-next' : 'cp-count'}
      data-pulse={pulse != null || undefined}
      style={style}
    >
      <span className="cp-count-label" style={{ marginInline: space + 'ch' }}>
        {icon}
        <span>{label}</span>
      </span>
      <span className="cp-count-fill" aria-hidden="true" data-label={label}>
        {icon}
      </span>
    </span>
  )
}

const LyricRow = memo(function LyricRow({
  line,
  afterBreak,
  active,
  elapsed,
  onSeek,
  cue,
  singing,
  players,
  countIn,
  vocalStart,
}: {
  line: Line
  afterBreak: boolean
  active: boolean
  elapsed: number
  onSeek?: (t: number) => void
  cue?: LyricPart
  singing?: number
  players?: string[]
  countIn?: { duration: number; longBreak: boolean }
  vocalStart?: number
}) {
  useLanguage()
  cue = cueAt(cue, elapsed)
  // The visible vocals badge already announces this handoff.
  if (cue?.next && cue.next.start === vocalStart) cue = { singer: cue.singer }
  const singer = cue?.singer
  const Row = onSeek ? 'button' : 'div'
  const label =
    singer &&
    (players?.[singer - 1] ??
      (countIn && singer === singing ? t('Your turn') : t('Part {number}', { number: singer })))
  return (
    <Row
      type={onSeek ? 'button' : undefined}
      className={'cp-lyric' + (active ? ' cp-current' : '')}
      data-part={singer}
      data-after-break={afterBreak || undefined}
      style={singer ? ({ '--part': partColor(singer) } as CSSProperties) : undefined}
      aria-current={active ? 'true' : undefined}
      aria-label={!active && !countIn && label ? label + ' · ' + line.text : undefined}
      tabIndex={onSeek ? (active ? 0 : -1) : undefined}
      onClick={onSeek && (() => onSeek(line.start))}
    >
      {countIn ? (
        <Countdown
          title={(label ? label + ' · ' : '') + t('Vocals')}
          duration={countIn.duration}
          remaining={line.start - elapsed}
          longBreak={countIn.longBreak}
        />
      ) : (
        active && cue && (
          <TurnCue cue={cue} singing={singing} players={players} elapsed={elapsed} line={line} />
        )
      )}
      {active && line.words?.length
        ? line.words.map((word, i) => {
            const fill = (100 * (elapsed - word.start)) / Math.max(0.05, word.end - word.start)
            return (
              <span key={i}>
                <span className="cp-word" style={progress(fill)}>
                  {word.text}
                </span>
                {i < line.words!.length - 1 ? ' ' : ''}
              </span>
            )
          })
        : line.text}
    </Row>
  )
})

function focusTime(lines: Line[], i: number, cues?: LyricPart[]) {
  const end = lines[i - 1].end
  const start = lines[i].start
  if (start - end >= MIN_COUNT_IN) return end
  // Keep an imminent handoff visible through short rests, right up to the
  // next lyric. Otherwise hold the previous line for up to 0.4 seconds.
  const next = cues?.[i - 1]?.next
  if (next && next.start - start <= TURN_PREVIEW_SECONDS) return start
  return Math.min(start, end + 0.4)
}

function lyricIndex(lines: Line[], time: number, cues?: LyricPart[]) {
  let lo = 0,
    hi = lines.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (lines[mid].start <= time) lo = mid + 1
    else hi = mid
  }
  if (lo > 0 && lo < lines.length && time >= focusTime(lines, lo, cues)) return lo
  return Math.max(0, lo - 1)
}

// Find the first centered lyric that brings the space above the entry into
// view. Row offsets ignore the track's animated translation between lyrics.
function previewIndex(track: HTMLElement, entry: number) {
  if (entry === 0) return 0
  const row = track.children[entry] as HTMLElement
  const previous = track.children[entry - 1] as HTMLElement
  const gapCenter = (row.offsetTop + previous.offsetTop + previous.offsetHeight) / 2
  const firstCenter = gapCenter - track.parentElement!.clientHeight / 2
  let i = entry
  while (i > 0) {
    const line = track.children[i - 1] as HTMLElement
    if (line.offsetTop + line.offsetHeight / 2 < firstCenter) break
    i--
  }
  return i
}

function Lyrics({
  lines,
  intro,
  time,
  delay,
  onSeek,
  cues,
  index,
  singing,
  players,
}: {
  lines: Line[]
  intro?: ReactNode
  time: number
  delay: number
  onSeek?: (t: number) => void
  cues?: LyricPart[]
  index: number
  singing?: number
  players?: string[]
}) {
  const list = useRef<HTMLDivElement>(null)
  const breaks = useMemo(() => {
    const result = []
    let previousStart = -delay
    for (let i = 0; i < lines.length; i++) {
      const start = lines[i].start
      const gap = start - Math.max(-delay, lines[i - 1]?.end ?? -delay)
      if (gap < MIN_COUNT_IN) continue
      result.push({ i, start, gap, previousStart })
      previousStart = start
    }
    return result
  }, [lines, delay])
  const entry = breaks.find(({ start }) => start > time)
  const [previewStart, setPreviewStart] = useState(0)
  const countIn =
    entry && time >= previewStart
      ? {
          i: entry.i,
          start: entry.start,
          // A singer cue may already be filling on a short screen.
          duration: Math.max(
            entry.start - previewStart,
            cues?.[entry.i - 1]?.next?.start === entry.start ? TURN_PREVIEW_SECONDS : 0,
          ),
          longBreak: entry.gap > 5,
        }
      : undefined
  const seekRef = useRef(onSeek)
  seekRef.current = onSeek
  const [seek] = useState(() => (t: number) => seekRef.current?.(t))
  useLayoutEffect(() => {
    const track = list.current!
    const active = track.children[index] as HTMLElement
    const offset = () => {
      if (entry) {
        // Anchor the fill to song time so seeks and reloads reproduce it.
        // Never start a second countdown before the previous entry.
        const first = previewIndex(track, entry.i)
        const from = first === 0 ? -delay : focusTime(lines, first, cues)
        setPreviewStart(Math.max(entry.previousStart, from))
      }
      const half = active.offsetHeight / 2
      if (index === 0) track.style.setProperty('--first-half', half + 'px')
      return -active.offsetTop - half
    }
    let y = offset()
    track.style.transform = 'translate3d(0,' + y + 'px,0)'
    const observer = new ResizeObserver(() => {
      const next = offset()
      if (next === y) return
      // Reflow can move the active line by many screens late in a song.
      // Snap to its new position, but keep the transition for line changes.
      y = next
      track.style.transition = 'none'
      track.style.transform = 'translate3d(0,' + y + 'px,0)'
      void track.offsetHeight
      track.style.transition = ''
    })
    observer.observe(track)
    observer.observe(track.parentElement!)
    return () => observer.disconnect()
  }, [index, lines, cues, entry, delay])
  return (
    <div className={cues ? 'cp-lyrics cp-by-part' : 'cp-lyrics'} data-players={players?.length}>
      <div className="cp-lines" ref={list}>
        {lines.map((l, i) => (
          <LyricRow
            key={i}
            line={l}
            afterBreak={i > 0 && l.start - lines[i - 1].end >= MIN_COUNT_IN}
            cue={i < index && cues?.[i].handoff ? cueAt(cues[i], l.end) : cues?.[i]}
            singing={singing}
            players={players}
            countIn={i === countIn?.i ? countIn : undefined}
            vocalStart={i === index ? countIn?.start : undefined}
            active={i === index}
            elapsed={i === index || i === countIn?.i ? time : 0}
            onSeek={onSeek && seek}
          />
        ))}
        {index === 0 && intro}
      </div>
    </div>
  )
}

export default function Player(props: PlayerProps) {
  const { song, expanded, playToken, onExpand, onQueue, onLike, hasNext, hasPrev, onNext, party } =
    props
  const id = song?.id
  const { enabled: canSave, savedIds } = usePlaylists()
  const inPlaylist = !!id && savedIds.has(id)
  const [engine] = useState(() => new Transport(party.calibration.devices))
  const [details, setDetails] = useState<Details | null>(null)
  const [introSong, setIntroSong] = useState<string>()
  const pendingLyrics = useRef<AbortController | null>(null)
  const revision = repairVersion(props.repair)
  const revisedParts = props.repair?.previewParts
  const loadedRepair = useRef('')
  const [pendingAudio, setPendingAudio] = useState('')
  const drafts = useRef(new Map<string, string>())
  const [playing, setPlaying] = useState(false)
  const [pitchBlock, setPitchBlock] = useState<AudioBlock>()
  const [load, setLoad] = useState<AudioProgress | null>(null)
  const loading = load !== null
  const [failure, setFailure] = useState('')
  const [warning, setWarning] = useState<MessageKey | ''>('')
  const [retry, setRetry] = useState(0)
  const [catalogPreview, setCatalogPreview] = useState(false)
  const [time, setTime] = useState(0)
  const { room, tvStage } = party
  const presenting = tvStage.presenting && !props.layout
  const track = room?.track
  const main = !!room && room.main === party.self
  useStageSoundCheck(engine, party)
  const [remote, setRemote] = useState(false)
  const [personal, setPersonal] = useState(false)
  const [localMix, setMix] = useState<Mix>(savedMix)
  const [personalMix, setPersonalMix] = useState<Mix>(savedMix)
  const stage = !!room && (main || remote)
  const mix = stage ? room.mix : room ? personalMix : localMix
  const [solo, setSolo] = useState(-1)
  const beforeSolo = useRef<Mix | null>(null)
  const [part, setPart] = useState<PartChoice>(null)
  const [localVolume, setVolume] = useState(() => clamp(read('volume', 80), 0, 100))
  const [personalVolume, setPersonalVolume] = useState(localVolume)
  const volume = main ? Math.round(room.volume * 100) : room ? personal ? personalVolume : 0 : localVolume
  const lastVolume = useRef(volume || 80)
  const [localDelayMs, setLocalDelayMs] = useState(0)
  // The target selector changes what the faders edit. Only the stage
  // renders its lyrics with the shared delay.
  const delay = (main ? party.stageTiming.lyricsMs : localDelayMs) / 1000
  const { dock, onDockChange } = props
  const [feedbackReceipt, setFeedbackReceipt] = useState<MessageKey | ''>('')
  const [ratingSong, setRatingSong] = useState('')
  useEffect(() => {
    if (!feedbackReceipt) return
    const timer = window.setTimeout(() => setFeedbackReceipt(''), 3200)
    return () => clearTimeout(timer)
  }, [feedbackReceipt])
  const [deviceOutlet, setDeviceOutlet] = useState<HTMLElement | null>(null)
  const active = props.queuePanel ? 'queue' : dock
  const queueOpen = !!props.queuePanel
  const queueButton = useRef<HTMLButtonElement>(null)
  const queueTray = useRef<HTMLElement>(null)
  const lastQueueOpen = useRef(false)
  useEffect(() => {
    if (queueOpen) {
      if (queueButton.current?.matches(focusSelector)) {
        queueTray.current?.focus({ preventScroll: true })
      }
    } else if (lastQueueOpen.current && expanded && document.activeElement === document.body) {
      queueButton.current?.focus({ preventScroll: true })
    }
    lastQueueOpen.current = queueOpen
  }, [queueOpen, expanded])
  const editorReturn = useRef<'feedback' | 'mixer'>('feedback')
  const devicesReturn = useRef<'mixer' | null>(null)
  function openDock(next: Dock | null) {
    if (next === 'editor') editorReturn.current = active === 'feedback' ? 'feedback' : 'mixer'
    if (next === 'devices') devicesReturn.current = active === 'mixer' ? 'mixer' : null
    setFeedbackReceipt('')
    onDockChange(active === next ? null : next)
  }
  function closeDock() {
    if (active === 'editor') openDock(editorReturn.current)
    else if (active === 'devices') openDock(devicesReturn.current)
    else openDock(null)
  }
  const restore = useRef<{ id: string; time: number; wanted: boolean; played: boolean } | null>(
    null,
  )
  const [fullscreen, setFullscreen] = useState(false)
  const area = useRef<HTMLDivElement>(null)
  // The bar and the stage share one element. Remember a minimize so the bar
  // can let the stage fall away, and skip that on its first appearance.
  const wasExpanded = useRef(expanded)
  const fromStage = useRef(false)
  if (!song) fromStage.current = false
  else if (wasExpanded.current !== expanded) fromStage.current = !expanded
  wasExpanded.current = expanded
  const idle = useIdleControls(area, expanded && playing && !!id && !presenting)
  const screen = useScreenWakeLock(expanded && (!!id || presenting) && !props.layout)
  const lastPlayToken = useRef(0)
  const lastRetry = useRef(0)
  const propsRef = useRef(props)
  propsRef.current = props

  async function goodFeedback() {
    if (!id || ratingSong === id) return
    setRatingSong(id)
    setFeedbackReceipt('')
    try {
      await rateGood(id)
      if (propsRef.current.song?.id === id && propsRef.current.expanded)
        setFeedbackReceipt('Rating saved')
      propsRef.current.onFeedbackUpdated?.()
    } catch {
      if (propsRef.current.song?.id === id && propsRef.current.expanded)
        setFeedbackReceipt('Could not save rating')
    } finally {
      setRatingSong((pending) => (pending === id ? '' : pending))
    }
  }

  function play() {
    window.dispatchEvent(new Event('pjevo:player-start'))
    engine.wanted = true
    engine.unlock()
    if (!engine.tracks.length || (account() && !activeTurn())) {
      if (account() && !loading) setRetry((n) => n + 1)
      return
    }
    const lease = renewTurn()
    if (lease) {
      const ready = engine.tracks
      void lease
        .then(() => {
          if (engine.tracks === ready && engine.wanted && !engine.running) play()
        })
        .catch((e) => {
          if (engine.tracks !== ready) return
          engine.unload()
          void finishTurn(false)
          setFailure((e as Error).message)
          setPlaying(false)
        })
      return
    }
    if (engine.ctx && engine.ctx.state !== 'running') {
      const ready = engine.tracks
      void tryResume(engine.ctx).then((allowed) => {
        if (engine.tracks !== ready || !engine.wanted || engine.running) return
        if (allowed) play()
        else {
          setWarning('Press play to start audio.')
          engine.wanted = false
          setPlaying(false)
        }
      })
      return
    }
    if (warning === 'Press play to start audio.') setWarning('')
    const current = propsRef.current.party
    const stage = !!current.room && current.room.main === current.self
    if (!engine.start(current.room, current.now, stage)) return
    setPlaying(true)
    if (!engine.played) {
      engine.played = true
      if (id) propsRef.current.onPlayed(id)
    }
    engine.remember()
  }
  function pause(rewind = false) {
    engine.wanted = false
    if (engine.tracks.length) setLoad(null)
    engine.stop()
    if (rewind) engine.offset = 0
    if (engine.recovery) {
      engine.recovery = { ...engine.recovery, time: engine.offset, playing: false }
      savePlayback(engine.recovery)
    }
    engine.remember()
    setTime(engine.position())
    setPlaying(false)
  }
  function toggle() {
    if (failure) {
      if (track && !track.playing) party.transport(true, track.position)
      setRetry((n) => n + 1)
      return
    }
    if (track) {
      // A restored tab may need a gesture to start its own speakers.
      if (track.playing && !engine.running) play()
      else party.transport(!track.playing, track.playing ? engine.speakerTime() : track.position)
      return
    }
    if (engine.wanted) pause()
    else {
      if (warning === 'Press play to start audio.') setWarning('')
      play()
    }
  }
  function seek(t: number) {
    if (track) {
      const end = engine.duration || song?.duration || 0
      party.transport(track.playing, clamp(t, 0, Math.max(0, end - 0.02)))
      return
    }
    if (!engine.duration) return
    setIntroSong(undefined)
    const restart = engine.wanted
    engine.stop(false) // Close the segment without sending a request per scrub event.
    engine.offset = clamp(t, 0, Math.max(0, engine.duration - 0.02))
    setTime(engine.offset)
    if (restart) play()
    engine.remember()
  }
  function previous() {
    if (engine.position() > 3 || !hasPrev) seek(0)
    else propsRef.current.onPrev()
  }
  function adjustVolume(n: number) {
    const value = clamp(n, 0, 100)
    if (value > 0) lastVolume.current = value
    if (main) party.levels(room.mix, value / 100)
    else if (room) {
      setPersonal(value > 0)
      if (value) setPersonalVolume(value)
    } else {
      setVolume(value)
      write('volume', value)
    }
  }
  function adjustLevels(levels: Mix) {
    if (stage) return party.levels(levels, room.volume)
    setPart(null)
    setSolo(-1)
    if (room) {
      setPersonal(true)
      setPersonalMix(levels)
      return
    }
    setMix(levels)
    levels.forEach((v, i) => write('level.' + i, v))
  }
  function setLevel(index: number, value: number) {
    const next: Mix = [...mix]
    next[index] = value
    if (stage) return party.levels(next, room.volume)
    if (route && (routesPart(route, index) || route.choice.mode === 'solo')) setPart(null)
    if (room) return adjustLevels(next)
    // A listener without an independent preference keeps their legacy balance.
    if (index === 1 && engine.tracks.length === 3 && !Number.isFinite(read('level.3', NaN)))
      next[3] = value
    setSolo(-1)
    setMix(next)
    write('level.' + index, value)
    if (index === 1 && engine.tracks.length === 4) write('level.3', next[3])
  }
  function adjustDelay(ms: number) {
    if (stage) return party.adjustStage('lyricsMs', ms)
    setLocalDelayMs(ms)
    write('latency.' + id, ms / 1000)
  }
  function shrink() {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {})
    onExpand(false)
  }
  useEffect(() => {
    // Unlock the context during the initial user gesture, before asynchronous
    // metadata fetches and audio decoding can outlive that activation.
    function unlock() {
      if (engine.ctx?.state === 'running') return
      try {
        engine.unlock()
      } catch {
        /* show any context error on play */
      }
    }
    document.addEventListener('pointerdown', unlock, true)
    document.addEventListener('keydown', unlock, true)
    function lost() {
      engine.unload()
      setLoad(null)
      setPlaying(false)
      setFailure('Playback interrupted. Check your connection and try again.')
    }
    window.addEventListener('pjevo:leaseLost', lost)
    const pauseForReview = () => {
      const current = propsRef.current.party
      if (current.room?.track.playing)
        current.transport(false, engine.speakerTime())
      if (engine.wanted || engine.running) pause()
    }
    window.addEventListener('pjevo:review-start', pauseForReview)
    const checkpoint = () => {
      engine.remember(true)
      listening.retry()
    }
    window.addEventListener('online', listening.retry)
    window.addEventListener('pagehide', checkpoint)
    document.addEventListener('visibilitychange', checkpoint)
    const update = () => setFullscreen(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange', update)
    return () => {
      document.removeEventListener('pointerdown', unlock, true)
      document.removeEventListener('keydown', unlock, true)
      window.removeEventListener('pjevo:leaseLost', lost)
      window.removeEventListener('pjevo:review-start', pauseForReview)
      window.removeEventListener('online', listening.retry)
      window.removeEventListener('pagehide', checkpoint)
      document.removeEventListener('visibilitychange', checkpoint)
      document.removeEventListener('fullscreenchange', update)
      engine.unload()
      engine.devices.close()
      void engine.ctx?.close().catch(() => {})
      engine.ctx = null
    }
  }, [engine])
  const parts = details?.id === id ? details?.singers : undefined
  // A silent controller follows the stage's stem layout, ready for handoff.
  // Editing remote faders never changes an audible personal monitor.
  const followStage = !!room && (main || !personal)
  const route = useMemo(
    () => followStage ? null : partRoute(parts, part),
    [parts, part, followStage],
  )
  const activeMix = useMemo<Mix>(() => {
    if (followStage) return room.mix
    if (route?.choice.mode === 'solo') return [0, 0, 0, 0]
    const levels = room ? personalMix : localMix
    return solo < 0 ? levels : (levels.map((_, i) => (i === solo ? 100 : 0)) as Mix)
  }, [localMix, personalMix, solo, route, followStage, room?.mix])
  useLayoutEffect(() => {
    engine.advance = room ? party.advance : 0
  }, [room?.code, party.advance])
  useEffect(() => {
    const handoff = room?.mainAt
      ? Math.max(0, (room.mainAt - party.now()) / 1000 - engine.latency)
      : 0
    engine.setLevels(activeMix, volume / 100, route, handoff)
  }, [engine, activeMix, volume, route, room?.mainAt])
  useLayoutEffect(() => {
    engine.inParty = !!room
    if (room) {
      engine.forgetPlayback()
      const monitor = party.initialMonitor
      setPersonal(monitor?.enabled ?? false)
      setPersonalMix(monitor?.mix ?? localMix)
      setPersonalVolume(monitor?.volume ?? (localVolume || 80))
    }
    beforeSolo.current = null
    setSolo(party.initialMonitor?.solo ?? -1)
    setPart(null)
  }, [room?.code])
  const monitorRoom = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    // Let the initial restore above commit before saving any local edits.
    if (monitorRoom.current !== room?.code) {
      monitorRoom.current = room?.code
      return
    }
    if (room) party.saveMonitor({ enabled: personal, mix: personalMix, volume: personalVolume, solo })
  }, [room?.code, personal, personalMix, personalVolume, solo])
  useLayoutEffect(() => setRemote(false), [main, room?.code])
  useLayoutEffect(() => {
    party.player.current = {
      read: () => ({
        song: id ?? null,
        // On a running stage the room starts at the audible sample, not the
        // samples the device has already queued for its output hardware.
        position: engine.running
          ? Math.max(0, engine.speakerTime() - (room ? 0 : party.advance / 1000))
          : engine.position(),
        playing: engine.wanted,
        mix: engine.mix, volume: engine.volume,
      }),
      stop: () => pause(),
      interrupted: (next) => {
        const ctx = engine.ctx
        if (engine.running && ctx && ctx.state !== 'running') {
          if (next.main !== party.self && next.track.playing && next.track.revision === track?.revision &&
              Math.abs(positionAt(next.track, party.now(), next.phase) - engine.speakerTime()) > monitorRange) {
            // Drop the frozen follower's old samples before enabling its
            // speakers. Keep its current ticket and the live stage untouched.
            engine.stop()
            setPlaying(false)
            play()
            return false
          }
          const ready = engine.tracks
          void tryResume(ctx).then((allowed) => {
            if (allowed || ctx.state === 'running' || engine.tracks !== ready || !engine.running) return
            // A browser may require a new gesture after locking the phone.
            // Only stop this device's suspended sources, never the room.
            pause()
            setWarning('Press play to start audio.')
          })
        }
        return !!failure
      },
    }
  })
  useEffect(() => {
    propsRef.current.onTimeChange?.(Math.floor(time))
  }, [Math.floor(time), id])
  useEffect(() => {
    propsRef.current.onStatusChange?.(playing)
  }, [playing])
  // Word alignment and part assignments can change without replacing any audio.
  // Never publish stale work over another track, a newer pass or a manual edit.
  function refreshTimeline(snapshot: Song, version?: string, fix?: string) {
    const trackId = snapshot.id
    pendingLyrics.current?.abort()
    const request = new AbortController()
    pendingLyrics.current = request
    const { signal } = request
    void songDetails(snapshot, signal, revision)
      .then((updated) => {
        const current = propsRef.current.song
        if (signal.aborted || current?.id !== trackId || updated.id !== trackId) return
        if (
          version &&
          (current.alignmentVersion !== version || updated.alignmentVersion !== version)
        )
          return
        if (fix) {
          if (repairVersion(propsRef.current.repair) !== fix) return
          loadedRepair.current = fix
        }
        const changeParts = fix && revisedParts
        const changeLyrics = !fix || props.repair?.previewLyrics !== false
        if (changeParts) {
          // Undoing a newly discovered singer also removes part controls.
          // Don't leave part 1 soloed or muted on the single-singer track.
          const parts = updated.singers
          setPart((choice) =>
            parts && parts.count > 1 && parts.segments.some((s) => s.singer === choice?.singer)
              ? choice
              : null,
          )
        }
        const {
          lyrics,
          catalogLyrics,
          alignmentVersion,
          alignmentModel,
          transcriptionModel,
          repairCredit,
          lyricsDraft,
          lyricsStage,
          hasLyrics,
          instrumental,
          credit,
        } = updated
        setDetails((prev) =>
          prev?.id === trackId
            ? {
                ...prev,
                repairCredit,
                ...(changeParts && {
                  singers: updated.singers,
                  vocalVersion: updated.vocalVersion,
                }),
                ...(changeLyrics && {
                  lyrics,
                  catalogLyrics,
                  alignmentVersion,
                  alignmentModel,
                  transcriptionModel,
                  lyricsDraft,
                  lyricsStage,
                  hasLyrics,
                  instrumental,
                  credit,
                }),
              }
            : prev,
        )
        if (changeLyrics && (!version || !catalogLyrics?.length)) setCatalogPreview(false)
      })
      .catch(() => {
        if (!signal.aborted && !version)
          setWarning('Song changed. Reopen this song to refresh.')
      })
    return request
  }
  const editing = dock === 'editor'
  useEffect(() => {
    const version = song?.alignmentVersion
    if (!song || !id || editing || details?.id !== id) return
    const repaired = revision && revision !== loadedRepair.current
    if (repaired && props.repair?.previewAudio) setPendingAudio(id)
    if (repaired && (revisedParts || props.repair?.previewLyrics !== false)) {
      const request = refreshTimeline(song, undefined, revision)
      return () => request.abort()
    }
    if (repaired) loadedRepair.current = revision
    if (!version || details.alignmentVersion === version) return
    const request = refreshTimeline(song, version)
    return () => request.abort()
  }, [id, revision, song?.alignmentVersion, details?.id, details?.alignmentVersion, editing])
  useEffect(() => {
    if (!id) return
    function changed(ev: Event) {
      const updated = (ev as CustomEvent<Details>).detail
      if (updated?.id === id) {
        pendingLyrics.current?.abort()
        setDetails(updated)
        setCatalogPreview(false)
      }
    }
    window.addEventListener('pjevo:lyrics', changed)
    return () => {
      pendingLyrics.current?.abort()
      window.removeEventListener('pjevo:lyrics', changed)
    }
  }, [id])
  useEffect(() => {
    pendingLyrics.current?.abort()
    loadedRepair.current = revision
    setPendingAudio('')
    setDetails(null)
    setCatalogPreview(false)
    setFeedbackReceipt('')
    setFailure('')
    setWarning('')
    const explicit = playToken > 0 && lastPlayToken.current !== playToken
    const showCover =
      explicit &&
      expanded &&
      song?.cover &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    setIntroSong(showCover ? id : undefined)
    const retrying = lastRetry.current !== retry
    lastRetry.current = retry
    const previous = !explicit && restore.current?.id === id ? restore.current : null
    restore.current = null
    if (!room) setSolo(-1)
    setPart(null)
    setPlaying(false)
    setPitchBlock(undefined)
    setLoad(id ? {} : null)
    lastPlayToken.current = playToken
    if (!id || !song) {
      setTime(0)
      return
    }
    setLocalDelayMs(lyricDelayMs(read('latency.' + id, 0)))
    engine.recording = id
    if (!previous && (explicit || engine.recovery?.id !== id)) engine.forgetPlayback()
    engine.wanted = track?.playing ?? previous?.wanted ?? (explicit || retrying || !!engine.recovery?.playing)
    engine.played = previous?.played ?? engine.recovery?.played ?? false
    engine.offset = track
      ? Math.min(positionAt(track, party.now(), room?.phase), Math.max(0, song.duration - 0.02))
      : previous?.time ?? engine.recovery?.time ?? 0
    setTime(engine.offset)
    const controller = new AbortController()
    const { signal } = controller
    engine.onWaiting = () => {
      setTime(engine.position())
      setPlaying(false)
      setLoad({})
      engine.remember()
    }
    engine.onReady = () => {
      setLoad(null)
      if (engine.wanted) play()
    }
    engine.onPartError = (failed) => {
      const message = 'Couldn’t load a part. Mute it and turn it back up to retry.'
      setWarning((prev) => (failed ? message : prev === message ? '' : prev))
    }
    engine.onError = () => {
      if (signal.aborted) return
      // Retry the same performance with its original grant and credit counter.
      restore.current = { id, time: engine.position(), wanted: true, played: engine.played }
      engine.remember()
      engine.unload()
      setLoad(null)
      setPlaying(false)
      setFailure('Playback interrupted. Check your connection and try again.')
    }
    engine.onEnd = () => {
      engine.stop()
      engine.offset = 0
      setTime(0)
      engine.wanted = false
      engine.played = false
      engine.forgetPlayback()
      setPlaying(false)
      const ended = propsRef.current.party.room?.track
      const advance = () => {
        const { party, hasNext, onNext } = propsRef.current
        if (engine.recording !== id || engine.wanted) return
        // Only the stage advances the queue. A follower can reach the last
        // sample slightly earlier, or finish settling its credit later.
        if (ended && !party.room) return
        if (party.room) {
          if (party.room.main !== party.self || ended?.revision !== party.room.track.revision) return
          if (!hasNext) return party.transport(false, 0)
        }
        if (hasNext) onNext()
      }
      if (account()) void finishTurn(true).then(advance)
      else advance()
    }
    async function prepare(snapshot: Song) {
      const trackId = snapshot.id
      const data = await songDetails(snapshot, signal, revision)
      signal.throwIfAborted()
      setDetails(data)
      if (account() && !engine.wanted) {
        setLoad(null)
        return
      }
      const ticket = await beginTurn(
        trackId,
        !explicit && !!(engine.recovery || previous || activeTurn()),
        signal,
        propsRef.current.party.grant,
      )
      signal.throwIfAborted()
      const ctx = engine.context()
      if (engine.wanted && !engine.recovery) engine.unlock()
      let activeFiles: AudioDownload[] = []
      let last: AudioProgress = {}
      function updateProgress() {
        if (signal.aborted) return
        const next = audioProgress(activeFiles)
        if (
          last.percent === next.percent &&
          last.megabytes === next.megabytes &&
          last.preparing === next.preparing
        )
          return
        last = next
        setLoad(next)
      }
      const offset = engine.offset
      function track(url: string, index?: number) {
        const enabled = index === undefined || engine.mix[index] > 0
        const file = { received: 0, total: 0, done: false }
        const stem = new Stem(
          url,
          ticket,
          ctx,
          enabled ? { file, update: updateProgress } : undefined,
        )
        if (url?.endsWith('.mp3'))
          stem.expectedDuration = data.opus ? data.opus.frames / 48_000 : data.duration
        const ready = enabled ? stem.clip(offset, offset + startSeconds, signal) : undefined
        return { file, stem, ready }
      }
      async function synchronized(parts: ReturnType<typeof track>[]) {
        activeFiles = parts.filter((part) => part.ready).map((part) => part.file)
        updateProgress()
        const clips = await Promise.all(parts.map((part) => part.ready))
        const tracks = parts.map((part) => part.stem)
        const durations = tracks.flatMap((track) => track.duration ?? [])
        // With all channels muted, the song's timeline still advances.
        const duration = durations.length ? Math.min(...durations) : data.duration
        if (!(duration > 0) || Math.max(...durations) - duration > 0.2)
          throw new Error('Stems out of sync')
        for (const track of tracks) track.expectedDuration = duration
        const start = clamp(offset, 0, Math.max(0, duration - 0.02))
        const complete = clips.every((c) => c && c.start === 0 && c.buffer.duration >= duration)
        const block = complete
          ? audioBlock(0, duration, clips)
          : audioBlock(start, Math.min(start + startSeconds, duration), clips)
        return { tracks, duration, block }
      }
      const { original, lead, backing, instrumental } = data.audio
      const split = data.vocalSplit
      const separate =
        split?.backing &&
        split.doubles &&
        split.backing !== backing &&
        split.doubles !== backing &&
        split.backing !== split.doubles
      let opus: OpusPlayback | undefined
      let opusFailure: Error | undefined
      let loaded: Awaited<ReturnType<typeof synchronized>> | undefined
      if (data.opus) {
        try {
          const channels = opusChannels(data.opus)
          const paths =
            channels === 4
              ? [lead, split?.backing, instrumental, split?.doubles]
              : channels === 3
                ? [lead, backing, instrumental]
                : [original]
          const player = new OpusPlayback(
            data.opus,
            paths,
            ticket,
            ctx,
            engine.mix,
            engine.route,
          )
          const duration = player.stream.duration
          const start = clamp(offset, 0, Math.max(0, duration - 0.02))
          const block = await player.read(
            start,
            sectionEnd(start, duration),
            signal,
            0,
            player.active,
            () => false,
          )
          opus = player
          loaded = { tracks: player.tracks, duration, block }
        } catch (error) {
          signal.throwIfAborted()
          // Keep the reason if there are no alternate tracks to play.
          opusFailure = error instanceof OpusDecodeError ? error : new Error('Audio unavailable')
        }
      }
      if (!loaded && lead && instrumental && (backing || separate)) {
        // Reuse the lead and instrument tracks if the optional pair fails.
        // Never mix the legacy combined backing with either of its components.
        const vocals = track(lead, 0),
          band = track(instrumental, 2)
        if (separate) {
          try {
            loaded = await synchronized([
              vocals,
              track(split.backing, 1),
              band,
              track(split.doubles, 3),
            ])
          } catch {
            signal.throwIfAborted()
            setWarning('Doubled vocals unavailable. Using combined backing vocals.')
          }
        }
        if (!loaded && backing) {
          try {
            loaded = await synchronized([vocals, track(backing, 1), band])
          } catch {
            signal.throwIfAborted()
            setWarning('Vocal tracks unavailable. Playing the original.')
          }
        }
      }
      if (!loaded && original) loaded = await synchronized([track(original)])
      if (!loaded) throw opusFailure ?? new Error('Recording unavailable')
      signal.throwIfAborted()
      const saved = engine.recovery
      const { duration, tracks, block } = loaded
      if (saved && Math.abs(saved.duration - duration) > 0.2) {
        // A replaced recording no longer shares this timeline.
        engine.offset = 0
        engine.wanted = engine.played = false
      } else if (saved && engine.wanted) {
        const allowed = await tryResume(ctx)
        signal.throwIfAborted()
        if (!allowed && engine.recovery === saved && engine.wanted) {
          engine.wanted = false
          setWarning('Press play to start audio.')
        }
      }
      engine.recovery = null
      engine.listenedMs = data.listenedMs
      engine.opus = opus
      engine.tracks = tracks
      engine.blocks = [block]
      engine.onBlock = setPitchBlock
      setPitchBlock(block)
      engine.duration = duration
      engine.offset = clamp(engine.offset, 0, Math.max(0, duration - 0.02))
      setTime(engine.offset)
      setLoad(null)
      if (engine.wanted) play()
      else engine.remember()
    }
    prepare(song).catch((e) => {
      if (signal.aborted) return
      controller.abort()
      void finishTurn(false)
      engine.unload()
      setLoad(null)
      setPlaying(false)
      setFailure(
        e instanceof Error && (account() || e.message === 'Song details unavailable')
          ? e.message
          : 'Couldn’t load this recording',
      )
    })
    return () => {
      controller.abort()
      engine.unload()
    }
    // playToken handles explicit restarts in a separate effect, without refetching.
  }, [id, retry, engine, props.repairPlay, party.performanceId])
  // Take up a completed background analysis only while paused. Never reload
  // a playing song just because the server finished a new stem.
  const triedVersion = useRef('')
  useEffect(() => {
    const version = song?.vocalVersion
    if (!id || details?.id !== id || editing || loading || playing || engine.wanted) return
    // Let a part-only repair update the existing transport, including while paused.
    if (
      revisedParts &&
      revision &&
      revision !== loadedRepair.current &&
      !props.repair?.previewAudio
    )
      return
    // Keep the current performance intact. Updated stems can replace decoded
    // buffers on pause, or immediately when the singer chooses Try fixed song.
    if (
      pendingAudio !== id &&
      (!version || version === details.vocalVersion || triedVersion.current === version)
    )
      return
    triedVersion.current = version ?? ''
    restore.current = { id, time: engine.position(), wanted: false, played: engine.played }
    setRetry((n) => n + 1)
  }, [song?.vocalVersion, pendingAudio, details, playing, loading, editing, id, engine])
  useEffect(() => {
    if (!id || lastPlayToken.current === playToken) return
    lastPlayToken.current = playToken
    if (!playToken) return
    engine.forgetPlayback()
    if (account() || failure || pendingAudio === id) {
      if (account()) {
        engine.stop()
        void finishTurn(false)
      }
      setRetry((n) => n + 1)
      return
    }
    engine.stop()
    engine.offset = 0
    engine.played = false
    setTime(0)
    play()
  }, [playToken, id])
  useEffect(() => {
    if (!track || !id || track.song !== id || engine.recording !== id) return
    if (!track.playing) {
      pause()
      engine.offset = track.position
      setTime(engine.offset)
      return
    }
    if (engine.running) {
      // Creating a party around a playing song adopts that graph as-is.
      // Subsequent revisions represent an explicit seek, play or pause.
      if (track.revision === 1 && main) {
        engine.adopt(track.revision)
        return
      }
      engine.stop(false)
    }
    if (engine.tracks.length || !engine.wanted) play()
  }, [id, room?.code, track?.revision])
  useEffect(() => {
    if (!track?.playing || !playing || !room) return
    const sync = new StageSync()
    function align() {
      const current = propsRef.current.party
      const state = current.room
      const ctx = engine.ctx
      if (!state || !ctx || !engine.running || ctx.state !== 'running' ||
          state.track.revision !== track?.revision || state.main !== room?.main ||
          engine.duration - engine.position() < 0.6) return
      const now = current.now()
      const elapsed = ctx.currentTime - engine.started
      if (now < state.track.at || elapsed < engine.latency + engine.monitorTime) return
      const phase = engine.offset + elapsed - engine.latency -
        (state.track.position + (now - state.track.at) / 1000)
      const action = sync.measure(phase, state.phase ?? 0, engine.monitorTime, main, now)
      if (!action) return
      if (action.report !== undefined) current.reportPhase(action.report)
      else if (!main && action.delay !== undefined) engine.follow(action.delay)
      else if (!main && action.rejoin) play()
    }
    align()
    const timer = window.setInterval(align, 500)
    document.addEventListener('visibilitychange', align)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', align)
    }
  }, [track?.revision, playing, room?.code, room?.main, party.advance])
  // A paired TV starts as a silent follower. Hand over only once its
  // sources are actually scheduled, or immediately for an idle stage.
  useEffect(() => {
    if (!party.takingStage || !track) return
    if (!track.playing || (playing && id === track.song && engine.running && engine.ctx?.state === 'running'))
      party.stageReady()
  }, [party.takingStage, track?.revision, playing, id])
  // Reloads may restore the party before autoplay is allowed. Keep lyrics
  // and progress following the live stage while waiting for a local gesture.
  useEffect(() => {
    if (!track?.playing || playing || warning !== 'Press play to start audio.') return
    const update = () => {
      const current = propsRef.current.party
      if (current.room) setTime(Math.min(engine.duration, positionAt(track, current.now(), current.room.phase)))
    }
    update()
    const timer = window.setInterval(update, 100)
    return () => clearInterval(timer)
  }, [track?.revision, playing, warning])
  useEffect(() => {
    if (!playing) return
    const checkpoint = window.setInterval(() => engine.remember(), 1000)
    let frame = 0,
      last = 0
    function tick(now: number) {
      if (now - last > (expanded ? 25 : 150)) {
        setTime(engine.inParty ? engine.speakerTime() : engine.position())
        last = now
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => {
      clearInterval(checkpoint)
      cancelAnimationFrame(frame)
    }
  }, [playing, expanded, engine])
  useEffect(() => {
    if (props.layout) return
    if (!expanded || (!id && !presenting)) {
      setFeedbackReceipt('')
      setIntroSong(undefined)
      return
    }
    const before = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    area.current?.focus({ preventScroll: true })
    return () => {
      document.body.style.overflow = before
    }
  }, [expanded, id, props.layout, presenting])
  useMediaControls({
    song: song ?? null,
    hasNext,
    playing,
    time,
    duration: engine.duration || song?.duration || 0,
    position: () => engine.inParty ? engine.speakerTime() : engine.position(),
    seek,
    execute(action) {
      // A phone can receive a system pause as another app takes audio focus.
      if (track && !main && document.hidden && (action === 'pause' || action === 'stop')) return
      switch (action) {
        case 'play':
          if (!engine.wanted) toggle()
          break
        case 'pause':
          if (track) party.transport(false, engine.speakerTime())
          else pause()
          break
        case 'toggle':
          toggle()
          break
        case 'stop':
          if (track) party.transport(false, 0)
          else pause(true)
          break
        case 'previoustrack':
          previous()
          break
        case 'nexttrack':
          if (propsRef.current.hasNext) propsRef.current.onNext()
          break
      }
    },
  })
  useEffect(() => {
    if (!id && !presenting) return
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return
      const el = e.target instanceof Element ? e.target : document.body
      const dialog = document.querySelector(
        '[aria-modal=true]:not(.cp-stage):not(.cp-editor),dialog[open]',
      )
      if (dialog) return
      if (presenting) {
        if (e.key === 'Escape' || e.key === 'BrowserBack') {
          e.preventDefault()
          tvStage.showControls()
        } else if (e.key === 'Enter' && !el.closest('button') && !e.repeat) {
          e.preventDefault()
          void tvStage.fullscreen()
        }
        return
      }
      if (e.key === 'Escape' && expanded) {
        if (active) closeDock()
        else if (!document.fullscreenElement) shrink()
        e.stopPropagation()
        return
      }
      if (el.closest('input,textarea,select,[contenteditable=true],.cp-mix,.cp-queue-tray'))
        return
      if (e.code === 'Space' && !el.closest('button,a') && !e.repeat) toggle()
      else if (expanded && e.key === 'ArrowLeft') seek(engine.position() - 5)
      else if (expanded && e.key === 'ArrowRight') seek(engine.position() + 5)
      else if (expanded && e.key === 'ArrowUp') adjustVolume(volume + 5)
      else if (expanded && e.key === 'ArrowDown') adjustVolume(volume - 5)
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })
  const partCount = parts?.count ?? 0
  const pitches = useVocalPitches(
    details?.id === id ? details : null,
    pitchBlock && pitchBlock.channels.length >= 3 ? pitchBlock : undefined,
  )
  const [savedSetup, setSetup] = useState<PlayerSetup>()
  const setup = useMemo(
    () => savedSetup && resolvePlayers(savedSetup, pitches),
    [savedSetup, pitches],
  )
  const { onAssignments } = props
  useLayoutEffect(() => {
    onAssignments(partCount > 1 ? setup : undefined)
  }, [setup, partCount, onAssignments])
  useLayoutEffect(() => {
    setSetup(id && partCount > 1 ? loadPlayers(id, partCount) : undefined)
  }, [id, partCount])
  function updatePlayers(value: PlayerSetup) {
    setSetup(value)
    if (id) savePlayers(id, value)
  }
  const owners = setup?.enabled ? setup.owners : undefined
  const language = useLanguage()
  const players = useMemo(
    () => (setup?.enabled ? playerLabels(setup.names) : undefined),
    [setup, language],
  )
  const palette = useMemo(
    () =>
      setup?.enabled
        ? (Object.fromEntries(
            setup.colors.map((c, i) => ['--player-' + (i + 1), partColors[c]]),
          ) as CSSProperties)
        : undefined,
    [setup],
  )
  const catalog = details?.catalogLyrics?.length ? details.catalogLyrics : undefined
  const sheet = (catalogPreview ? catalog : undefined) ?? details?.lyrics
  // Catalog music notes mark rests. Keep them intact in the editor and
  // compute count-ins between the surrounding sung lines on either sheet.
  const lines = useMemo(
    () =>
      sheet?.filter(
        ({ text }) =>
          !/^(?:[♩♪♫♬🎵🎶🎼\u{1D100}-\u{1D1FF}][\uFE0E\uFE0F]?\s*)+$/u.test(text.trim()),
      ),
    [sheet],
  )
  const cues = useMemo(() => lines && lyricParts(lines, parts, owners), [lines, parts, owners])
  const enableSound = track?.playing && !playing && warning === 'Press play to start audio.' &&
    (party.takingStage || tvStage.main) && (
      <button type="button" className="btn primary party-tv-sound" autoFocus onClick={() => {
        tvStage.present()
        toggle()
      }}>
        <Play fill="currentColor" /> {t('Enable TV sound')}
      </button>
    )
  function tvView(content: ReactNode) {
    return (
      <div
        className="cp-root cp-stage"
        data-tv-stage
        style={palette}
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        aria-label={t('Karaoke player')}
        ref={area}
        onClick={(event) => {
          if (!(event.target as Element).closest('button')) tvStage.showControls()
        }}
      >
        <AmbientCover src={props.theme.background} />
        {enableSound}
        <div className="cp-body">{content}</div>
      </div>
    )
  }
  if (!song) return presenting ? tvView(
    <div className="cp-empty">
      <Music2 size={48} aria-hidden="true" />
      <h3>{t('Waiting for a song')}</h3>
    </div>,
  ) : null
  const lyrics = lines ?? []
  const index = lyricIndex(lyrics, time - delay, cues)
  const duration = engine.duration || song.duration || 0
  const retryMessage = t(failure ? 'Retry' : playing ? 'Pause' : 'Play')
  const loadLabel = t(load?.preparing ? 'Preparing audio…' : 'Loading audio…')
  const loadValue =
    load?.percent != null
      ? load.percent + '%'
      : load?.megabytes
        ? load.megabytes.toLocaleString(language) + ' MB'
        : ''
  const loadText = loadValue ? loadValue + ' · ' + t('Loading…') : loadLabel
  const failureMessage = failure && tIfKnown(failure)
  const receipt = feedbackReceipt ? t(feedbackReceipt) : expanded && room ? party.error ?? '' : ''
  const controls = (
    <div className="cp-controls">
      <button
        className="cp-icon cp-prev"
        title={t('Previous or restart')}
        aria-label={t('Previous or restart')}
        onClick={previous}
      >
        <SkipBack fill="currentColor" />
      </button>
      <button
        type="button"
        className="cp-play"
        title={loading ? loadText : retryMessage}
        aria-label={loading ? t('Loading audio') : retryMessage}
        onClick={toggle}
        disabled={loading && !engine.tracks.length}
      >
        {loading ? (
          <LoaderCircle className="cp-spin" />
        ) : failure ? (
          <RotateCcw />
        ) : playing ? (
          <Pause fill="currentColor" />
        ) : (
          <Play fill="currentColor" />
        )}
      </button>
      <button
        className="cp-icon"
        title={t('Next song')}
        aria-label={t('Next song')}
        onClick={onNext}
        disabled={!hasNext}
      >
        <SkipForward fill="currentColor" />
      </button>
    </div>
  )
  const blocks = engine.recording === id ? engine.blocks : []
  const buffered = bufferedRanges(blocks, activeMix, route)
    .map(({ start, end }) => {
      const from = (100 * start) / duration + '%'
      const to = (100 * end) / duration + '%'
      return `var(--bar) ${from}, var(--loaded) ${from} ${to}, var(--bar) ${to}`
    })
    .join(', ')
  const seekStyle = {
    ...progress((time / (duration || 1)) * 100),
    '--buffered': buffered || undefined,
  }
  const seekBar = (
    <input
      className="cp-range cp-seek"
      type="range"
      min={0}
      step={0.01}
      max={duration || 1}
      value={time}
      aria-label={t('Seek')}
      aria-valuetext={t('{time} of {duration}', { time: clock(time), duration: clock(duration) })}
      disabled={!engine.duration && !track}
      onChange={(e) => seek(+e.target.value)}
      style={seekStyle}
    />
  )
  const volumeControl = (
    <div className="cp-volume">
      <button
        className="cp-icon"
        onClick={() => adjustVolume(volume ? 0 : lastVolume.current)}
        title={t(volume ? 'Mute' : 'Unmute')}
        aria-label={t(volume ? 'Mute' : 'Unmute')}
      >
        {volume === 0 ? <VolumeX /> : volume < 50 ? <Volume1 /> : <Volume2 />}
      </button>
      <input
        className="cp-range"
        type="range"
        aria-label={t('Volume')}
        value={volume}
        min={0}
        max={100}
        onChange={(e) => adjustVolume(+e.target.value)}
        style={progress(volume)}
      />
    </div>
  )
  const currentPart = parts && parts.count > 1 ? partAt(parts, time) : undefined
  // The heading and the lyric follow the same cue, including the lyric delay.
  // Mixer automation always uses the raw audio clock.
  const labelPart = cues?.length
    ? cueAt(cues[index], time - delay)?.singer
    : currentPart && (owners?.[currentPart - 1] ?? currentPart)
  const artwork = props.theme.image ? (
    <img
      key={props.theme.image.src}
      className="cp-art"
      {...props.theme.image}
      alt=""
      draggable={false}
    />
  ) : (
    <span className="cp-art">
      <Music2 />
    </span>
  )
  const identity = (
    <>
      {artwork}
      <span className="cp-meta" key={song.id}>
        <strong>{song.title}</strong>
        <span>
          {expanded && <PartLabel part={labelPart} players={players} />}
          {expanded && (
            <span role="status" className="cp-feedback-receipt">
              {receipt}
            </span>
          )}
          {!receipt &&
            (failure
              ? failureMessage + ' · ' + t('Retry')
              : loading
                ? loadText
                : warning
                  ? t(warning)
                  : expanded ? <LibraryCredits song={song} artistsOnly /> : song.artist)}
        </span>
      </span>
    </>
  )
  const like = (
    <button
      className="cp-icon cp-like"
      aria-label={t(song.liked ? 'Unlike song' : 'Like song')}
      title={t(song.liked ? 'Unlike' : 'Like')}
      aria-pressed={song.liked}
      onClick={(event) => {
        pop(event)
        onLike(song)
      }}
    >
      <Heart fill={song.liked ? 'currentColor' : 'none'} />
    </button>
  )
  const queue = (
    <button
      className={expanded ? 'cp-icon cp-queue cp-toggle' : 'cp-icon cp-queue'}
      ref={queueButton}
      onClick={queueOpen ? props.onCloseQueue : onQueue}
      aria-expanded={props.queueVisible ?? queueOpen}
      aria-controls={queueOpen ? 'cp-queue-tray' : undefined}
      aria-label={t('Play queue')}
      title={t('Play queue')}
    >
      <ListMusic />
      {expanded && <span>{t('Queue')}</span>}
      {!!props.queueCount && (
        <b aria-hidden="true" className="cp-queue-count" key={props.queueCount}>
          {props.queueCount}
        </b>
      )}
    </button>
  )
  const songInfo = (
    <span className="cp-clock">
      {clock(time)} <i>/</i> {clock(duration)}
    </span>
  )
  if (!expanded && !props.layout)
    return (
      <div
        className="cp-root cp-mini"
        role="region"
        aria-label={t('Now playing')}
        data-from-stage={fromStage.current || undefined}
      >
        {seekBar}
        <div className="cp-track">
          <button
            className="cp-info"
            onClick={() => onExpand(true)}
            title={t('Open karaoke player')}
          >
            {identity}
          </button>
          {like}
        </div>
        <div className="cp-mini-center">
          {controls}
          {songInfo}
        </div>
        <div className="cp-actions">
          {volumeControl}
          <DeviceControls
            engine={engine}
            stage={false}
            open={dock === 'devices'}
            onToggle={() => openDock('devices')}
          />
          {queue}
          <button
            className="cp-pop"
            aria-label={t('Open karaoke player')}
            onClick={() => onExpand(true)}
          >
            <Mic2 />
            <span>{t('Sing')}</span>
            <ChevronUp />
          </button>
        </div>
      </div>
    )
  const roomChannels = details?.opus
    ? opusChannels(details.opus)
    : details?.hasStems ? details.vocalSplit ? 4 : 3 : 0
  const channelCount = engine.tracks.length || (room ? roomChannels : 0)
  const canMix = channelCount >= 3
  const editLyrics = librarian() && details?.id === song.id && (
    <button type="button" className="cp-edit" onClick={() => openDock('editor')}>
      <FilePenLine size={16} aria-hidden="true" />
      {t(lyrics.length ? 'Edit lyrics' : 'Add timed lyrics')}
    </button>
  )
  const visibleChannels = channels.filter(({ index }) => index < channelCount)
  const soloIndex = stage
    ? mix.findIndex((value, i) => value === 100 && mix.every((v, j) => i === j || !v))
    : solo
  function displayLevel(i: number) {
    if (stage) return mix[i]
    if (route && routesPart(route, i))
      return partLevel(route, currentPart === route.choice.singer, mix[i])
    if (route?.choice.mode === 'solo') return 0
    return solo === i ? 100 : solo >= 0 ? 0 : mix[i]
  }
  const levelsPanel = canMix ? (
    <>
      <div className="cp-presets" role="group" aria-label={t('Mix presets')}>
        {(Object.keys(presets) as (keyof typeof presets)[]).map((name) => {
          const { Icon, levels } = presets[name]
          return (
            <button
              key={name}
              type="button"
              aria-label={t(name)}
              title={t(name)}
              onClick={() => adjustLevels(levels)}
              aria-pressed={
                (stage || (!part && solo < 0)) &&
                visibleChannels.every(({ index }) => levels[index] === mix[index])
              }
            >
              <Icon size={19} aria-hidden="true" />
            </button>
          )
        })}
      </div>
      {!stage && part && (
        <button className="cp-part-exit" onClick={() => setPart(null)}>
          {t(part.mode === 'sing' ? 'Singing part {number} · Reset' : 'Solo part {number} · Reset', {
            number: part.singer,
          })}{' '}
          <X size={13} />
        </button>
      )}
      {visibleChannels.map((channel) => {
        const { index: i, name, color, Icon } = channel
        const soloLabel = t('Solo {channel}', { channel: t(name).toLowerCase() })
        return (
          <div
            className={'cp-stem' + (soloIndex >= 0 && soloIndex !== i ? ' cp-dim' : '')}
            key={name}
            style={{ '--stem': color } as CSSProperties}
          >
            <button
              type="button"
              className="cp-isolate"
              title={soloIndex === i ? t('Exit solo') : soloLabel}
              aria-pressed={soloIndex === i}
              aria-label={soloLabel}
              onClick={() => {
                if (stage) {
                  if (soloIndex === i) adjustLevels(beforeSolo.current ?? presets.Karaoke.levels)
                  else {
                    if (soloIndex < 0) beforeSolo.current = mix
                    adjustLevels(mix.map((_, j) => j === i ? 100 : 0) as Mix)
                  }
                  return
                }
                if (room) setPersonal(true)
                setPart(null)
                setSolo(soloIndex === i ? -1 : i)
              }}
            >
              {soloIndex === i ? <Headphones size={17} /> : <Icon size={17} />}
            </button>
            <MixFader
              id={'cp-fader-' + i}
              label={t(name)}
              level={displayLevel(i)}
              onPrepare={i !== 0 && !stage ? () => engine.prepareFader(i) : undefined}
              onChange={(value) => setLevel(i, value)}
            />
          </div>
        )
      })}
    </>
  ) : load ? (
    <div
      className="cp-message cp-loading"
      role="progressbar"
      aria-label={loadLabel}
      aria-valuenow={load.percent}
      aria-valuetext={loadValue || undefined}
      style={load.percent != null ? progress(load.percent) : undefined}
    >
      <div className="cp-between">
        {loadLabel}
        <strong>{loadValue}</strong>
      </div>
      <div className="cp-loading-bar" />
    </div>
  ) : failureMessage && (
    <p className="cp-message">{failureMessage}</p>
  )
  const leadParts = parts && (
    <LeadParts
      key={id}
      parts={parts}
      setup={setup}
      pitches={pitches}
      players={players}
      updatePlayers={updatePlayers}
      time={time}
      duration={duration}
      canMix={canMix && !stage}
      choice={stage ? null : part}
      choose={(value) => {
        if (room && value) setPersonal(true)
        setSolo(-1)
        setPart(value)
      }}
      jump={(t) => seek(Math.max(0, t - 0.2))}
    />
  )
  const lyricDelay = !!lyrics.length && (
    <TimingFader
      id="cp-lyric-delay"
      resetLabel={t(stage ? 'Reset stage lyric delay' : 'Reset delay')}
      left={t('Lyric delay')}
      value={stage ? party.stageTiming.lyricsMs : localDelayMs}
      aria-label={t(stage ? 'Stage lyric delay' : 'Lyric delay')}
      onChange={adjustDelay}
    />
  )
  const timing = (!stage || main) && (catalog || details?.lyricsDraft || (!stage && !!lyrics.length)) && (
    <div className="cp-lyrics-tools">
      {catalog && (
        <div className="cp-compare" role="group" aria-label={t('Compare lyric timing')}>
          <button aria-pressed={!catalogPreview} onClick={() => setCatalogPreview(false)}>
            <AudioLines size={15} aria-hidden="true" />
            {t('Aligned')}
          </button>
          <button aria-pressed={catalogPreview} onClick={() => setCatalogPreview(true)}>
            <Library size={15} aria-hidden="true" />
            {t('Catalog')}
          </button>
        </div>
      )}
      {details?.lyricsDraft && (
        <span style={{ color: 'var(--active)' }}>
          {t('Draft lyrics · Check timing and words')}
        </span>
      )}
      {!stage && lyricDelay}
    </div>
  )
  const mixerPanel = (
    <aside className="cp-mix" aria-label={t('Vocal mix')}>
      <div className="cp-actions">
        <DeviceButton
          onClick={() => {
            engine.context()
            openDock('devices')
          }}
        />
        <button className="cp-icon" aria-label={t('Close mixer')} onClick={closeDock}>
          <ChevronRight />
        </button>
      </div>
      {room && (
        <div className="cp-party-mix">
          {!main && (
            <div className="cp-mix-target" role="group" aria-label={t('Adjust mix for')}>
              <button aria-pressed={!remote} onClick={() => setRemote(false)}>
                <Headphones size={16} /> {t('This device')}
              </button>
              <button aria-pressed={remote} onClick={() => setRemote(true)}>
                <Volume2 size={16} /> {t('Main stage')}
              </button>
            </div>
          )}
          {stage ? (
            <>
              <div className="cp-stem">
                <label htmlFor="cp-fader-stage">
                  {room.volume ? <Volume2 size={17} /> : <VolumeX size={17} />}
                </label>
                <MixFader
                  id="cp-fader-stage"
                  label={t('Stage volume')}
                  level={Math.round(room.volume * 100)}
                  onChange={(value) => party.levels(room.mix, value / 100)}
                />
              </div>
              {lyricDelay}
              <TimingFader
                id="cp-stage-sound"
                resetLabel={t('Reset stage sound timing')}
                left={t('Sound timing')}
                value={party.stageTiming.soundMs}
                aria-label={t('Stage sound timing')}
                onChange={(ms) => party.adjustStage('soundMs', ms)}
              />
            </>
          ) : (
            <div className="cp-personal">
              <button
                role="switch"
                aria-checked={personal}
                onClick={() => setPersonal(!personal)}
              >
                <i /> {t('Personal sound')}
              </button>
              <input
                type="range"
                className="cp-range"
                aria-label={t('Personal volume')}
                value={volume}
                onChange={(e) => adjustVolume(+e.target.value)}
                style={progress(volume)}
              />
            </div>
          )}
          {!main && <SoundCheck key={room.stageOutput} engine={engine} party={party} />}
        </div>
      )}
      {levelsPanel}
      {leadParts}
      {timing}
    </aside>
  )
  const lyricView = failure ? (
    <div className="cp-empty">
      <AlertCircle size={34} />
      <h3>{failureMessage}</h3>
      <button className="cp-edit" onClick={toggle}>
        <RotateCcw size={16} />
        {t('Retry')}
      </button>
    </div>
  ) : details?.id !== song.id ? (
    <div className="cp-empty" aria-busy="true" />
  ) : lyrics.length ? (
    <Lyrics
      lines={lyrics}
      intro={
        introSong === song.id &&
        time < 3 &&
        song.cover &&
        props.theme.background === song.cover && (
          <img
            className="cp-cover-intro"
            src={song.cover}
            alt=""
            draggable={false}
            onAnimationEnd={() => setIntroSong(undefined)}
          />
        )
      }
      time={time - delay}
      delay={delay}
      cues={cues}
      index={index}
      singing={!players && part?.mode === 'sing' ? part.singer : undefined}
      players={players}
      onSeek={presenting ? undefined : (t) => seek(Math.max(0, t + delay - 0.65))}
    />
  ) : (
    <div className="cp-empty">
      {artwork}
      <h3>{song.title}</h3>
      <p>{presenting ? song.artist : <LibraryCredits song={song} />}</p>
      {details.instrumental || song.instrumental ? (
        <span className="cp-instrumental">
          <Music2 size={15} aria-hidden="true" />
          {t('Instrumental')}
        </span>
      ) : !presenting && active !== 'feedback' && active !== 'editor' && editLyrics}
    </div>
  )
  const panels = (
    <>
      {active === 'account' && <AccountDock close={() => openDock(null)} />}
      {active === 'mixer' && mixerPanel}
      {active === 'playlists' && (
        <aside
          id="cp-playlist-dock"
          className="cp-mix cp-dock-top cp-playlist-dock"
          aria-label={t('Save to playlist')}
        >
          <div className="cp-between">
            <h3>
              <BookmarkPlus size={17} /> {t('Save to playlist')}
            </h3>
            <button
              className="cp-icon"
              aria-label={t('Close playlist picker')}
              onClick={() => openDock(null)}
            >
              <X />
            </button>
          </div>
          <PlaylistPicker song={song} />
        </aside>
      )}
      {active === 'devices' && (
        <aside
          className="cp-mix cp-dock-top cp-device-dock"
          ref={setDeviceOutlet}
          aria-label={t('Audio devices')}
        />
      )}
      {active === 'queue' && (
        <aside
          ref={queueTray}
          tabIndex={-1}
          className="cp-queue-tray"
          id="cp-queue-tray"
          aria-label={t('Play queue')}
        >
          {props.queuePanel}
        </aside>
      )}
      {active === 'feedback' && (
        <aside className="cp-mix cp-dock-top cp-feedback-dock" aria-label={t('Song feedback')}>
          <div className="cp-between">
            <h3>
              <ThumbsDown size={17} />
              {t('Feedback')}
            </h3>
            {editLyrics}
            <button
              className="cp-icon"
              aria-label={t('Close feedback')}
              onClick={() => openDock(null)}
            >
              <X />
            </button>
          </div>
          <Feedback
            astra={props.astra}
            key={song.id}
            song={song}
            getPosition={() => {
              const seconds =
                engine.recording === song.id
                  ? engine.position()
                  : engine.recovery?.id === song.id
                    ? engine.recovery.time
                    : 0
              return Math.min(song.duration, Math.round(seconds * 100) / 100)
            }}
            embedded
            onSubmitted={(receipt) => {
              onDockChange(null)
              setFeedbackReceipt(receipt)
              area.current?.focus({ preventScroll: true })
              props.onFeedbackUpdated?.()
            }}
            repair={props.repair}
            onTryFix={() => {
              props.onTryFix(song)
              // Starting the same song restores its current panel in the URL.
              onDockChange(null)
            }}
            onUpdated={() => {
              invalidateSongDetails(song.id)
              props.onFeedbackUpdated?.()
            }}
          />
        </aside>
      )}
      {active === 'credits' && details && (
        <CreditsDetails key={details.id} details={details} close={() => openDock(null)} />
      )}
      {active === 'editor' && details && (
        <Editor
          key={details.id}
          song={details}
          drafts={drafts.current}
          onClose={() => openDock(editorReturn.current)}
          onSave={(d) => {
            if (d.id === propsRef.current.song?.id) {
              pendingLyrics.current?.abort()
              setDetails(d)
              setCatalogPreview(false)
              if (propsRef.current.dock === 'editor')
                propsRef.current.onDockChange(editorReturn.current)
            }
            props.onLyricsSaved?.(d)
          }}
        />
      )}
    </>
  )
  // Keep the live microphone and its stop control mounted when the mixer closes.
  const devices = (
    <DeviceControls
      engine={engine}
      stage
      outlet={deviceOutlet}
      screen={screen}
      onToggle={closeDock}
    />
  )
  if (props.layout)
    return (
      <div className="cp-root" style={palette} ref={area}>
        {props.layout({
          levels: levelsPanel,
          leadParts,
          timing,
          lyrics: lyricView,
          panel: panels,
          devices: expanded ? devices : (
            <DeviceControls engine={engine} stage={false} open={dock === 'devices'} onToggle={() => openDock('devices')} />
          ),
          transport: controls,
          seek: seekBar,
          clock: songInfo,
          identity,
          receipt,
        })}
      </div>
    )
  if (presenting) return tvView(lyricView)
  return (
    <div
      className="cp-root cp-stage"
      data-idle={idle || undefined}
      style={palette}
      role="dialog"
      aria-modal="true"
      tabIndex={-1}
      aria-label={t('Karaoke player')}
      ref={area}
    >
      <AmbientCover src={props.theme.background} />
      {enableSound}
      <div className="cp-top">
        <div className="cp-track">
          <button
            className="cp-icon cp-close"
            aria-label={t('Minimize player')}
            title={t('Minimize player')}
            onClick={shrink}
          >
            <ChevronDown />
          </button>
          <div className="cp-info">{identity}</div>
          {like}
          {canSave && (
            <button
              className="cp-icon cp-playlist"
              title={t('Save to playlist')}
              aria-label={t('Save to playlist')}
              aria-expanded={active === 'playlists'}
              aria-controls={active === 'playlists' ? 'cp-playlist-dock' : undefined}
              onClick={() => openDock('playlists')}
            >
              {inPlaylist ? <BookmarkCheck /> : <BookmarkPlus />}
              <span>{t(inPlaylist ? 'Saved' : 'Save')}</span>
            </button>
          )}
        </div>
        <div className="cp-actions">
          <PartyControls party={party} />
          <button
            className="cp-icon cp-good"
            title={feedbackReceipt === 'Rating saved' ? receipt : t('Good')}
            aria-label={t('Good')}
            aria-busy={ratingSong === id}
            disabled={ratingSong === id || feedbackReceipt === 'Rating saved'}
            onClick={goodFeedback}
          >
            {ratingSong === id ? (
              <LoaderCircle className="cp-spin" />
            ) : feedbackReceipt === 'Rating saved' ? (
              <Check />
            ) : (
              <ThumbsUp />
            )}
          </button>
          <button
            className="cp-icon cp-feedback"
            title={t('Report a problem')}
            aria-label={t('Report a problem')}
            aria-expanded={active === 'feedback'}
            onClick={() => openDock('feedback')}
          >
            {feedbackReceipt === 'Report sent' ? <Check /> : <ThumbsDown />}
          </button>
          {devices}
          {(document.fullscreenEnabled || tvStage.main) && (
            <button
              className="cp-icon cp-fs"
              aria-label={t('Fullscreen')}
              title={t('Fullscreen')}
              onClick={tvStage.main ? tvStage.present : () =>
                void (
                  fullscreen
                    ? document.exitFullscreen()
                    : document.documentElement.requestFullscreen()
                ).catch(() => {})
              }
            >
              {fullscreen ? <Minimize /> : <Maximize />}
            </button>
          )}
        </div>
      </div>
      <div className="cp-body">
        {lyricView}
        {panels}
      </div>
      <div className="cp-attribution">
        {players && setup && partCount > 1 && (
          <SwapParts key={song.id} onSwap={() => updatePlayers(reverseParts(setup))} />
        )}
        {details && (
          <RecordingCredits
            details={details}
            expanded={active === 'credits'}
            onOpen={() => openDock('credits')}
          />
        )}
      </div>
      <div className="cp-bottom">
        <div className="cp-timeline">
          <span>{clock(time)}</span>
          {seekBar}
          <span>{clock(duration)}</span>
        </div>
        <div className="cp-toolbar">
          <div className="cp-play-options">
            {volumeControl}
            <AccountButton
              stage
              expanded={active === 'account'}
              onToggle={() => openDock('account')}
            />
          </div>
          {controls}
          <div className="cp-audio-options">
            {queue}
            <button
              className="cp-icon cp-toggle"
              title={t('Vocal mixer')}
              aria-label={t('Vocal mixer')}
              aria-pressed={active === 'mixer'}
              onClick={() => openDock('mixer')}
            >
              <SlidersVertical />
              <span>{t('Mix')}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
