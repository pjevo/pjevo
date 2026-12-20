import { useEffect, useMemo, useRef, useState } from 'react'
import { getStore, saveStore } from './api'
import { account, refreshBalance } from './account'
import { activeTurn, adoptPartyTurn, finishTurn } from './creditPlay'
import { t, type MessageKey } from './i18n'
import { lyricDelayMs, maxTimingMs, PartyClock, queueEdit, type Mix, type Room, type StageTiming } from './party'
import { forgetParty, partyKey, rememberParty, savedParty, type Monitor, type SavedParty } from './partySession'
import { partyRequest } from './partyRequest'
import { useCalibration } from './useCalibration'
import { smartTv, tvName, useTvStage } from './useTvStage'
import type { Action } from './useUpNext'

type Player = {
  read: () => Pick<Room, 'mix' | 'volume'> & Pick<Room['track'], 'song' | 'playing' | 'position'>
  stop: () => void
  interrupted: (next: Room) => boolean
}
type PartyReply = {
  now: number
  self: string
  token: string
  room: Room
  inactive?: boolean
  needsTicket?: boolean
}
type Command = Record<string, unknown> & { action: string }
type Session = {
  room: Room
  self: string
  saved: SavedParty
  poll?: AbortController
  resuming?: boolean
  leaving?: boolean
  takeStageFrom?: string
  claiming?: boolean
  clock: PartyClock
  stop: AbortController
  tail: Promise<void>
  mix?: Pick<Room, 'mix' | 'volume'>
  timing?: StageTiming
  seek?: { playing: boolean; position: number }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const call = partyRequest<PartyReply>

function tvLink() {
  return location.hash.startsWith('#tv=') ? location.hash.slice(4) : undefined
}

function grant(session: Session) {
  return { code: session.room.code, token: session.saved.token, generation: session.room.track.generation }
}

// Party calibration belongs to the stage's browser, even when both devices
// share an account. Use the ordinary lyric setting until the first adjustment.
function savedStageLyrics(song: string) {
  const ms = getStore<number | null>('stageLyrics.' + song, null)
  if (ms !== null && Number.isInteger(ms) && Math.abs(ms) <= maxTimingMs) return ms
  return lyricDelayMs(getStore('latency.' + song, 0))
}

export type Party = ReturnType<typeof useParty>
export function useParty(
  queue: () => string[],
  onJoin: (song: string) => void,
  notify: (message: MessageKey) => void,
) {
  const player = useRef<Player | null>(null)
  const current = useRef<Session | null>(null)
  // The phone's camera usually opens a new tab. Defer the ordinary tab
  // takeover so scanning a TV never silences the phone's live performance.
  const [pairId, setPairId] = useState(tvLink)
  useEffect(() => {
    function scan() {
      const pair = tvLink()
      if (pair === undefined) return
      history.replaceState(history.state, '', location.pathname + location.search)
      setPairId(pair)
    }
    scan()
    window.addEventListener('hashchange', scan)
    return () => window.removeEventListener('hashchange', scan)
  }, [])
  // A new invitation takes precedence over a previously joined party.
  const [pending, setPending] = useState(() =>
    location.hash.startsWith('#party=') || /^\/(join|tv)\/?$/.test(location.pathname)
      ? undefined
      : savedParty(account()?.session ?? ''),
  )
  // Decide before the first library render. A stored party takes priority
  // on the TV home page, while a direct /tv visit always starts pairing.
  const [tvLaunch, setTvLaunch] = useState(() =>
    /^\/tv\/?$/.test(location.pathname) ||
    (smartTv && location.pathname === '/' && !location.hash && !pending),
  )
  const [room, setRoom] = useState<Room>()
  const [past, setPast] = useState<string[]>([])
  const [connecting, setConnecting] = useState(false)
  const [inviting, setInviting] = useState(false)
  const [offline, setOffline] = useState(false)
  const [error, setError] = useState<MessageKey>()
  // A brand new performance needs a fresh grant even if the song is the
  // same. Creating a party around a live song keeps its existing graph.
  const [performanceId, reload] = useState(0)

  function publish(s: Session, next: Room) {
    if (s !== current.current || next.revision < s.room.revision) return
    if (s.room.main !== next.main || s.room.track.generation !== next.track.generation)
      s.timing = undefined
    if (s.room.stageOutput && s.room.stageOutput !== next.stageOutput && s.timing)
      delete s.timing.soundMs
    if (s.room.track.generation !== next.track.generation) {
      // The server has already invalidated the old performance. Retire its
      // ticket before unloading can send a stale progress checkpoint.
      void finishTurn(false)
      const previous = s.room.track.song
      if (previous) setPast((items) => [...items.slice(-999), previous])
      reload((n) => n + 1)
    }
    // A clock observation doesn't change the mix. Keep gain ramps and
    // ongoing stem transitions untouched when processing a new snapshot.
    if (next.mix.every((value, i) => value === s.room.mix[i])) next.mix = s.room.mix
    if (s.takeStageFrom !== next.main) s.takeStageFrom = undefined
    s.room = next
    const display = s.mix ? { ...next, ...s.mix } : next
    setRoom(s.timing ? { ...display, stageTiming: { ...next.stageTiming, ...s.timing } } : display)
  }
  function ended() {
    const message = 'This party has ended. Start or join another party.'
    setError(message)
    notify(message)
  }
  function disconnect(s: Session) {
    if (s !== current.current) return
    s.stop.abort()
    current.current = null
    forgetParty(s.saved)
    // The old ticket is no longer valid. Don't flush stale progress.
    void finishTurn(false)
    setRoom(undefined)
    setInviting(false)
    setPast([])
    setOffline(false)
    reload((n) => n + 1)
    if (s.room.isHost) void refreshBalance()
    player.current?.stop()
  }
  async function exit(action: 'leave' | 'end') {
    const s = current.current
    if (!s || s.leaving || connecting) return false
    s.leaving = true
    setConnecting(true)
    s.poll?.abort()
    try {
      await call({ action, ...grant(s) }, s.clock)
    } catch (e) {
      // A missing membership also means there is nothing left to close.
      if (e !== 404 && current.current === s) {
        s.leaving = false
        setError('Party controls could not sync. Try again.')
        void watch(s, true)
        return false
      }
    } finally {
      setConnecting(false)
    }
    setError(undefined)
    disconnect(s)
    return true
  }
  async function watch(s: Session, resume = false) {
    s.poll?.abort()
    s.poll = new AbortController()
    const signal = AbortSignal.any([s.stop.signal, s.poll.signal])
    let missed = 0
    while (!signal.aborted) {
      s.resuming = resume
      const playId = activeTurn()
      try {
        const result = await partyRequest<PartyReply | { unchanged: true }>(resume
          ? { action: 'resume', ...grant(s), playId }
          : { action: 'watch', ...grant(s), revision: s.room.revision, compact: true },
          s.clock, signal,
        )
        if (signal.aborted) return
        setOffline(false)
        missed = 0
        // Desktop and earlier hosted versions always send a full snapshot.
        if ('unchanged' in result) continue
        const next = result.room
        if (resume && next.revision >= s.room.revision &&
            next.track.generation === s.room.track.generation &&
            (result.inactive || (result.needsTicket && playId === activeTurn()) ||
              player.current?.interrupted(next))) {
          // A sleeping device can lose its own media ticket while the TV
          // plays on. Only rebuild that device's graph, never seek the room.
          void finishTurn(false)
          reload((n) => n + 1)
        }
        if (next.revision > s.room.revision) publish(s, next)
        resume = false
      } catch (e) {
        if (signal.aborted) return
        if (e === 404 && !resume) {
          resume = true
          continue
        }
        if (e === 404 || e === 401 || e === 403) {
          disconnect(s)
          return ended()
        }
        setOffline(true)
        s.resuming = false
        resume = true
        await sleep(Math.min(4000, 500 * 2 ** missed++))
      }
    }
  }
  function attach(result: PartyReply, clock: PartyClock, monitor?: Monitor) {
    const saved = {
      code: result.room.code, token: result.token, session: account()?.session ?? '',
      tab: performance.timeOrigin, monitor,
    }
    const s: Session = {
      clock, room: result.room, self: result.self, saved,
      stop: new AbortController(), tail: Promise.resolve(),
    }
    current.current = s
    setTvLaunch(false)
    rememberParty(saved)
    setOffline(false)
    publish(s, s.room)
    void watch(s)
    return s
  }
  useEffect(() => {
    if (!pending || pairId !== undefined) return
    const { code, token, monitor } = pending
    const controller = new AbortController()
    const { signal } = controller
    const clock = new PartyClock()
    const restore = async () => {
      let missed = 0
      while (!signal.aborted) {
        try {
          const result = await call({ action: 'resume', code, token }, clock, signal)
          if (signal.aborted) return
          const s = attach(result, clock, monitor)
          setPending(undefined)
          if (s.room.track.song) onJoin(s.room.track.song)
          return
        } catch (e) {
          if (signal.aborted) return
          if (e === 404 || e === 401 || e === 403) {
            forgetParty(pending)
            cancelRestore()
            return ended()
          }
          setOffline(true)
          await sleep(Math.min(4000, 500 * 2 ** missed++))
        }
      }
    }
    void restore()
    return () => controller.abort()
  }, [pending, pairId])
  function cancelRestore() {
    // Stopping a retry while offline cannot revoke membership. Keep the
    // credential so the host can still end the party on the next visit.
    setPending(undefined)
    setOffline(false)
  }
  async function connect(name: string, code?: string, tv = false) {
    if (pending || connecting || current.current || !player.current) return
    setConnecting(true)
    setError(undefined)
    const clock = new PartyClock()
    const playId = activeTurn()
    try {
      const result = await call(code
        ? { action: 'join', name, code }
        : { action: 'create', name, ...player.current.read(), queue: queue(), playId }, clock)
      const s = attach(result, clock)
      if (tv && s.room.main !== s.self) s.takeStageFrom = s.room.main
      if (code) {
        player.current?.stop()
        void finishTurn(false)
        reload((n) => n + 1)
        if (s.room.track.song) onJoin(s.room.track.song)
      } else {
        // A TV hosting its own party must first be able to share the invite.
        setInviting(true)
        adoptPartyTurn(playId, grant(s))
      }
    } catch (e) {
      setError(e === 404 && code
        ? 'Check the invite code. The party may have ended.'
        : e === 409 && code ? 'This party is full. Try again when a device leaves.'
        : e === 429 ? 'Too many attempts. Try again in a minute.'
        : 'Could not connect to the party. Try again.')
    } finally {
      setConnecting(false)
    }
  }

  useEffect(() => {
    const s = current.current
    if (!s) return
    const probe = () => {
      void call({ action: 'clock' }, s.clock, s.stop.signal).catch(() => {})
    }
    probe()
    const burst = window.setTimeout(probe, 300)
    const interval = window.setInterval(probe, 15000)
    // Navigation, refresh and mobile suspension are not explicit departures.
    // Replace a frozen long poll immediately when the page becomes usable.
    const park = () => s.poll?.abort()
    const claimed = () => {
      const other = savedParty(s.saved.session)
      return other?.token === s.saved.token && other.tab !== s.saved.tab
    }
    const wake = () => {
      if (document.hidden || s.leaving || s !== current.current) return
      if (claimed()) return disconnect(s)
      // The same foreground transition can fire pageshow, visibilitychange
      // and online. Let a pending resume complete unless it was parked.
      if (s.resuming && !s.poll?.signal.aborted) return
      void watch(s, true)
    }
    const shown = (event: PageTransitionEvent) => {
      if (event.persisted) wake()
    }
    const storage = (event: StorageEvent) => {
      if (event.key !== partyKey) return
      const saved = savedParty(s.saved.session)
      if (saved?.token !== s.saved.token || saved.tab !== s.saved.tab) disconnect(s)
    }
    window.addEventListener('pagehide', park)
    window.addEventListener('pageshow', shown)
    window.addEventListener('online', wake)
    window.addEventListener('storage', storage)
    document.addEventListener('visibilitychange', wake)
    return () => {
      clearTimeout(burst)
      clearInterval(interval)
      s.stop.abort()
      window.removeEventListener('pagehide', park)
      window.removeEventListener('pageshow', shown)
      window.removeEventListener('online', wake)
      window.removeEventListener('storage', storage)
      document.removeEventListener('visibilitychange', wake)
    }
  }, [room?.code])

  // Serialize this device's gestures. On a conflict, refresh and reapply
  // queue edits, but never replay a stale transport command on a new song.
  function send(command: (room: Room) => Command | undefined, done?: () => void) {
    const s = current.current
    if (!s) return
    s.tail = s.tail.then(async () => {
      if (current.current !== s) return
      const request = (body: Command) =>
        call({ ...grant(s), ...body }, s.clock, s.stop.signal)
      try {
        for (let attempt = 0; ; attempt++) {
          const body = command(s.room)
          if (!body) return
          try {
            const result = await request(body)
            publish(s, result.room)
            setError(undefined)
            return
          } catch (e) {
            if (e !== 409 || attempt >= 2 || !('queueRevision' in body)) throw e
            const result = await request({ action: 'watch', revision: 0 })
            publish(s, result.room)
          }
        }
      } catch (e) {
        if (s !== current.current) return
        // Auto-advance failed after the stage played its last sample. Leave
        // the next song queued and tell later joiners the stage is idle.
        if (e === 402 && s.room.main === s.self && s.room.track.playing && !player.current?.read().playing) {
          await request({
            action: 'transport', trackRevision: s.room.track.revision, playing: false, position: 0,
          }).then(({ room }) => publish(s, room)).catch(() => {})
          if (s !== current.current) return
        }
        const message = e === 402
          ? 'The party host is out of credits.'
          : 'Party controls could not sync. Try again.'
        if (e === 402 && s.room.isHost) void refreshBalance()
        setError(message)
        notify(message)
      } finally {
        done?.()
      }
    })
  }
  function change(ids: string[], action: Action, id?: string) {
    if (!room || current.current?.room.code !== room.code) return
    const edit = queueEdit(room.queue, ids, action, id)
    send((latest) => {
      const queue = edit(latest.queue)
      const queueRevision = latest.queueRevision
      if (action !== 'play') return { action: 'queue', queue, queueRevision }
      if (room.track.generation !== latest.track.generation) return
      return { action: 'select', song: id, queue, queueRevision, trackRevision: latest.track.revision }
    })
  }
  function levels(mix: Mix, volume: number) {
    const s = current.current
    if (!s) return
    const values = { mix, volume }
    s.mix = values
    publish(s, s.room)
    send(
      () => s.mix === values ? { action: 'mix', ...values } : undefined,
      () => {
        if (s.mix !== values) return
        s.mix = undefined
        publish(s, s.room)
      },
    )
  }
  function adjustStage(field: keyof StageTiming, ms: number) {
    const s = current.current
    if (!room || !s || s.room.main !== room.main || s.room.track.generation !== room.track.generation) return
    const timing = s.timing ??= {}
    timing[field] = ms
    publish(s, s.room)
    // Collapse rapid drags independently. Never resend the other slider's
    // value, which another controller may have changed in the meantime.
    send(
      () => s.timing === timing && timing[field] === ms
        ? { action: 'timing', device: room.main, generation: room.track.generation,
            stageOutput: field === 'soundMs' ? room.stageOutput : undefined, [field]: ms }
        : undefined,
      () => {
        if (s.timing !== timing || timing[field] !== ms) return
        delete timing[field]
        if (!Object.keys(timing).length) s.timing = undefined
        publish(s, s.room)
      },
    )
  }
  function transport(playing: boolean, position: number) {
    const s = current.current
    if (!s || !room) return
    const values = { playing, position }
    s.seek = values
    send((latest) => {
      if (s.seek !== values || room.track.generation !== latest.track.generation) return
      return { action: 'transport', trackRevision: latest.track.revision, ...values }
    })
  }
  // The stage and the requesting phone schedule the test from the same
  // server timestamp. Closing that exact test confirms it is still valid.
  async function soundCheck(at?: number) {
    const s = current.current
    if (!room || !s || s !== session || s.leaving || s.room.main === s.self) throw 409
    const result = await call({
      action: 'soundCheck', ...grant(s), device: room.main, trackRevision: room.track.revision,
      stageOutput: room.stageOutput,
      ...(at === undefined ? {} : { cancel: true, at }),
    }, s.clock, s.stop.signal)
    publish(s, result.room)
    if (s !== current.current || s.leaving || s.room.main !== room.main ||
        s.room.track.revision !== room.track.revision || s.room.stageOutput !== room.stageOutput ||
        s.room.stageTiming?.soundMs !== room.stageTiming?.soundMs) throw 409
    if (at !== undefined) return at
    const check = s.room.soundCheck
    if (!check || check.from !== s.self || check.at !== result.room.soundCheck?.at) throw 409
    return check.at
  }
  // Observations are disposable. A slow or stale one must never delay a
  // transport gesture or override a new stage's clock.
  function reportPhase(phase: number) {
    const s = current.current
    if (!room || !s || s.room.main !== s.self || s.room.track.revision !== room.track.revision) return
    void call({
      action: 'phase', ...grant(s), trackRevision: room.track.revision, phase,
    }, s.clock, s.stop.signal).then(({ room }) => publish(s, room)).catch(() => {})
  }
  const session = current.current
  const membership = session?.saved ?? pending
  const main = !!room && room.main === session?.self
  const tvMain = main &&
    (smartTv || room.devices.some((device) => device.id === room.main && tvName(device.name)))
  const tvStage = useTvStage(tvMain && !inviting, !!session?.takeStageFrom)
  const song = room?.track.song
  const localLyrics = useMemo(() => main && song ? savedStageLyrics(song) : 0,
    [main, song, room?.code, room?.track.generation])
  const calibration = useCalibration(room, main)
  const output = calibration.id
  const registered = !!output && room?.stageOutput === output
  const switching = main && room?.stageOutput && !registered
  const soundMs = switching ? -calibration.advance
    : room?.stageTiming?.soundMs ?? (main ? -calibration.advance : 0)
  const lyricsMs = room?.stageTiming?.lyricsMs ?? localLyrics
  useEffect(() => {
    if (!main || !session || !output) return
    const { main: device, track, stageTiming, stageOutput } = session.room
    // Register the active output independently of the song. The server
    // accepts a replacement only if it still has the expected old output.
    const request = stageOutput !== output ? {
      action: 'output', device, output, previousOutput: stageOutput, soundMs: -calibration.advance,
    } : song && stageTiming?.lyricsMs === undefined ? {
      action: 'timing', device, generation: track.generation, initialize: true, lyricsMs: localLyrics,
    } : undefined
    if (!request) return
    const controller = new AbortController()
    const { signal } = controller
    async function initialize(s: Session, command: Command) {
      for (let attempt = 0; !signal.aborted; attempt++) {
        try {
          const result = await call({ ...grant(s), ...command }, s.clock, signal)
          if (!signal.aborted) publish(s, result.room)
          return
        } catch (e) {
          if (signal.aborted || (typeof e === 'number' && e < 500)) return
          await sleep(Math.min(5000, 500 * 2 ** attempt))
        }
      }
    }
    void initialize(session, request)
    return () => controller.abort()
  }, [session, main, song, room?.track.generation, room?.stageOutput, output])
  useEffect(() => {
    if (main && registered && -soundMs !== calibration.advance) calibration.save(-soundMs)
  }, [main, registered, output, soundMs, calibration.advance])
  useEffect(() => {
    if (main && song && lyricsMs !== savedStageLyrics(song)) saveStore('stageLyrics.' + song, lyricsMs)
  }, [main, song, lyricsMs])
  return {
    player, room, past, self: session?.self, performanceId, connecting, offline, calibration,
    advance: main ? -soundMs : calibration.advance,
    stageTiming: { soundMs, lyricsMs }, adjustStage, soundCheck,
    tvStage, tvLaunch,
    dismissInvite() {
      setTvLaunch(false)
      setInviting(false)
    },
    adjust(ms: number) {
      if (main) return adjustStage('soundMs', -ms)
      calibration.save(ms)
    },
    error: error && t(error),
    clearError: () => setError(undefined),
    now: session?.clock.now ?? Date.now,
    grant: session ? grant(session) : undefined,
    create: (name: string) => void connect(name),
    join: (name: string, code: string) => void connect(name, code),
    joinTv: (code: string) => void connect(t('TV'), code, true),
    pairing: pairId === undefined ? undefined : {
      pairId,
      member: membership && { code: membership.code, token: membership.token },
      close(openControls = false) {
        if (pending) setPending(openControls ? savedParty(pending.session) : undefined)
        setPairId(undefined)
        setError(undefined)
      },
    },
    takingStage: !!session?.takeStageFrom,
    stageReady() {
      if (!session?.takeStageFrom || session.claiming || session !== current.current) return
      const from = session.takeStageFrom
      // Keep fullscreen granted by the sound button while the server is
      // acknowledging the handoff. A render in between must not exit it.
      session.claiming = true
      send(
        (next) => next.main === from ? { action: 'main', device: session.self } : undefined,
        () => {
          session.takeStageFrom = undefined
          session.claiming = false
        },
      )
    },
    transfer: (device: string) => send(() => ({ action: 'main', device })),
    restoring: !!pending, cancelRestore,
    initialMonitor: session?.saved.monitor,
    saveMonitor(monitor: Monitor) {
      if (!session || session !== current.current) return
      session.saved.monitor = monitor
      rememberParty(session.saved)
    },
    leave: () => exit('leave'),
    end: () => exit('end'),
    change, levels, transport, reportPhase,
  }
}
