import { type Actor, type User, DB, id, valid, check, song } from "./state.ts"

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
function reserve(db: DB, a: Actor, key: string, cost: number, title: string, reason: string) {
  check(!db.get("holds", key), "Already reserved", 409)
  const u = member(db, a.user.id)
  if (a.reviewer) cost = 0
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
  return db.sql
    .exec("SELECT value FROM records WHERE scope='holds' AND (key=? OR key GLOB ?)", job, job + ":*")
    .toArray()
    .map((row) => JSON.parse(String(row.value)) as Hold)
    .filter((h) => h.reason === "request")
}
export function reserveRequest(db: DB, a: Actor, job: string, title: string, joining = false) {
  if (joining && requestHolds(db, job).some((h) => h.user === a.user.id)) return
  db.throttle("request:" + a.user.id, 30)
  reserve(db, a, joining ? job + ":" + id() : job, 10, title, "request")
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
export function playback(db: DB, a: Actor, p: Record<string, any>) {
  const u = a.user.id
  check(
    valid(p.id) && valid(p.song) && Number.isSafeInteger(p.elapsed) && p.elapsed >= 0 && p.elapsed <= 86400000,
  )
  const s = song(db, p.song)
  check(s.status === "ready", "Not ready", 409)
  let current = db.get("active", u)
  const now = Date.now()
  if (p.action === "start" && current?.id !== p.id) {
    db.throttle("play:" + u, 60)
    if (current) {
      check(
        (current.id === p.previous && current.session === a.session.id) || current.at < now - 45000,
        "Another player is active",
        409,
      )
      settle(db, current.id, false)
    }
    check(!db.get("turns", p.id), "Turn already closed", 409)
    reserve(db, a, p.id, 1, s.title, "play")
    db.put("turns", p.id, true)
    current = { session: a.session.id, id: p.id, song: p.song, elapsed: 0 }
  }
  check(
    current && current.id === p.id && current.song === p.song && current.session === a.session.id,
    "Turn expired",
    409,
  )
  check(["start", "progress", "cancel", "end"].includes(p.action))
  current.at = now
  current.elapsed = Math.max(current.elapsed, p.elapsed)
  const shortFinish = p.action === "end" && current.elapsed > 0 && s.duration * 1000 <= current.elapsed + 200
  if ((current.elapsed >= 10000 || shortFinish) && db.get("holds", p.id)) {
    settle(db, p.id, true)
    const scope = "personal:" + u
    const history = db.get(scope, s.id) ?? { id: s.id, liked: false, plays: 0 }
    db.put(scope, s.id, { ...history, plays: history.plays + 1, playedAt: now })
  }
  if (p.action === "end" || p.action === "cancel") {
    settle(db, p.id, false)
    db.del("active", u)
  } else db.put("active", u, current)
  return balance(db, a)
}
