import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { origin, processorEnv, worker } from "./runtime.mjs"

const key = (n) => n.toString(16).padStart(32, "0")
const cookie = (n) => key(n).repeat(2)

// This function runs inside the local test object. Include other people's
// queues, reports and reservations so an accidental full scan is visible.
function seed(db, sessions) {
  const now = Date.now(), month = new Date(now).toISOString().slice(0, 7) + ":1"
  for (const [i, token] of sessions.entries()) {
    const user = key(i + 1)
    db.put("sessions", token, { id: key(i + 10), user, expires: now + 600000 })
    db.put("users", user, {
      id: user, registered: true, name: "Singer " + i,
      month, monthly: 90, earned: 0,
    })
  }
  for (let i = 0; i < 200; i++) {
    const id = key(1000 + i), version = key(2000 + i), job = key(3000 + i)
    const user = key(i === 0 || i === 180 ? 2 : 3)
    db.put("personal:" + user, id, { id, requestedByMe: true })
    if (i < 180) {
      db.put("song", id, { id, version, status: "ready", duration: 180, createdAt: i })
      db.put("music", id, { id, data: { releaseId: id } })
      db.put("tracks", id, { release: id, tracks: [] })
      if (i < 179) db.put("opusFiles", version, { files: { low: { size: 12 }, high: { size: 24 } } })
      else db.put("opusJob", id, { songId: id, version, expires: now + 120000 })
      if (i < 100) {
        db.put("repair", job, { id: job, songId: id, createdAt: i, status: "applied" })
        db.put("reports", job, { id: job, job, user, songId: id, reason: "early" })
      }
    } else {
      db.put("song", id, { id, status: "processing", stage: "Queued", createdAt: i })
      db.put("queue", key(i), { at: now, ids: [id] })
      // Another singer saved this request. A joining reservation uses a
      // suffixed key and can be released without removing the job.
      if (i === 180) db.put("personal:" + key(3), id, { id, requestedByMe: true })
      const hold = i === 180 ? job + ":" + key(5000) : job
      db.put("holds", hold, { key: hold, user, month, monthly: 10, earned: 0, reason: "request" })
      const lease = i === 181 ? { phase: "leased", worker: "mac", attempt: key(4000), expires: now + 120000 } : {}
      db.put("jobs", job, { id: job, songId: id, createdAt: i, phase: "ready", ...lease })
    }
  }
  db.put("worker", "mac", { at: now })
  db.put("speed", "mac", { worker: "mac", ratio: 0.6 })
}

async function meter(t, initialize) {
  const sessions = [1, 2, 3].map(n => createHash("sha256").update(cookie(n)).digest("hex"))
  // Meter real SQLite cursors after consumption, including rows scanned but
  // filtered out. No instrumentation or test routes in the shipped bundle.
  const options = () => convertV4MiniflareOptions({
    cf: false, compatibilityDate: "2026-12-18",
    bindings: { ...processorEnv, PJEVO_PUBLIC_ORIGIN: origin, PJEVO_REVIEWER_ID: key(1) },
    durableObjects: { LIBRARY_DO: { className: "Library", useSQLite: true } },
    modules: [
      { type: "ESModule", path: "test.js", contents: `
        export { default } from "./edge.js"
        import { Library as Production } from "./edge.js"
        const key = ${key}
        export class Library extends Production {
          constructor(ctx, env) {
            super(ctx, env)
            const init = ${initialize}
            if (!this.api.db.get("test", "seeded")) {
              init(this.api.db, ${JSON.stringify(sessions)})
              this.api.db.put("test", "seeded", true)
            }
            const sql = ctx.storage.sql, exec = sql.exec.bind(sql)
            sql.exec = (...args) => {
              const cursor = exec(...args)
              this.cursors.push(cursor)
              return cursor
            }
          }
          async fetch(req) {
            this.cursors = []
            const res = await super.fetch(req)
            const reads = this.cursors.reduce((sum, cursor) => sum + cursor.rowsRead, 0)
            return Response.json({ data: await res.json(), reads }, { status: res.status })
          }
        }` },
      {
        type: "ESModule", path: "edge.js",
        contents: bundle,
      },
    ],
  })
  const bundle = await readFile(".cloudflare/output/v1/workers/default/bundle/index.js", "utf8")
  const mf = new Miniflare(await options())
  t.after(() => mf.dispose())
  async function poll(path, user = 1, body) {
    const res = await mf.dispatchFetch(origin + path, {
      headers: user ? { Cookie: "__Host-pjevo=" + cookie(user), Origin: origin } : worker,
      method: body ? "POST" : "GET",
      body: JSON.stringify(body),
    })
    const result = await res.json()
    assert.equal(res.status, 200, JSON.stringify(result).slice(0, 120))
    return result
  }
  return { poll, restart: async () => mf.setOptions(await options()) }
}

