import type { Parties } from "./party.ts"
import { type Actor, type User, DB, id, valid, check, song, isReviewer } from "./state.ts"

const period = (u: User) => new Date().toISOString().slice(0, 7) + ":" + (u.registered ? 1 : 0)
type Hold = {
  key: string
  user: string
  month: string
  monthly: number
  earned: number
  title: string
  reason: string
}
export function member(db: DB, owner: string) {
  const u = db.get<User>("users", owner)
  check(u, "Session expired", 401)
  if (u.month !== period(u)) {
    u.month = period(u)
    u.monthly = u.registered ? 100 : 5
    entry(db, u, "Monthly credits", "", u.monthly)
    db.put("users", owner, u)
  }
  return u
}
export function entry(db: DB, u: User, reason: string, title: string, amount: number) {
  const key = id()
  db.put("ledger:" + u.id, key, { id: key, at: Date.now(), reason, title, amount })
}
function reserve(db: DB, owner: string, key: string, cost: number, title: string, reason: string) {
  check(!db.get("holds", key), "Already reserved", 409)
  const u = member(db, owner)
  if (isReviewer(db, u)) cost = 0
  check(u.monthly + u.earned >= cost, "Insufficient credits", 402)
  const monthly = Math.min(u.monthly, cost),
    earned = cost - monthly
  u.monthly -= monthly
  u.earned -= earned
  db.put("users", u.id, u)
  if (cost) entry(db, u, reason + " reserved", title, -cost)
  db.put<Hold>("holds", key, { user: u.id, key, month: u.month, monthly, earned, title, reason })
}
// The first hold uses the job ID. Other holds share its prefix and can
// settle independently even after the first requester leaves.
function requestHolds(db: DB, job: string) {
  // Separate primary-key seeks. An OR with GLOB scans every active hold.
  // The range covers exactly the job's ":" prefix (binary text ordering).
  return db.sql
    .exec(
      `SELECT value FROM records WHERE scope='holds' AND key=?
       UNION ALL SELECT value FROM records WHERE scope='holds' AND key>=? AND key<?`,
      job, job + ":", job + ";",
    )
    .toArray()
    .map((row) => JSON.parse(String(row.value)) as Hold)
    .filter((h) => h.reason === "request")
}
export function reserveRequest(db: DB, a: Actor, job: string, title: string, joining = false) {
  if (joining && requestHolds(db, job).some((h) => h.user === a.user.id)) return
  db.throttle("request:" + a.user.id, 30)
  reserve(db, a.user.id, joining ? job + ":" + id() : job, 10, title, "request")
}
export function settleRequest(db: DB, job: string, charge: boolean) {
  for (const h of requestHolds(db, job)) settle(db, h.key, charge)
}
export function releaseRequest(db: DB, job: string, owner: string) {
  for (const h of requestHolds(db, job)) if (h.user === owner) settle(db, h.key, false)
}
// Release duplicate guest funding before transferring earned credits. Keep
// the member's original funding split and the right to cancel the queue entry.
export function releaseDuplicateRequests(db: DB, guest: string, member: string) {
  for (const h of db.all<Hold>("holds")) {
    if (h.reason !== "request" || h.user !== guest) continue
    const job = h.key.split(":")[0]
    const kept = requestHolds(db, job).find((other) => other.user === member)
    if (!kept) continue
    settle(db, h.key, false)
    if (h.key === job) {
      db.del("holds", kept.key)
      db.put("holds", job, { ...kept, key: job })
    }
  }
}
export function settle(db: DB, key: string, charge: boolean) {
  const h = db.get<Hold>("holds", key)
  if (!h) return
  db.del("holds", key)
  if (!db.get("users", h.user)) return
  const u = member(db, h.user)
  const value = h.monthly + h.earned
  if (value) entry(db, u, h.reason + (charge ? " spent" : " released"), h.title, charge ? 0 : value)
  if (!charge) {
    if (u.month === h.month) u.monthly += h.monthly
    u.earned += h.earned
    db.put("users", u.id, u)
  }
}
export function balance(db: DB, a: Actor) {
  const owner = a.user.id,
    play = db.get("active", owner)
  if (play && play.at < Date.now() - 120000) {
    settle(db, play.id, false)
    db.del("active", owner)
  }
  const u = member(db, owner)
  const reserved = db
    .all<Hold>("holds")
    .filter((h) => h.user === owner)
    .reduce((n, h) => n + h.monthly + h.earned, 0)
  const d = new Date()
  return {
    unlimited: a.reviewer,
    available: u.monthly + u.earned,
    monthly: u.monthly,
    earned: u.earned,
    purchased: 0,
    reserved,
    reset: Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1),
    allowance: u.registered ? 100 : 5,
    rewards: u.rewards,
  }
}
export function reward(db: DB, user: string, title: string) {
  if (!db.get("users", user)) return
  const u = member(db, user)
  u.earned += 2
  u.rewards++
  db.put("users", user, u)
  entry(db, u, "Contributor reward", title, 2)
}
// A party performance keeps the host's original hold. Tickets belong to
// individual sessions and are never included in the public party snapshot.
type Ticket = { id: string; session: string; device: string; at: number }
type Active = { id: string; song: string; elapsed: number; at: number } & (
  | { session: string; tickets?: undefined }
  | { performance: string; tickets: Ticket[]; session?: undefined }
)
// Preflight before consuming a queue item. Resuming a performance that
// already holds the last credit is fine, starting a different one isn't.
export function checkPlayCredit(db: DB, owner: string, performance?: string) {
  const turn = db.get<Active>("active", owner)
  if (turn?.tickets && turn.performance === performance) return
  const u = member(db, owner)
  check(isReviewer(db, u) || u.monthly + u.earned > 0, "Insufficient credits", 402)
}

