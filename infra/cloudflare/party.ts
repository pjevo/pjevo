import { live } from "./accounts.ts"
import { type Actor, type Doc, DB, check, hex, id, ok, valid } from "./state.ts"
import { allowsPlayback, attachPlay, checkPlayCredit, closePerformance, releasePlayer, releaseOrphanedPlays } from "./wallet.ts"

type Device = {
  id: string
  name: string
  session: string
  expires: number
  user: string
  ticket?: string
  dormant?: boolean
  seen: number
  wake?: () => void
}
type Track = {
  song: string | null
  position: number
  playing: boolean
  at: number
  generation: number
  revision: number
}
type Room = {
  code: string
  revision: number
  main: string
  mainAt?: number
  phase?: number
  stageOutput?: string
  stageTiming?: { soundMs?: number; lyricsMs?: number }
  soundCheck?: { from: string; at: number }
  queue: string[]
  queueRevision: number
  mix: number[]
  volume: number
  track: Track
  readonly host: string
  readonly limitId: string
  paid: boolean
  performance: string
  members: Map<string, Device>
}
type TvPair = {
  receiver: string
  session: string
  user: string
  expires: number
  room?: Room
}

const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
const code = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (v) => alphabet[v % 32]).join("")
const secret = () => hex(crypto.getRandomValues(new Uint8Array(16)).buffer)
const idle = 30_000, roomTimeout = 120_000
const fresh = (d: Device) => !d.dormant && d.seen > Date.now() - idle && d.expires > Date.now()
const online = (room: Room) => Array.from(room.members.values()).filter(fresh)
// The host's session still sponsors the party while the phone sleeps.
function hosted(room: Room) {
  for (const device of room.members.values()) if (device.user === room.host && device.expires > Date.now()) return true
  return false
}
function liveRoom(room: Room, now: number) {
  return hosted(room) && Array.from(room.members.values()).some((d) => d.expires > now && d.seen > now - roomTimeout)
}
function checkSeat(room: Room, user: string) {
  // Keep a seat for the paying account to return and end the party.
  const active = online(room)
  const hasHost = user === room.host || active.some((d) => d.user === room.host)
  check(active.length < (hasHost ? 12 : 11), "Party full", 409)
}
const within = (value: number, max: number) => Number.isFinite(value) && value >= 0 && value <= max

function levels({ mix, volume }: Doc) {
  check(Array.isArray(mix) && mix.length === 4 && mix.every((v) => within(v, 100)) && within(volume, 1))
  return { mix, volume }
}
function order({ queue }: Doc): string[] {
  check(Array.isArray(queue) && queue.length <= 1000 && queue.every(valid) && new Set(queue).size === queue.length)
  return queue
}
function timing(song: string | null, { position, playing }: Doc) {
  check(within(position, 86400) && typeof playing === "boolean" && (song || !playing))
  return { position, playing }
}
function setStage(room: Room, main: string) {
  if (main === room.main) return
  room.main = main
  delete room.mainAt
  delete room.stageOutput
  delete room.stageTiming
  delete room.soundCheck
}
function setOutput(room: Room, device: Device, p: Doc) {
  check(p.device === room.main, "The main stage changed", 409)
  check(device.id === room.main, "Only the main stage can register its output", 403)
  check(valid(p.output) && (p.previousOutput === undefined || valid(p.previousOutput)))
  check(Number.isInteger(p.soundMs) && Math.abs(p.soundMs) <= 1500)
  if (room.stageOutput === p.output) return false
  check(room.stageOutput === p.previousOutput, "The stage output changed", 409)
  // The phone may have adjusted timing before the TV's first registration.
  // Switching speakers later always restores that output's own sound setting.
  if (room.stageOutput || room.stageTiming?.soundMs === undefined)
    room.stageTiming = { ...room.stageTiming, soundMs: p.soundMs }
  room.stageOutput = p.output
  delete room.soundCheck
  return true
}
function adjustTiming(room: Room, device: Device, p: Doc) {
  check(p.device === room.main && p.generation === room.track.generation, "The stage or song changed", 409)
  check(p.initialize === undefined || typeof p.initialize === "boolean")
  check(!p.initialize || device.id === room.main, "Only the main stage can initialize timing", 403)
  check(p.soundMs !== undefined || p.lyricsMs !== undefined)
  check(p.lyricsMs === undefined || room.track.song)
  // The TV seeds its saved values after a handoff. A remote edit can
  // arrive first, so initialize only the fields still missing.
  const next = { ...room.stageTiming }
  for (const key of ["soundMs", "lyricsMs"] as const) {
    const ms = p[key]
    if (ms === undefined) continue
    check(Number.isInteger(ms) && Math.abs(ms) <= 1500)
    if (!p.initialize || next[key] === undefined) next[key] = ms
  }
  if (next.soundMs === room.stageTiming?.soundMs && next.lyricsMs === room.stageTiming?.lyricsMs) return false
  if (next.soundMs !== room.stageTiming?.soundMs) delete room.soundCheck
  room.stageTiming = next
  return true
}
function changed(room: Room) {
  room.revision++
  for (const device of room.members.values()) device.wake?.()
}
function rosterChanged(room: Room) {
  const active = online(room)
  if (room.soundCheck && !active.some((d) => d.id === room.soundCheck?.from)) delete room.soundCheck
  if (!active.some((d) => d.id === room.main)) setStage(room, active[0]?.id ?? "")
  changed(room)
}
function reply(
  room: Room, device: Device, now = Date.now(),
  membership?: { token: string; inactive?: boolean; needsTicket?: boolean },
) {
  const { members, performance, host, limitId, paid, ...state } = room
  const devices = online(room).map(({ id, name }) => ({ id, name }))
  return ok({ now, self: device.id, ...membership, room: { ...state, devices, isHost: device.user === host } })
}

