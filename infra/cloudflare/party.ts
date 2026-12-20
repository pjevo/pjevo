import { live } from "./accounts.ts"
import { type Actor, type Doc, DB, check, hex, id, ok, valid } from "./state.ts"
import { attachPlay, checkPlayCredit, closePerformance, releasePlayer, releaseOrphanedPlays } from "./wallet.ts"

type Device = {
  id: string
  name: string
  session: string
  expires: number
  user: string
  ticket?: string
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
  queue: string[]
  queueRevision: number
  mix: number[]
  volume: number
  track: Track
  readonly host: string
  paid: boolean
  performance: string
  members: Map<string, Device>
}

const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
const code = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (v) => alphabet[v % 32]).join("")
const fresh = (device: Device) => device.seen > Date.now() - 30000 && device.expires > Date.now()
function hosted(room: Room) {
  for (const device of room.members.values()) if (device.user === room.host && fresh(device)) return true
  return false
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
function changed(room: Room) {
  room.revision++
  for (const device of room.members.values()) device.wake?.()
}
function reply(room: Room, device: Device, now = Date.now(), token?: string) {
  const { members, performance, host, paid, ...state } = room
  const devices = Array.from(members.values(), ({ id, name }) => ({ id, name }))
  return ok({ now, self: device.id, token, room: { ...state, devices, isHost: device.user === host } })
}

// All room changes, including subscriptions, run synchronously in the library
// object. A watch sleeps outside SQLite and never pins a storage transaction.
// Invite codes, device secrets and the device roster do not survive a restart.
export class Parties {
  private rooms = new Map<string, Room>()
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
  private member(room: Room | undefined, a: Actor, token: string) {
    const device = room?.members.get(token)
    check(
      room && device && device.session === a.session.id && device.user === a.user.id && fresh(device) && hosted(room),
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
    for (const room of this.rooms.values()) {
      for (const [token, device] of room.members) {
        if (device.user === user && (session === undefined || device.session === session))
          this.detach(room, token, device)
      }
    }
  }
  private remove(room: Room, token: string, device: Device) {
    if (device.ticket) this.tickets.delete(device.ticket)
    this.devices.delete(device.id)
    room.members.delete(token)
    device.wake?.()
  }
  private detach(room: Room, token: string, device: Device) {
    this.remove(room, token, device)
    if (!hosted(room)) {
      // The speaker can change freely. Permission to spend ends with the
      // last live device belonging to the account that created the party.
      this.db.tx(() => closePerformance(this.db, room.host, room.performance))
      for (const [key, other] of room.members) this.remove(room, key, other)
      this.rooms.delete(room.code)
      return
    }
    this.db.tx(() => releasePlayer(this.db, room.host, device.session, device.id))
    if (device.id === room.main) room.main = room.members.values().next().value!.id
    changed(room)
  }
  private prune(room: Room) {
    for (const [token, device] of room.members)
      if (!fresh(device)) this.detach(room, token, device)
  }
  private ready(song: unknown): string {
    // All published songs are visible. Never propagate a private request as a performance.
    check(valid(song) && this.db.get("song", song)?.status === "ready", "Song unavailable")
    return song
  }
  private enter(a: Actor, p: Doc, room?: Room) {
    const name = typeof p.name === "string" ? p.name.trim() : ""
    check(name && Array.from(name).length <= 40 && !/\p{Cc}/u.test(name))
    const token = hex(crypto.getRandomValues(new Uint8Array(16)).buffer)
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
    }
    check(room.members.size < 12, "Party full", 409)
    room.members.set(token, device)
    this.devices.set(device.id, { room, device })
    changed(room)
    return reply(room, device, device.seen, token)
  }
  async handle(a: Actor, p: Doc, req: Request) {
    if (p.action === "clock") return ok({ now: Date.now() })
    if (p.action === "create" || p.action === "join") {
      const bucket = "party:" + p.action + ":"
      this.db.throttle(bucket + a.user.id, p.action === "create" ? 10 : 30)
      const peer = req.headers.get("X-Pjevo-Client-IP")
      if (peer) this.db.throttle(bucket + peer, 90)
      if (p.action === "create") return this.enter(a, p)
    }
    const room = this.rooms.get(p.code)
    check(room, "Party unavailable", 404)
    this.prune(room)
    check(room.members.size, "Party unavailable", 404)
    if (p.action === "join") return this.enter(a, p, room)
    const device = this.member(room, a, p.token)
    // Use one timestamp for both the command and its acknowledgement.
    // Long polls sample the clock after the wait instead.
    const now = Date.now()
    device.seen = now
    const track = room.track
    switch (p.action) {
      case "watch": {
        check(Number.isSafeInteger(p.revision))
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
          if (device.wake === wake) delete device.wake
          live(this.db, a)
          this.prune(room)
          this.member(room, a, p.token)
        }
        return reply(room, device)
      }
      case "leave":
        this.detach(room, p.token, device)
        return ok()
      case "main":
        check(Array.from(room.members.values()).some((d) => d.id === p.device))
        room.main = p.device
        room.mainAt = now + 180
        break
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
    changed(room)
    return reply(room, device, now)
  }
}