export function attachPlay(db: DB, a: Actor, id: string, song: string | null, performance: string, device: string) {
  const turn = db.get<Active>("active", a.user.id)
  check(
    turn && turn.id === id && turn.session === a.session.id && turn.song === song && turn.at > Date.now() - 120000,
    "Turn expired",
    409,
  )
  const ticket = { id, session: turn.session, device, at: turn.at }
  db.put<Active>("active", a.user.id, { ...turn, session: undefined, performance, tickets: [ticket] })
  return !db.get("holds", turn.id)
}

export function releaseOrphanedPlays(db: DB) {
  for (const row of db.sql
    .exec(`SELECT key,json_extract(value,'$.id') AS id FROM records
           WHERE scope='active' AND json_type(value,'$.tickets')='array'`)
    .toArray()) {
    settle(db, String(row.id), false)
    db.del("active", String(row.key))
  }
}

export function closePerformance(db: DB, owner: string, performance: string) {
  const turn = db.get<Active>("active", owner)
  if (turn?.tickets && turn.performance === performance) {
    settle(db, turn.id, false)
    db.del("active", owner)
  }
}

function savePlay(db: DB, owner: string, turn: Active, finish: boolean) {
  if (finish && !turn.tickets?.length) {
    settle(db, turn.id, false)
    db.del("active", owner)
  } else db.put("active", owner, turn)
}

export function releasePlayer(db: DB, owner: string, session: string, device?: string) {
  const turn = db.get<Active>("active", owner)
  if (!turn) return
  if (turn.tickets) {
    const keep = turn.tickets.filter((t) => t.session !== session || (device && t.device !== device))
    if (keep.length === turn.tickets.length) return
    turn.tickets = keep
  } else if (device || turn.session !== session) return
  savePlay(db, owner, turn, true)
}

function ticket(turn: Active, session: string, id: string) {
  return turn.tickets
    ? turn.tickets.find((t) => t.id === id && t.session === session)
    : turn.id === id && turn.session === session ? turn : undefined
}

export function allowsPlayback(db: DB, a: Actor, song: string, id: string, parties: Parties) {
  const turn = db.get<Active>("active", parties.owner(id) ?? a.user.id)
  if (!turn || turn.song !== song) return false
  const grant = ticket(turn, a.session.id, id)
  return grant && grant.at > Date.now() - 120000 &&
    (!turn.tickets || ("device" in grant && parties.active(grant.device, turn.performance)))
}