// All room changes, including subscriptions, run synchronously in the library
// object. A watch sleeps outside SQLite and never pins a storage transaction.
// Invite codes, device secrets and the device roster do not survive a restart.
export class Parties {
  private rooms = new Map<string, Room>()
  private pairs = new Map<string, TvPair>()
  private sweep?: ReturnType<typeof setTimeout>
  private devices = new Map<string, { room: Room; device: Device }>()
  // Media requests carry only a ticket. This index locates the host's play,
  // never authorizes it. The wallet verifies the session, song and device.
  private tickets = new Map<string, Room>()

  constructor(private db: DB) {
    // SQLite survives restarts but the party controls do not. Release leftover
    // holds now so balances are correct even before the next play attempt.
    db.tx(() => releaseOrphanedPlays(db))
  }

  owner(ticket: string) {
    return this.tickets.get(ticket)?.host
  }
  remember(deviceId: string, ticket: string, paid: boolean) {
    const { device, room } = this.devices.get(deviceId)!
    if (device.ticket !== ticket) {
      if (device.ticket) this.tickets.delete(device.ticket)
      device.ticket = ticket
      this.tickets.set(ticket, room)
    }
    // Keep a settled performance paid even if all streams briefly disconnect.
    if (paid) room.paid = true
  }
  // Checked on each range read, independently of the host's shared hold.
  active(deviceId: string, performance: string) {
    const member = this.devices.get(deviceId)
    return member?.room.performance === performance && fresh(member.device) && hosted(member.room)
  }
  private member(room: Room | undefined, a: Actor, token: string, allowDormant = false) {
    const device = room?.members.get(token)
    check(
      room && device && device.session === a.session.id && device.user === a.user.id &&
        (allowDormant || fresh(device)) && hosted(room),
      "Party unavailable",
      404,
    )
    return device
  }
  grant(a: Actor, song: string, { code, token, generation }: Doc) {
    const room = this.rooms.get(code)
    const device = this.member(room, a, token)
    check(
      room && room.track.song === song && (generation === undefined || room.track.generation === generation),
      "The song changed",
      409,
    )
    return { performance: room.performance, device: device.id, owner: room.host, paid: room.paid }
  }
  matches(deviceId: string, { code, token, generation }: Doc) {
    const room = this.rooms.get(code)
    return room?.members.get(token)?.id === deviceId && hosted(room) &&
      (generation === undefined || room.track.generation === generation)
  }
  disconnect(user: string, session?: string) {
    for (const [key, pair] of this.pairs)
      if (pair.user === user && (session === undefined || pair.session === session)) this.pairs.delete(key)
    for (const room of this.rooms.values()) {
      for (const [token, device] of room.members) {
        if (device.user === user && (session === undefined || device.session === session))
          this.detach(room, token, device)
      }
    }
  }
  private retire(device: Device) {
    if (device.ticket) {
      this.tickets.delete(device.ticket)
      delete device.ticket
    }
    this.devices.delete(device.id)
    device.wake?.()
  }
  private close(room: Room) {
    this.db.tx(() => closePerformance(this.db, room.host, room.performance))
    for (const member of room.members.values()) this.retire(member)
    room.members.clear()
    this.rooms.delete(room.code)
    for (const [key, pair] of this.pairs) if (pair.room === room) this.pairs.delete(key)
    if (!this.rooms.size && !this.pairs.size) {
      clearTimeout(this.sweep)
      this.sweep = undefined
    }
  }
  private detach(room: Room, token: string, device: Device) {
    this.retire(device)
    room.members.delete(token)
    if (!hosted(room)) return this.close(room)
    this.db.tx(() => releasePlayer(this.db, room.host, device.session, device.id))
    rosterChanged(room)
  }
  private prune(room: Room) {
    if (!room.members.size) return
    const now = Date.now()
    if (!liveRoom(room, now)) return this.close(room)
    if (room.soundCheck && room.soundCheck.at + 4500 <= now) delete room.soundCheck
    let updated = false
    for (const [token, device] of room.members) {
      if (device.expires <= now) room.members.delete(token)
      if (device.dormant || fresh(device)) continue
      this.db.tx(() => releasePlayer(this.db, room.host, device.session, device.id))
      this.retire(device)
      device.dormant = true
      updated = true
    }
    if (!updated) return
    // Keep at most 24 sleeping devices in addition to the 12 active seats.
    // Discard the oldest guest credentials first, always retaining a host.
    const sleeping = Array.from(room.members).filter(([, d]) => d.dormant)
    if (sleeping.length > 24) {
      sleeping.sort(([, a], [, b]) =>
        Number(a.user === room.host) - Number(b.user === room.host) || a.seen - b.seen)
      for (const [key] of sleeping.slice(0, -24)) room.members.delete(key)
    }
    rosterChanged(room)
  }
  // No watches may be running during a refresh. Keep the reconnect window
  // alive and retire idle media tickets even if nobody sends another request.
  private scheduleSweep() {
    if (this.sweep || (!this.rooms.size && !this.pairs.size)) return
    this.sweep = setTimeout(() => {
      this.sweep = undefined
      try {
        this.prunePairs(Date.now())
        for (const room of this.rooms.values()) this.prune(room)
      } finally {
        this.scheduleSweep()
      }
    }, idle)
  }
  private prunePairs(now: number) {
    for (const [key, pair] of this.pairs) if (pair.expires <= now) this.pairs.delete(key)
  }
  // Only the public pair ID goes into the QR. Pairing hands the invite code
  // to the original TV session. Joining and changing speakers stay separate.
  private pairTv(a: Actor, p: Doc) {
    const now = Date.now()
    if (p.action === "tvStart") {
      this.prunePairs(now)
      check(this.pairs.size < 256, "Too many TV requests", 429)
      let pairId = secret(), receiver = secret()
      while (this.pairs.has(pairId)) pairId = secret()
      while (receiver === pairId) receiver = secret()
      const expires = Math.min(now + 180_000, a.session.expires)
      this.pairs.set(pairId, { receiver, session: a.session.id, user: a.user.id, expires })
      this.scheduleSweep()
      return ok({ pairId, receiver, now, expires })
    }
    const pair = this.pairs.get(p.pairId)
    check(pair && pair.expires > now && (!pair.room || liveRoom(pair.room, now)), "TV unavailable", 404)
    if (p.action === "tvPair") {
      const room = this.rooms.get(p.code)
      check(!pair.room && room && liveRoom(room, now), "TV unavailable", 404)
      this.member(room, a, p.token, true)
      checkSeat(room, pair.user)
      pair.room = room
      return ok({ ok: true })
    }
    check(pair.session === a.session.id && pair.user === a.user.id && pair.receiver === p.receiver, "TV unavailable", 404)
    if (p.action === "tvCancel") {
      this.pairs.delete(p.pairId)
      return ok({ ok: true })
    }
    return ok({ now, code: pair.room?.code })
  }
  private activate(room: Room, token: string, device: Device, now: number) {
    checkSeat(room, device.user)
    device.seen = now
    delete device.dormant
    room.members.set(token, device)
    this.devices.set(device.id, { room, device })
    rosterChanged(room)
  }
  private ready(song: unknown): string {
    // All published songs are visible. Never propagate a private request as a performance.
    check(valid(song) && this.db.get("song", song)?.status === "ready", "Song unavailable")
    return song
  }
  private enter(a: Actor, p: Doc, room?: Room) {
    const name = typeof p.name === "string" ? p.name.trim() : ""
    check(name && Array.from(name).length <= 40 && !/\p{Cc}/u.test(name))
    const token = secret()
    const device: Device = {
      id: id(), name, user: a.user.id, session: a.session.id, expires: a.session.expires, seen: Date.now(),
    }
    if (!room) {
      for (const other of this.rooms.values()) this.prune(other)
      check(this.rooms.size < 256, "Too many parties", 429)
      let invite = code()
      while (this.rooms.has(invite)) invite = code()
      const song = p.song === null ? null : this.ready(p.song)
      room = {
        code: invite,
        host: a.user.id,
        limitId: id(), // Never put invite codes in persistent throttle buckets.
        paid: false,
        revision: 0,
        main: device.id,
        queue: order(p),
        queueRevision: 1,
        ...levels(p),
        track: { song, ...timing(song, p), at: device.seen, generation: 1, revision: 1 },
        performance: id(),
        members: new Map(),
      }
      if (p.playId !== undefined) room.paid = attachPlay(this.db, a, p.playId, song, room.performance, device.id)
      this.rooms.set(invite, room)
      this.scheduleSweep()
    }
    this.activate(room, token, device, device.seen)
    if (p.action === "create" && p.playId !== undefined) this.remember(device.id, p.playId, room.paid)
    return reply(room, device, device.seen, { token })
  }
  async handle(a: Actor, p: Doc, req: Request) {
    if (p.action === "clock") return ok({ now: Date.now() })
    if (["create", "join", "tvStart", "tvPair"].includes(p.action)) {
      const bucket = "party:" + p.action + ":"
      this.db.throttle(bucket + a.user.id, p.action === "create" || p.action === "tvStart" ? 10 : 30)
      const peer = req.headers.get("X-Pjevo-Client-IP")
      if (peer) this.db.throttle(bucket + peer, 90)
      if (p.action === "create") return this.enter(a, p)
    }
    if (["tvStart", "tvPair", "tvStatus", "tvCancel"].includes(p.action)) return this.pairTv(a, p)
    const room = this.rooms.get(p.code)
    check(room, "Party unavailable", 404)
    this.prune(room)
    check(room.members.size, "Party unavailable", 404)
    if (p.action === "join") return this.enter(a, p, room)
    const device = this.member(room, a, p.token, ["resume", "leave", "end"].includes(p.action))
    // Use one timestamp for both the command and its acknowledgement.
    // Long polls sample the clock after the wait instead.
    const now = Date.now()
    const track = room.track
    if ((p.action === "timing" || p.action === "soundCheck") && p.stageOutput !== undefined) {
      check(valid(p.stageOutput))
      check(p.stageOutput === room.stageOutput, "The stage output changed", 409)
    }
    switch (p.action) {
      case "resume": {
        const inactive = device.dormant
        if (inactive) this.activate(room, p.token, device, now)
        else device.seen = now
        // A lost first response can leave the device online again but its
        // old media ticket retired. Recheck on retries without opening a play.
        const needsTicket = p.playId !== undefined && (
          device.ticket !== p.playId || !track.song || !allowsPlayback(this.db, a, track.song, p.playId, this)
        )
        return reply(room, device, now, { token: p.token, inactive, needsTicket: needsTicket || undefined })
      }
      case "watch": {
        check(Number.isSafeInteger(p.revision) && p.revision >= 0 && p.revision <= room.revision)
        device.seen = now
        if (p.revision === room.revision) {
          device.wake?.()
          let timer: ReturnType<typeof setTimeout>
          const pending = new Promise<void>((wake) => {
            device.wake = wake
            timer = setTimeout(wake, 8000)
          })
          const wake = device.wake!
          req.signal.addEventListener("abort", wake, { once: true })
          await pending
          clearTimeout(timer!)
          req.signal.removeEventListener("abort", wake)
          check(device.wake === wake, "Watch superseded", 409)
          delete device.wake
          live(this.db, a)
          this.prune(room)
          this.member(room, a, p.token)
          // A timeout still renews presence and checks the session. Older
          // clients expect the full queue even when nothing has changed.
          if (p.compact === true && p.revision === room.revision) return ok({ unchanged: true })
        }
        return reply(room, device)
      }
      case "leave":
        this.detach(room, p.token, device)
        return ok()
      case "end":
        check(device.user === room.host, "Only the host can end the party", 403)
        this.close(room)
        return ok()
      case "main":
        check(online(room).some((d) => d.id === p.device))
        setStage(room, p.device)
        room.mainAt = now + 180
        break
      case "soundCheck":
        check(p.cancel === undefined || typeof p.cancel === "boolean")
        if (p.at !== undefined) {
          // A phone finishing a measurement must confirm the same check is still valid.
          check(p.cancel && Number.isSafeInteger(p.at))
          check(room.soundCheck?.at === p.at, "Sound check expired", 409)
        }
        if (p.cancel && !room.soundCheck) {
          device.seen = now
          return reply(room, device, now)
        }
        check(
          p.device === room.main && device.id !== room.main && p.trackRevision === track.revision &&
            track.song && !track.playing,
          "Sound check needs the same paused song and main stage", 409,
        )
        if (p.cancel) {
          check(room.soundCheck?.from === device.id, "Another device is checking sound", 409)
          delete room.soundCheck
        } else {
          check(!room.soundCheck, "Sound check in progress", 409)
          // A check only schedules the tones. Never change the transport or start a play.
          this.db.throttle("party:soundCheck:" + room.limitId, 10)
          room.soundCheck = { from: device.id, at: now + 2800 }
        }
        break
      case "output":
      case "timing": {
        const updated = p.action === "output" ? setOutput(room, device, p) : adjustTiming(room, device, p)
        if (!updated) {
          device.seen = now
          return reply(room, device, now)
        }
        break
      }
      case "mix":
        Object.assign(room, levels(p))
        break
      case "phase":
        check(device.id === room.main, "Only the main stage can report timing", 403)
        check(p.trackRevision === track.revision && track.playing, "The song changed", 409)
        check(Number.isFinite(p.phase) && Math.abs(p.phase) <= 86400)
        room.phase = p.phase
        break
      case "queue":
      case "select": {
        check(p.queueRevision === room.queueRevision, "Queue changed", 409)
        const queue = order(p)
        if (p.action === "select") {
          check(p.trackRevision === track.revision, "The song changed", 409)
          const song = this.ready(p.song)
          this.db.tx(() => {
            closePerformance(this.db, room.host, room.performance)
            checkPlayCredit(this.db, room.host)
          })
          delete room.phase
          // Sound calibration belongs to the stage, lyric delay to the song.
          if (room.stageTiming?.soundMs === undefined) delete room.stageTiming
          else delete room.stageTiming.lyricsMs
          room.paid = false
          room.track = {
            song, position: 0, playing: true, at: now + 350,
            generation: track.generation + 1, revision: track.revision + 1,
          }
          room.performance = id()
        }
        room.queue = queue
        room.queueRevision++
        break
      }
      case "transport": {
        check(p.trackRevision === track.revision, "The song changed", 409)
        check(track.song)
        const values = timing(track.song, p)
        if (p.playing && !room.paid) checkPlayCredit(this.db, room.host, room.performance)
        delete room.phase
        room.track = {
          ...track, ...values, at: now + (p.playing ? 180 : 0), revision: track.revision + 1,
        }
        break
      }
      default:
        check(false)
    }
    if (room.track !== track) delete room.soundCheck
    device.seen = now
    changed(room)
    return reply(room, device, now)
  }
}
