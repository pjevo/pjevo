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
  async function poll(path, user = 1, body, headers = {}, status = 200) {
    const res = await mf.dispatchFetch(origin + path, {
      headers: user ? { Cookie: "__Host-pjevo=" + cookie(user), Origin: origin, ...headers } : worker,
      method: body ? "POST" : "GET",
      body: JSON.stringify(body),
    })
    const result = await res.json()
    assert.equal(res.status, status, JSON.stringify(result).slice(0, 120))
    return result
  }
  return { poll, restart: async () => mf.setOptions(await options()) }
}

test("Compaction counts each version once even with a secondary queue index", async t => {
  const { poll } = await meter(t, db => {
    for (let i = 0; i < 3; i++) {
      db.put("version", key(i), { id: key(i), songId: key(i + 10), files: {} })
      if (i !== 2) db.put("opusFiles", key(i), { files: {} })
    }
  })
  const seed = () => poll("/processor/v2/compact/seed", 0, { compact: 1 })
  assert.equal((await seed()).data.added, 2)
  assert.equal((await seed()).data.added, 0)
})

test("A repair with no verified lossless inputs cannot strand the foreground queue", async t => {
  const { poll } = await meter(t, db => {
    const songId = key(1), original = key(2)
    db.put("song", songId, { id: songId, version: original, status: "ready", duration: 180 })
    db.put("version", original, { id: original, songId, files: {}, compact: { original: {} } })
    db.put("repair", key(3), { id: key(3), songId, original, status: "queued" })
    db.put("jobs", key(3), { id: key(3), songId, repair: true, phase: "ready", readyAt: 0, attempts: 0 })
    db.put("song", key(4), { id: key(4), status: "processing" })
    db.put("source", key(4), { size: 12 })
    db.put("jobs", key(5), { id: key(5), songId: key(4), phase: "ready", readyAt: 0 })
  })
  const result = await poll("/processor/v2/claim", 0, { compact: 1 })
  assert.equal(result.data.id, key(5))
  assert.deepEqual(result.data.inputs, { source: 12 })
})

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

test("Playlist polls and song-specific feedback and suggestions skip unrelated rows", async (t) => {
  const { poll } = await meter(t, (db, sessions) => {
    const user = key(2)
    db.put("sessions", sessions[1], { id: key(10), user, expires: Date.now() + 600000 })
    db.put("users", user, { id: user, registered: true, month: new Date().toISOString().slice(0, 7) + ":1" })
    for (let i = 0; i < 100; i++) {
      const id = key(1000 + i), job = key(2000 + i)
      db.put("song", id, { id, status: "ready", createdAt: i })
      db.put("lists:" + user, id, { id, songIds: [id] })
      db.put("votes", user + ":" + id, { user, songId: id, rating: "good" })
      db.put("reports", job, { id: job, user, job, songId: id, reason: "early" })
      db.put("repair", job, { id: job, songId: id, createdAt: i, status: "applied" })
      const to = key(1000 + (i + 1) % 100)
      db.put("learn", id + ":" + to, { from: id, to, count: i + 1 })
    }
    db.put("votes", key(3) + ":" + key(1000), { user: key(3), songId: key(1000), rating: "bad" })
  })
  const after = key(1000)
  await poll("/api/playlists", 2)
  const playlists = await poll("/api/playlists", 2)
  assert.equal(playlists.data.length, 100)
  const feedback = await poll("/api/songs/" + after + "/feedback", 2)
  assert.equal(feedback.data.good, 1)
  assert.equal(feedback.data.bad, 1)
  assert.equal(feedback.data.job.id, key(2000))
  const path = "/api/suggestions?after=" + after
  await poll(path, 2)
  const suggestions = await poll(path, 2)
  assert.equal(suggestions.data.items[0].id, key(1001))
  assert.equal(suggestions.data.items[0].count, 1)
  assert.equal(suggestions.data.items[1].source, "library")
  const reads = [playlists.reads, feedback.reads, suggestions.reads]
  t.diagnostic("Playlist, feedback and suggestion reads: " + reads.join(", "))
  assert.ok(playlists.reads < 10 && feedback.reads < 20 && suggestions.reads < 10)
})