function startPlay(
  db: DB,
  a: Actor,
  p: Record<string, any>,
  parties: Parties,
  prior: Active | undefined,
  title: string,
  now: number,
  grant: ReturnType<Parties["grant"]> | undefined,
): Active {
  const existing = prior && ticket(prior, a.session.id, p.id)
  if (prior && existing) {
    if ("device" in existing)
      check(
        prior.tickets && grant?.device === existing.device && grant.performance === prior.performance,
        "Turn expired",
        409,
      )
    else check(!grant, "Another player is active", 409)
    return prior
  }
  db.throttle("play:" + a.user.id, 60)
  check(!db.get("turns", p.id), "Turn already closed", 409)
  db.put("turns", p.id, true)
  const next = grant && { id: p.id, session: a.session.id, device: grant.device, at: now }
  if (prior?.tickets && next && prior.performance === grant?.performance) {
    prior.tickets = prior.tickets.filter(
      (t) => t.device !== next.device && parties.active(t.device, prior.performance),
    )
    prior.tickets.push(next)
    return prior
  }
  if (prior) {
    const canReplace = prior.tickets
      ? !prior.tickets.some((t) => parties.active(t.device, prior.performance))
      : prior.id === p.previous && prior.session === a.session.id
    check(canReplace || prior.at < now - 45000, "Another player is active", 409)
    settle(db, prior.id, false)
  }
  // A guest-provided media ticket must never choose a key in the host's wallet.
  const lease = grant ? id() : p.id
  if (!grant?.paid) reserve(db, grant?.owner ?? a.user.id, lease, 1, title, "play")
  const base = { id: lease, song: p.song, elapsed: 0, at: now }
  return next && grant
    ? { ...base, performance: grant.performance, tickets: [next] }
    : { ...base, session: a.session.id }
}

export function playback(db: DB, a: Actor, p: Record<string, any>, parties: Parties) {
  check(
    valid(p.id) && valid(p.song) && Number.isSafeInteger(p.elapsed) && p.elapsed >= 0 && p.elapsed <= 86400000,
  )
  const grant = p.action === "start" && p.party ? parties.grant(a, p.song, p.party) : undefined
  const u = (p.action === "start" ? grant?.owner : parties.owner(p.id)) ?? a.user.id
  const prior = db.get<Active>("active", u)
  const finish = p.action === "end" || p.action === "cancel"
  if (finish && p.party) {
    // A previous song's final checkpoint may arrive after a new performance
    // has already acquired its own hold, or after the device left entirely.
    const old = prior && ticket(prior, a.session.id, p.id)
    if (!old || !("device" in old) || !parties.matches(old.device, p.party)) return { closed: true }
  }
  const s = song(db, p.song)
  check(s.status === "ready", "Not ready", 409)
  const now = Date.now()
  const current = p.action === "start" ? startPlay(db, a, p, parties, prior, s.title, now, grant) : prior
  check(current && current.song === p.song, "Turn expired", 409)
  const player = ticket(current, a.session.id, p.id)
  check(player, "Turn expired", 409)
  check(["start", "progress", "cancel", "end"].includes(p.action))
  if (current.tickets)
    check(
      "device" in player && parties.active(player.device, current.performance) &&
        (p.party ? parties.matches(player.device, p.party) : u === a.user.id),
      "Turn expired",
      409,
    )
  player.at = current.at = now
  current.elapsed = Math.max(current.elapsed, p.elapsed)
  const shortFinish = p.action === "end" && current.elapsed > 0 && s.duration * 1000 <= current.elapsed + 200
  const charge = (current.elapsed >= 10000 || shortFinish) && !!db.get("holds", current.id)
  if (charge) {
    settle(db, current.id, true)
    const scope = "personal:" + u
    const history = db.get(scope, s.id) ?? { id: s.id, liked: false, plays: 0 }
    db.put(scope, s.id, { ...history, plays: history.plays + 1, playedAt: now })
  }
  if (finish && current.tickets) current.tickets = current.tickets.filter((t) => t.id !== p.id)
  savePlay(db, u, current, finish)
  const result = balance(db, a)
  if ("device" in player && (grant || charge)) parties.remember(player.device, p.id, charge)
  return result
}
