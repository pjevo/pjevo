import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { registerHooks } from "node:module"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { transformWithOxc } from "vite"

// Node strips the other modules' types but cannot strip TS constructor properties.
const state = new URL("./state.ts", import.meta.url)
const { code } = await transformWithOxc(await readFile(state, "utf8"), "state.ts")
const loader = registerHooks({
  load(url, context, next) {
    return url === state.href ? { format: "module", source: code, shortCircuit: true } : next(url, context)
  },
})
const { DB } = await import("./state.ts")
const { cancelOpus, claimOpus, opusDetails, opusStatus, processOpus, removeOpus, reuseOpus } = await import("./opus.ts")
loader.deregister()

const key = (n) => n.toString(16).padStart(32, "0")
const songId = key(1), current = key(2), prior = key(3)
const asset = (key) => ({ parts: [{ key, size: 128, digest: key }], size: 128, type: "audio/flac" })
const index = { original: { offset: 0, sizes: [128] } }
const manifest = { v: 1, frames: 48000, low: index, high: index }

function fixture(t) {
  const sqlite = new DatabaseSync(":memory:")
  t.after(() => sqlite.close())
  const reads = []
  const db = new DB({
    setAlarm() {},
    sql: {
      exec(query, ...args) {
        if (query.startsWith("SELECT")) reads.push(query)
        const rows = sqlite.prepare(query).all(...args)
        return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows.values() }
      },
    },
    transactionSync(fn) {
      sqlite.exec("BEGIN")
      try {
        const result = fn()
        sqlite.exec("COMMIT")
        return result
      } catch (error) {
        sqlite.exec("ROLLBACK")
        throw error
      }
    },
  }, {
    LIBRARY: {
      async get(name) {
        if (name.startsWith("master")) return new Response(name)
        const bytes = Buffer.alloc(128)
        bytes.write("OggS")
        bytes.write("OpusHead\x01\x02", 28)
        return new Response(bytes)
      },
    },
  })
  const song = { id: songId, version: current, status: "ready", duration: 1 }
  db.put("song", songId, song)
  const version = (id, patch) =>
    db.put("version", id, { id, songId, files: { original: asset("master-" + id) }, ...patch })
  version(current)
  version(prior)
  const claim = (history = false, now = Date.now()) =>
    db.tx(() => claimOpus(db, "mac", now, 120000, true, history))
  const request = (job, op, body, file) =>
    processOpus(db, new Request("https://test.invalid/", {
      method: op === "input" ? "GET" : "POST", body: JSON.stringify(body),
    }), "mac", 120000, job.id, job.attempt, op, file)
  const finish = (job) => {
    for (const tier of ["low", "high"]) db.put("parts:" + job.attempt, tier, asset(tier + job.id).parts)
    return request(job, "finish", { opus: manifest, files: { low: 128, high: 128 } })
  }
  const garbage = () => sqlite.prepare("SELECT key FROM garbage ORDER BY key").all().map((row) => row.key)
  return { db, song, claim, request, finish, version, garbage, reads }
}

test("Only explicit historical claims read prior versions and publish their own assets", async (t) => {
  const { db, claim, finish, request, reads, version, garbage } = fixture(t)
  const selected = claim()
  assert.equal(selected.id, songId)
  await finish(selected)
  const original = opusDetails(db, songId, current)
  assert.equal(claim(), undefined)
  assert.ok(db.get("clock", "opusIdle"))
  assert.equal(reads.filter((sql) => sql.includes("scope='version'")).length, 0)
  version(key(4), { songId: key(5) }) // no matching song
  const historical = claim(true)
  assert.equal(historical.id, prior)
  assert.equal(historical.opus, 1)
  assert.deepEqual(historical.inputs, { original: 128 })
  assert.equal(claim(true), undefined)
  assert.equal(claim(), undefined)
  const input = await request(historical, "input", undefined, "original")
  assert.equal(await input.text(), "master-" + prior)
  assert.equal((await opusStatus(db).json()).active, 0)
  await finish(historical)
  assert.deepEqual(db.get("compactQueue", prior), { songId, version: prior, attempts: 0, expires: 0 })
  assert.deepEqual(opusDetails(db, songId, current), original)
  assert.notEqual(opusDetails(db, songId, prior).urls.high, original.urls.high)
  assert.equal((await opusStatus(db).json()).ready, 1)
  assert.equal(claim(true), undefined)
  assert.equal(reads.filter((sql) => sql.includes("scope='version'")).length, 1)
  assert.deepEqual(garbage(), [])
})

