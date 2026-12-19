import { live } from "./accounts.ts"
import { type Actor, type Doc, DB, check, hex, id, ok, valid } from "./state.ts"
import { attachPlay, closePerformance, releasePlayer, releaseOrphanedPlays } from "./wallet.ts"

type Device = {
  id: string
  name: string
  session: string
  user: string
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
  queue: string[]
  queueRevision: number
  mix: number[]
  volume: number
  track: Track
  performance: string
  members: Map<string, Device>
}

const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
const code = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (v) => alphabet[v % 32]).join("")
const fresh = (device: Device) => device.seen > Date.now() - 30000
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
function reply(room: Room, device: Device, token?: string) {
  const { members, performance, ...state } = room
  const devices = Array.from(members.values(), ({ id, name }) => ({ id, name }))
  return ok({ now: Date.now(), self: device.id, token, room: { ...state, devices } })
}

// All room changes, including subscriptions, run synchronously in the library
// object. A watch sleeps outside SQLite and never pins a storage transaction.
// Invite codes, device secrets and the device roster do not survive a restart.
export class Parties {
  private rooms = new Map<string, Room>()
  private devices = new Map<string, { room: Room; device: Device }>()

  constructor(private db: DB) {
    // SQLite survives restarts but the party controls do not. Release leftover
    // holds now so balances are correct even before the next play attempt.
    db.tx(() => releaseOrphanedPlays(db))
  }

  // Checked on each range read, independently of the account's shared hold.
  active(deviceId: string, performance: string) {
    const member = this.devices.get(deviceId)
    return member?.room.performance === performance && fresh(member.device)
  }
  private member(room: Room | undefined, a: Actor, token: string) {
    const device = room?.members.get(token)
    check(
      device && device.session === a.session.id && device.user === a.user.id && fresh(device),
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
    return { performance: room.performance, device: device.id }
  }
  matches(deviceId: string, { code, token, generation }: Doc) {
    const room = this.rooms.get(code)
    return room?.members.get(token)?.id === deviceId &&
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
  private detach(room: Room, token: string, device: Device) {
    this.db.tx(() => releasePlayer(this.db, device.user, device.session, device.id))
    this.devices.delete(device.id)
    room.members.delete(token)
    device.wake?.()
    if (!room.members.size) this.rooms.delete(room.code)
    else {
      if (device.id === room.main) room.main = room.members.values().next().value!.id
      changed(room)
    }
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
    const device = { id: id(), name, user: a.user.id, session: a.session.id, seen: Date.now() }
    if (!room) {
      for (const other of this.rooms.values()) this.prune(other)
      check(this.rooms.size < 256, "Too many parties", 429)
      let invite = code()
      while (this.rooms.has(invite)) invite = code()
      const song = p.song === null ? null : this.ready(p.song)
      room = {
        code: invite,
        revision: 0,
        main: device.id,
        queue: order(p),
        queueRevision: 1,
        ...levels(p),
        track: { song, ...timing(song, p), at: Date.now(), generation: 1, revision: 1 },
        performance: id(),
        members: new Map(),
      }
      if (p.playId !== undefined) attachPlay(this.db, a, p.playId, song, room.performance, device.id)
      this.rooms.set(invite, room)
    }
    check(room.members.size < 12, "Party full", 409)
    room.members.set(token, device)
    this.devices.set(device.id, { room, device })
    changed(room)
    return reply(room, device, token)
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
    device.seen = Date.now()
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
        room.mainAt = Date.now() + 180
        break
      case "mix":
        Object.assign(room, levels(p))
        break
      case "queue":
      case "select": {
        check(p.queueRevision === room.queueRevision, "Queue changed", 409)
        const queue = order(p)
        if (p.action === "select") {
          check(p.trackRevision === track.revision, "The song changed", 409)
          const song = this.ready(p.song)
          this.db.tx(() => {
            const owners = new Set(Array.from(room.members.values(), (device) => device.user))
            for (const user of owners) closePerformance(this.db, user, room.performance)
          })
          room.track = {
            song, position: 0, playing: true, at: Date.now() + 350,
            generation: track.generation + 1, revision: track.revision + 1,
          }
          room.performance = id()
        }
        room.queue = queue
        room.queueRevision++
        break
      }
      case "transport":
        check(p.trackRevision === track.revision, "The song changed", 409)
        check(track.song)
        room.track = {
          ...track, ...timing(track.song, p), at: Date.now() + (p.playing ? 180 : 0), revision: track.revision + 1,
        }
        break
      default:
        check(false)
    }
    changed(room)
    return reply(room, device)
  }
}