test("Warm queue and processor requests have bounded SQLite reads", async (t) => {
  const { poll } = await meter(t, seed)
  async function cycle() {
    const songs = await poll("/api/songs")
    const reviewer = await poll("/api/requests")
    const member = await poll("/api/requests", 2)
    const balance = await poll("/api/account/balance", 2)
    const health = await poll("/api/health")
    const opus = await poll("/processor/v2/opus/status", 0)
    const progress = await poll("/processor/v2/" + key(3181) + "/" + key(4000) + "/progress", 0, {
      stage: "Separating vocals", progress: 10,
    })
    assert.equal(songs.data.length, 200)
    assert.equal(songs.data.find(s => s.id === key(1180)).canCancel, false)
    assert.equal(reviewer.data.repairs.length, 100)
    assert.deepEqual(member.data.repairs.map(r => r.songId), [key(1000)])
    assert.equal(member.data.requesters, undefined)
    assert.equal(balance.data.reserved, 10)
    assert.equal(health.data.modelWorkers.online, 1)
    assert.equal(opus.data.ready, 179)
    assert.equal(opus.data.active, 1)
    return { songs, reviewer, member, balance, health, opus, progress }
  }
  const first = await cycle()
  assert.ok(first.songs.reads > 0, "The SQLite meter must count reads while filling the lists")
  const warm = await cycle()
  assert.equal(warm.songs.data.find(s => s.id === key(1181)).progress, 10)
  warm.cancel = await poll("/api/songs/" + key(1180) + "/cancel", 2, {})
  const { data: refunded } = await poll("/api/account/balance", 2)
  assert.equal(refunded.reserved, 0)
  assert.equal(refunded.available, 100)
  assert.equal((await poll("/api/songs")).data.find(s => s.id === key(1180)).canCancel, true)
  const limits = { songs: 6, reviewer: 6, member: 10, balance: 10, health: 0, opus: 0, progress: 1, cancel: 20 }
  t.diagnostic(JSON.stringify(Object.fromEntries(Object.entries(warm).map(([k, v]) => [k, v.reads]))))
  for (const [route, max] of Object.entries(limits))
    assert.ok(warm[route].reads <= max, route + " read " + warm[route].reads + " rows, expected at most " + max)
})

test("An idle processor can wake a cold Library without scanning published audio again", async (t) => {
  const { poll, restart } = await meter(t, (db) => {
    for (let i = 0; i < 500; i++) {
      const id = key(i), version = key(1000 + i)
      db.put("song", id, { id, version, status: "ready", duration: 180 })
      db.put("opusFiles", version, { files: { low: { size: 12 }, high: { size: 24 } } })
    }
  })
  const claim = () => poll("/processor/v2/claim", 0, { opus: 1, checkInstrumental: true })
  const first = await claim()
  assert.equal(first.data.idle, true)
  assert.ok(first.reads >= 1000)
  await restart()
  const next = await claim()
  assert.equal(next.data.idle, true)
  assert.ok(next.reads < 10)
  t.diagnostic("Idle claim rows on initial scan and after restart: " + first.reads + ", " + next.reads)
})