test("Only the current session can reuse a library revision, including after a queue change", async (t) => {
  const { poll, restart } = await meter(t, seed)
  const read = (user, base, path = "/api/library", status) =>
    poll(path, user, undefined, base ? { "X-Pjevo-Library": base.revision } : {}, status)
  const { data: full } = await read(1)
  assert.equal(full.health.snapshotVersion, 1)
  const songs = await poll("/api/songs")
  const history = await poll("/api/requests")
  assert.deepEqual(full.items, songs.data)
  assert.deepEqual(full.overview, history.data)
  await poll("/api/songs/" + key(9999), 1, undefined, {}, 404)
  const idle = await read(1, full)
  assert.deepEqual(idle.data, { revision: full.revision })
  assert.equal(idle.reads, 2)
  const member = (await read(2, full)).data
  assert.notEqual(member.revision, full.revision)
  assert.deepEqual(member.items, (await poll("/api/songs", 2)).data)
  assert.deepEqual(member.overview, (await poll("/api/requests", 2)).data)
  assert.equal(member.overview.requesters, undefined)
  await poll("/processor/v2/" + key(3181) + "/" + key(4000) + "/progress", 0, {
    stage: "Separating vocals", progress: 10,
  })
  const delta = await read(1, full)
  assert.equal(delta.reads, 2)
  assert.notEqual(delta.data.revision, full.revision)
  assert.equal(delta.data.overview, undefined)
  assert.equal(delta.data.items, undefined)
  assert.equal(delta.data.changes.find(song => song.id === key(1181)).progress, 10)
  const rows = new Map(delta.data.changes.map(song => [song.id, song]))
  assert.deepEqual(full.items.map(song => rows.get(song.id) ?? song), (await poll("/api/songs")).data)
  assert.deepEqual((await read(1, full)).data, delta.data)
  assert.deepEqual((await read(1, delta.data, "/api/library?health")).data, {
    revision: delta.data.revision, health: full.health,
  })
  await poll("/api/songs/" + key(1180) + "/cancel", 2, {})
  const removed = (await read(2, member)).data
  assert.ok(!removed.order.includes(key(1180)))
  assert.deepEqual(removed.overview, (await poll("/api/requests", 2)).data)
  const changed = (await read(1, delta.data)).data
  assert.equal(changed.changes.find(song => song.id === key(1180)).canCancel, true)
  assert.deepEqual(changed.overview, (await poll("/api/requests")).data)
  assert.deepEqual((await read(1, full)).data.items, (await poll("/api/songs")).data)
  await restart()
  const cold = (await read(1, changed)).data
  assert.ok(cold.items && cold.overview)
  assert.notEqual(cold.revision, changed.revision)
  await poll("/api/account/security", 1, { action: "logout" })
  await read(1, cold, "/api/library", 401)
  const bytes = data => Buffer.byteLength(JSON.stringify(data))
  t.diagnostic(JSON.stringify({ oldSongBytes: bytes(songs.data), oldHistoryBytes: bytes(history.data),
    unchangedBytes: bytes(idle.data), progressBytes: bytes(delta.data),
    progressSongs: rows.size, unchangedReads: idle.reads, progressReads: delta.reads }))
})

test("Queue ranks and lane estimates refresh on time even when nobody writes", async (t) => {
  const { poll } = await meter(t, (db, sessions) => {
    const now = Date.now()
    const user = key(1)
    db.put("sessions", sessions[0], { id: key(10), user, expires: now + 600000 })
    db.put("users", user, { id: user, registered: true, month: new Date().toISOString().slice(0, 7) + ":1" })
    for (let i = 1; i < 3; i++) {
      const songId = key(i)
      db.put("song", songId, { id: songId, duration: 100, status: "processing", createdAt: i })
      db.put("jobs", songId, { id: songId, songId, createdAt: i, phase: "ready" })
    }
    db.put("worker", "a", { at: now })
    db.put("worker", "b", { at: now - 89000 })
    db.put("queue", user, { at: now - 119000, ids: [key(2)] })
  })
  const initial = (await poll("/api/library")).data
  assert.deepEqual(initial.items.map(row => row.processingPosition), [1, 2])
  assert.deepEqual(initial.items.map(row => row.etaSeconds), [60, 60])
  await new Promise(resolve => setTimeout(resolve, 1100))
  const { data } = await poll("/api/library", 1, undefined, { "X-Pjevo-Library": initial.revision })
  assert.deepEqual(data.changes, (await poll("/api/songs")).data)
  assert.deepEqual(data.changes.map(row => row.processingPosition), [2, 1])
  assert.deepEqual(data.changes.map(row => row.etaSeconds), [120, 60])
})
