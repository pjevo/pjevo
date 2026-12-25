import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server"
import {
  type Actor,
  type Session,
  type User,
  type Doc,
  DB,
  check,
  ok,
  id,
  hash,
  enc,
  text,
  Problem,
  isReviewer,
} from "./state.ts"
import { balance, member, settle, entry, releaseDuplicateRequests, releasePlayer } from "./wallet.ts"
import { recordingStatus, reportClosed } from "./recordings.ts"

const cookie = "__Host-pjevo",
  day = 86400000
const ip = (req: Request) => req.headers.get("X-Pjevo-Client-IP") || "unknown"
const protectedAction = (a: Actor) =>
  check(!a.user.registered || a.session.verified > Date.now() - 300000, "Verify your passkey again", 403)
export async function sessionKey(req: Request) {
  const token = /(?:^|; *)__Host-pjevo=([a-f0-9]{64})(?:;|$)/.exec(req.headers.get("Cookie") || "")?.[1]
  return token ? hash(token) : ""
}
// Read the session and user together after the last asynchronous step.
// Synchronous GET handlers can then use them without a second SQL lookup.
export function identify(db: DB, req: Request, key: string, optional = false): Actor | undefined {
  const session = db.get<Session>("sessions", key)
  if (!session || session.expires <= Date.now()) {
    if (session) db.del("sessions", key)
    if (optional) return
    throw new Problem(401, "Session expired")
  }
  const user = member(db, session.user)
  const expected = req.headers.get("X-Pjevo-Account")
  check(!expected || expected === user.id, "Account changed", 401)
  return { session, key, user, reviewer: isReviewer(db, user) }
}
export function live(db: DB, a: Actor) {
  check(db.get("sessions", a.key)?.user === a.user.id && a.session.expires > Date.now(), "Session expired", 401)
}
function describe(db: DB, a: Actor) {
  const u = member(db, a.user.id)
  return {
    id: u.id,
    name: u.name,
    avatar: u.avatar,
    registered: u.registered,
    session: a.session.id,
    reviewer: a.reviewer,
    verified: a.session.verified,
    balance: balance(db, a),
    preferences: u.preferences,
  }
}
const setCookie = (value: string, seconds: number) => ({
  "Set-Cookie": cookie + "=" + value + "; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=" + seconds,
})
async function issue(req: Request, registered: boolean) {
  const raw = id() + id(),
    key = await hash(raw),
    ttl = (registered ? 30 : 180) * day
  const session = {
    id: id(),
    expires: Date.now() + ttl,
    verified: registered ? Date.now() : 0,
    device: text(req.headers.get("User-Agent"), 108),
  }
  return { key, session, headers: setCookie(raw, ttl / 1000) }
}
export async function session(db: DB, req: Request) {
  const current = identify(db, req, await sessionKey(req), true)
  if (current) return ok(describe(db, current))
  db.throttle("guest:" + ip(req), 25, 3600000)
  const { key, session, headers } = await issue(req, false)
  return db.tx(() => {
    const owner = id()
    const user = db.put<User>("users", owner, {
      id: owner,
      registered: false,
      name: "Guest",
      avatar: "🎤",
      month: "",
      monthly: 5,
      earned: 0,
      rewards: 0,
      preferences: {},
    })
    const s = db.put("sessions", key, { ...session, user: user.id })
    return Response.json(describe(db, { key, user, session: s, reviewer: false }), { headers })
  })
}
function keys(db: DB, user: string) {
  return db.all("credentials").filter((c) => c.user === user)
}
function purge(db: DB, u: string, into?: User) {
  const active = db.get("active", u)
  if (active) settle(db, active.id, false)
  if (into) releaseDuplicateRequests(db, u, into.id)
  const guest = member(db, u)
  if (into) {
    check(!guest.registered)
    into.preferences = { ...guest.preferences, ...into.preferences }
    const q = (v: string) => {
      try {
        const a = JSON.parse(v)
        return Array.isArray(a) ? a : []
      } catch {
        return []
      }
    }
    if (guest.preferences.queue)
      into.preferences.queue = JSON.stringify(
        [...new Set([...q(into.preferences.queue), ...q(guest.preferences.queue)])].slice(0, 1000),
      )
    into.earned += guest.earned
    into.rewards += guest.rewards
    if (guest.earned) entry(db, into, "Guest rewards", "", guest.earned)
    for (const entry of db.all("personal:" + u)) {
      const prev = db.get("personal:" + into.id, entry.id)
      db.put("personal:" + into.id, entry.id, {
        ...entry,
        requestedByMe: entry.requestedByMe || prev?.requestedByMe,
        liked: entry.liked || !!prev?.liked,
        plays: (entry.plays || 0) + (prev?.plays || 0),
        playedAt: Math.max(entry.playedAt || 0, prev?.playedAt || 0) || null,
      })
    }
    for (const p of db.all("lists:" + u)) db.put("lists:" + into.id, p.id, p)
    db.put("users", into.id, into)
  }
  for (const scope of ["personal:", "ledger:", "lists:", "listen:"]) db.del(scope + u)
  for (const scope of ["active", "users", "queue"]) db.del(scope, u)
  for (const scope of ["sessions", "codes", "credentials", "reports", "holds", "votes", "savedRequests"]) {
    for (const row of db.sql
      .exec("SELECT key,value FROM records WHERE scope=? AND json_extract(value,'$.user')=?", scope, u)
      .toArray()) {
      const key = String(row.key),
        data = JSON.parse(String(row.value))
      if (into && ["reports", "holds", "votes", "savedRequests"].includes(scope)) {
        if (scope === "holds") data.month = "" // Guest monthly credit cannot be refunded as member credit.
        db.put(scope, key, { ...data, user: into.id })
      } else {
        db.del(scope, key)
        if (scope === "reports" && data.status === "pending") reportClosed(db, data.songId)
      }
    }
  }
}
async function recovery() {
  const codes = Array.from({ length: 6 }, () => id().match(/.{8}/g)!.join("-"))
  const digests = await Promise.all(codes.map(hash))
  return { codes, digests }
}
function saveCodes(db: DB, user: string, set: Awaited<ReturnType<typeof recovery>>) {
  db.sql.exec("DELETE FROM records WHERE scope='codes' AND json_extract(value,'$.user')=?", user)
  for (const key of set.digests) db.put("codes", key, { user })
}
async function authenticate(db: DB, req: Request, a: Actor, path: string, p: Doc) {
  db.throttle("auth:" + ip(req), 30)
  const origin = db.env.PJEVO_PUBLIC_ORIGIN,
    rpID = new URL(origin).hostname
  const u = a.user.id
  if (path === "passkey/start") {
    check(typeof p.register === "boolean")
    if (p.register) protectedAction(a)
    const existing = keys(db, u).map((k) => ({ id: k.id as string }))
    const options = p.register
      ? await generateRegistrationOptions({
          rpName: "Pjevo",
          rpID,
          userID: enc.encode(u),
          userName: "pjevo-" + u,
          userDisplayName: a.user.name,
          excludeCredentials: existing,
          authenticatorSelection: { residentKey: "required", userVerification: "required" },
        })
      : await generateAuthenticationOptions({
          rpID,
          userVerification: "required",
          allowCredentials: a.user.registered ? existing : [],
        })
    live(db, a)
    db.put("prompts", a.key, {
      challenge: options.challenge,
      expires: Date.now() + 120000,
      register: p.register,
    })
    return ok(options)
  }
  const session = await issue(req, true)
  let target = u,
    credential: Doc | undefined,
    known: Doc | undefined,
    recoveryKey: string | undefined
  if (path === "recover") {
    check(!a.user.registered)
    recoveryKey = await hash(text(p.code).toLowerCase())
    target = db.get("codes", recoveryKey)?.user
    check(target, "Invalid recovery code", 403)
  } else {
    const prompt = db.get("prompts", a.key)
    db.del("prompts", a.key)
    check(prompt && prompt.expires > Date.now(), "Passkey prompt expired", 403)
    const options = {
      expectedChallenge: prompt.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
    }
    try {
      if (prompt.register) {
        protectedAction(a)
        const result = await verifyRegistrationResponse({ ...options, response: p as any })
        check(result.verified && result.registrationInfo)
        const c = result.registrationInfo.credential
        credential = {
          id: c.id,
          user: u,
          publicKey: Array.from(c.publicKey),
          counter: c.counter,
          created: Date.now(),
        }
      } else {
        check(typeof p.id === "string")
        known = db.get("credentials", p.id)
        check(known && (!a.user.registered || known.user === u))
        const result = await verifyAuthenticationResponse({
          ...options,
          response: p as any,
          credential: { id: p.id, publicKey: new Uint8Array(known.publicKey), counter: known.counter },
        })
        check(result.verified)
        target = known.user
        credential = { ...known, counter: result.authenticationInfo.newCounter }
      }
    } catch {
      throw new Problem(403, "Passkey verification failed")
    }
  }
  const codes = target === u && !a.user.registered ? await recovery() : undefined
  return db.tx(() => {
    live(db, a)
    const user = member(db, target)
    if (recoveryKey) {
      check(db.get("codes", recoveryKey)?.user === target, "Recovery code already used", 403)
      db.del("codes", recoveryKey)
    }
    if (credential) {
      const previous = db.get("credentials", credential.id)
      check(
        known ? previous?.user === target && previous.counter === known.counter : !previous,
        "Passkey changed",
        409,
      )
      db.put("credentials", credential.id, credential)
    }
    if (codes) {
      user.registered = true
      db.put("users", u, user)
      member(db, u)
      saveCodes(db, u, codes)
    }
    if (u !== target) purge(db, u, user)
    else {
      const current = db.get("active", u)
      if (current?.session === a.session.id) db.put("active", u, { ...current, session: session.session.id })
      else if (current?.tickets) releasePlayer(db, u, a.session.id)
    }
    db.del("sessions", a.key)
    db.put("sessions", session.key, { ...session.session, user: target })
    return Response.json({ codes: codes?.codes ?? [] }, { headers: session.headers })
  })
}
export async function account(db: DB, req: Request, a: Actor, path: string, p: Doc) {
  const u = a.user.id,
    post = req.method === "POST"
  check(post || req.method === "GET", "Method not allowed", 405)
  if (post && ["passkey/start", "passkey/finish", "recover"].includes(path))
    return authenticate(db, req, a, path, p)
  if (path === "security" && post) {
    if (p.action !== "logout") protectedAction(a)
    if (p.action === "codes") {
      check(a.user.registered)
      const list = await recovery()
      live(db, a)
      db.tx(() => saveCodes(db, u, list))
      return ok({ codes: list.codes })
    }
    return db.tx(() => {
      if (p.action === "logout" || p.action === "delete") {
        releasePlayer(db, u, a.session.id)
        if (p.action === "delete") purge(db, u)
        db.del("sessions", a.key)
        return Response.json({ codes: [] }, { headers: setCookie("", 0) })
      }
      if (p.action === "remove") {
        const all = keys(db, u)
        check(all.length > 1 && all.some((k) => k.id === p.id), "Keep at least one passkey")
        db.del("credentials", p.id)
      } else if (p.action === "revoke") {
        check(typeof p.id === "string" && p.id !== a.session.id)
        releasePlayer(db, u, p.id)
        db.sql.exec(
          "DELETE FROM records WHERE scope='sessions' AND json_extract(value,'$.user')=? AND json_extract(value,'$.id')=?",
          u,
          p.id,
        )
      } else throw new Problem(400, "Unknown action")
      return ok({ codes: [] })
    })
  }
  if (path === "preferences") {
    if (!post) return ok(a.user.preferences)
    const conflicts: Doc = {},
      prefs = a.user.preferences
    check(p.values && p.base && Object.keys(p.values).length <= 500)
    for (const [key, v] of Object.entries(p.values)) {
      check(
        /^(queue|current|started|history|historyIndex|roster|level\.[0-3]|(?:latency|players)\.[\w-]{1,96})$/.test(
          key,
        ),
      )
      check(v === null || (typeof v === "string" && v.length < 100000))
      if ((prefs[key] ?? null) !== p.base[key]) conflicts[key] = prefs[key] ?? null
      else if (v === null) delete prefs[key]
      else prefs[key] = v
    }
    check(JSON.stringify(prefs).length <= 300000)
    db.put("users", u, a.user)
    return ok({ conflicts })
  }
  if (path === "balance" && !post) return ok(balance(db, a))
  if (path === "sync" && !post)
    return ok({
      balance: balance(db, a),
      preferences: a.user.preferences,
      playlists: db.all("lists:" + u),
    })
  if (path === "" && post) {
    check(text(p.name, 60))
    a.user.name = text(p.name, 60)
    a.user.avatar = text(p.avatar, 12) || "🎤"
    db.put("users", u, a.user)
    return ok(describe(db, a))
  }
  check(!post && ["", "export"].includes(path), "Unknown account request", 404)
  if (path === "export") protectedAction(a)
  const issues: Doc[] = db
    .all("reports")
    .sort((x, y) => y.at - x.at)
    .map((r) => ({ ...r, repair: db.get("repair", r.job)?.status ?? null }))
  const show = ({ id, title, reason, targetLanguage, position, note, status, repair }: Doc) => ({
    id,
    title,
    reason,
    targetLanguage,
    position,
    note,
    status,
    repair,
  })
  return ok({
    ...describe(db, a),
    keys: keys(db, u).map(({ id, created }) => ({ id, created })),
    sessions: db
      .all("sessions")
      .filter((s) => s.user === u && s.expires > Date.now())
      .map(({ id, device, expires }) => ({ id, device, expires })),
    reports: issues.filter((r) => r.user === u).map(show),
    ledger: db.all("ledger:" + u).sort((x, y) => y.at - x.at),
    ...(path === "export"
      ? { playlists: db.all("lists:" + u), songs: db.all("personal:" + u) }
      : a.reviewer
        ? { inbox: issues.filter((r) => r.status === "pending" && r.user !== u)
            .map(r => ({ ...show(r), recordingStatus: recordingStatus(db, r.songId) })) }
        : {}),
  })
}