test("Historical leases retry independently and cannot publish across selection or deletion", async (t) => {
  const { db, song, claim, request, finish } = fixture(t)
  const old = claim(true)
  const active = claim()
  assert.equal(active.id, songId)
  assert.equal((await opusStatus(db).json()).active, 1)
  await request(old, "fail")
  const retry = claim(true)
  assert.notEqual(retry.attempt, old.attempt)
  await assert.rejects(request(old, "progress"), { status: 409 })
  await finish(active)
  const publishing = finish(retry)
  db.put("song", songId, { ...song, version: prior })
  await assert.rejects(publishing, { status: 409 })
  assert.equal(opusDetails(db, songId, prior), undefined)
  assert.equal(db.get("compactQueue", prior), undefined)
  cancelOpus(db, songId)
  assert.equal(db.get("parts:" + retry.attempt, "high"), undefined)
  assert.deepEqual(db.all("opusJob"), [])
  assert.equal(claim(true), undefined)
  db.put("song", songId, song)
  cancelOpus(db, songId)
  const deletion = claim(true)
  removeOpus(db, prior)
  await assert.rejects(request(deletion, "progress"), { status: 409 })
})

test("Two historical versions of one song have independent leases and retry budgets", async (t) => {
  const { db, claim, request, finish, version } = fixture(t)
  version(key(4))
  const first = claim(true)
  const second = claim(true)
  assert.notEqual(first.id, second.id)
  assert.equal(claim(true), undefined)
  await finish(second)
  await request(first, "fail")
  for (let i = 0; i < 2; i++) {
    const retry = claim(true)
    assert.equal(retry.id, first.id)
    await request(retry, "fail")
  }
  assert.equal(claim(true), undefined)
  assert.equal((await opusStatus(db).json()).failed, 0)
  assert.equal(claim().id, songId)
})

test("Metadata-only repairs share immutable chunks until their last owner is removed", async (t) => {
  const { db, claim, finish, version, garbage } = fixture(t)
  await finish(claim())
  // The original lossless file can already have been replaced with a verified fallback.
  const data = { files: {}, compact: { original: asset("fallback") } }
  version(current, data)
  version(prior, { ...data, lyrics: [{ text: "Revised" }] })
  version(key(4), data)
  const selected = opusDetails(db, songId, current)
  assert.throws(() => db.tx(() => {
    assert.ok(reuseOpus(db, current, prior))
    throw new Error("aborted repair")
  }), /aborted repair/)
  assert.equal(opusDetails(db, songId, prior), undefined)
  assert.ok(db.tx(() => reuseOpus(db, current, prior)))
  assert.equal(db.get("compactQueue", prior), undefined)
  assert.equal(reuseOpus(db, current, prior), false)
  assert.ok(db.tx(() => reuseOpus(db, prior, key(4))))
  assert.deepEqual(opusDetails(db, songId, current), selected)
  const original = db.get("opusFiles", current)
  const copy = db.get("opusFiles", prior)
  assert.notEqual(copy.generation, original.generation)
  assert.equal(db.get("opusIndex", prior).generation, copy.generation)
  assert.deepEqual(copy.files, original.files)
  db.tx(() => removeOpus(db, prior))
  assert.deepEqual(garbage(), [])
  db.tx(() => removeOpus(db, current))
  assert.deepEqual(garbage(), [])
  db.tx(() => removeOpus(db, key(4)))
  assert.deepEqual(garbage(), ["high" + songId, "low" + songId])
  assert.deepEqual(db.all("opusOwners"), [])
})

test("Reuse rejects mismatched audio and queues missing compact renditions", async (t) => {
  const { db, claim, finish, version } = fixture(t)
  await finish(claim())
  const files = db.get("version", current).files
  assert.equal(reuseOpus(db, current, prior), false)
  version(prior, { files, songId: key(99) })
  assert.equal(reuseOpus(db, current, prior), false)
  version(prior, { files, compact: { original: asset("replacement") } })
  assert.equal(reuseOpus(db, current, prior), false)
  version(prior, { files })
  assert.ok(db.tx(() => reuseOpus(db, current, prior)))
  assert.deepEqual(db.get("compactQueue", prior), { songId, version: prior, attempts: 0, expires: 0 })
})
