import { useEffect, useRef, useState } from 'react'
import { getStore, saveStore } from './api'
import { accountHeaders, handleStatus, refreshBalance } from './account'
import { activeTurn, adoptPartyTurn, finishTurn } from './creditPlay'
import { t, type MessageKey } from './i18n'
import { PartyClock, queueEdit, type Mix, type Room } from './party'
import type { Action } from './useUpNext'

type Player = {
  read: () => Pick<Room, 'mix' | 'volume'> & Pick<Room['track'], 'song' | 'playing' | 'position'>
  stop: () => void
}
type PartyReply = { now: number; self: string; token: string; room: Room }
type Command = Record<string, unknown> & { action: string }
type Session = {
  room: Room
  self: string
  token: string
  clock: PartyClock
  stop: AbortController
  tail: Promise<void>
  mix?: Pick<Room, 'mix' | 'volume'>
  seek?: { playing: boolean; position: number }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function call(body: Command, clock: PartyClock, signal?: AbortSignal): Promise<PartyReply> {
  const start = performance.now()
  const timeout = AbortSignal.timeout(body.action === 'watch' ? 14000 : 6000)
  const response = await fetch('/api/party', {
    method: 'POST',
    headers: accountHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    keepalive: body.action === 'leave',
  })
  const end = performance.now()
  if (!response.ok) {
    if (response.status !== 402) handleStatus(response.status)
    throw response.status
  }
  const data = await response.json()
  if (body.action !== 'watch' && Number.isFinite(data.now)) clock.sample(start, end, data.now)
  return data
}

function grant(session: Session) {
  return { code: session.room.code, token: session.token, generation: session.room.track.generation }
}

export type Party = ReturnType<typeof useParty>
export function useParty(
  queue: () => string[],
  onJoin: (song: string) => void,
  notify: (message: MessageKey) => void,
) {
  const player = useRef<Player | null>(null)
  const current = useRef<Session | null>(null)
  const [room, setRoom] = useState<Room>()
  const [past, setPast] = useState<string[]>([])
  const [connecting, setConnecting] = useState(false)
  const [advance, setAdvance] = useState(() => {
    const ms = getStore('partyAdvance', 0)
    return Number.isInteger(ms) && Math.abs(ms) <= 500 ? ms : 0
  })
  const [offline, setOffline] = useState(false)
  const [error, setError] = useState<MessageKey>()
  // A brand new performance needs a fresh grant even if the song is the
  // same. Creating a party around a live song keeps its existing graph.
  const [performanceId, reload] = useState(0)

  function publish(s: Session, next: Room) {
    if (s !== current.current || next.revision < s.room.revision) return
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
    s.room = next
    setRoom(s.mix ? { ...next, ...s.mix } : next)
  }
  function leave(expired = false) {
    const s = current.current
    if (!s) return
    s.stop.abort()
    current.current = null
    // The host may have closed the room. Retire our ticket before stopping
    // the graph so it cannot flush more progress against a revoked grant.
    if (!expired) player.current?.stop()
    const finished = finishTurn(false)
    if (expired) player.current?.stop()
    setRoom(undefined)
    setPast([])
    setOffline(false)
    reload((n) => n + 1)
    if (expired) {
      setError('This party has ended. Start or join another party.')
      notify('This party has ended. Start or join another party.')
    }
    void finished.then(async () => {
      if (!expired) await call({ action: 'leave', ...grant(s) }, s.clock).catch(() => {})
      if (s.room.isHost) void refreshBalance()
    })
  }
  async function watch(s: Session) {
    const signal = s.stop.signal
    let missed = 0
    while (!signal.aborted) {
      try {
        const { room } = await call(
          { action: 'watch', ...grant(s), revision: s.room.revision },
          s.clock, signal,
        )
        if (signal.aborted) return
        setOffline(false)
        missed = 0
        if (room.revision > s.room.revision) publish(s, room)
      } catch (e) {
        if (signal.aborted) return
        if (e === 404 || e === 401 || e === 403) return leave(true)
        setOffline(true)
        await sleep(Math.min(4000, 500 * 2 ** missed++))
      }
    }
  }
  async function connect(name: string, code?: string) {
    if (connecting || current.current || !player.current) return
    setConnecting(true)
    setError(undefined)
    const clock = new PartyClock()
    const playId = activeTurn()
    try {
      const result = await call(code
        ? { action: 'join', name, code }
        : { action: 'create', name, ...player.current.read(), queue: queue(), playId }, clock)
      const s: Session = {
        clock, room: result.room, self: result.self, token: result.token,
        stop: new AbortController(), tail: Promise.resolve(),
      }
      if (code) {
        player.current?.stop()
        void finishTurn(false)
        reload((n) => n + 1)
        if (s.room.track.song) onJoin(s.room.track.song)
      } else adoptPartyTurn(playId, grant(s))
      current.current = s
      publish(s, s.room)
      void watch(s)
    } catch (e) {
      setError(e === 404 && code
        ? 'Check the invite code. The party may have ended.'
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
    const exit = () => leave()
    window.addEventListener('pagehide', exit)
    document.addEventListener('visibilitychange', probe)
    return () => {
      clearTimeout(burst)
      clearInterval(interval)
      window.removeEventListener('pagehide', exit)
      document.removeEventListener('visibilitychange', probe)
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
  return {
    player, room, past, self: session?.self, performanceId, connecting, offline, advance,
    adjust(ms: number) {
      setAdvance(ms)
      saveStore('partyAdvance', ms)
    },
    error: error && t(error),
    now: session?.clock.now ?? Date.now,
    grant: session ? grant(session) : undefined,
    create: (name: string) => void connect(name),
    join: (name: string, code: string) => void connect(name, code),
    transfer: (device: string) => send(() => ({ action: 'main', device })),
    leave: () => leave(),
    change, levels, transport, reportPhase,
  }
}
