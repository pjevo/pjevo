import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { transformWithOxc } from "vite"

// Node's type stripping cannot load the Worker classes' constructor properties.
const source = await readFile(new URL("./state.ts", import.meta.url), "utf8")
const { code } = await transformWithOxc(source, "state.ts")
const { DB } = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"))

// Use SQLite for the queries and rollback. Only the Durable Object storage
// interface is mocked so we can count reads without changing the Worker.
function fixture(t) {
  const sqlite = new DatabaseSync(":memory:")
  t.after(() => sqlite.close())
  const reads = []
  const alarms = []
  const storage = {
    setAlarm(at) {
      alarms.push(at)
    },
    sql: {
      exec(query, ...args) {
        if (/^SELECT\b/i.test(query)) reads.push(args[0])
        const rows = sqlite.prepare(query).all(...args)
        return { toArray: () => rows, one: () => rows[0] }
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
  }
  return { db: new DB(storage, {}), reads, alarms }
}

test("A missed alarm is rearmed when the processor reports an expired lease", (t) => {
  const { db, alarms } = fixture(t)
  let now = 1000
  t.mock.method(Date, "now", () => now)
  db.wake(2000)
  db.wake(3000)
  db.wake(1800)
  now = 1802
  db.wake(1800)
  assert.deepEqual(alarms, [2000, 1800])
  // The object was unavailable when the alarm should have cleared the marker.
  now = 5000
  db.wake(2000)
  db.wake(2000)
  assert.deepEqual(alarms, [2000, 1800, 5001])
  assert.equal(db.get("clock", "alarm"), 5001)
  now = 8000
  db.wake(20000)
  assert.equal(alarms.at(-1), 8001)
})

test("Repeated library polls reuse lists and isolate nested data from callers", (t) => {
  const { db, reads } = fixture(t)
  const scopes = {
    jobs: { id: "job", acquire: { provider: "studio" } },
    music: { id: "song", data: { artists: [{ name: "Artist" }] } },
    tracks: { release: "album", tracks: [{ title: "Recording" }] },
    "personal:alice": { id: "song", liked: true },
    "lists:alice": { id: "playlist", songIds: ["song"] },
    "lists:bob": { id: "playlist", songIds: ["other"] },
  }
  for (const [scope, value] of Object.entries(scopes)) {
    db.put(scope, value.id ?? value.release, structuredClone(value))
    assert.deepEqual(db.all(scope), [value])
  }
  const polled = reads.length
  for (let i = 0; i < 3; i++) {
    db.all("jobs")[0].acquire.provider = "different"
    db.all("music")[0].data.artists.pop()
    db.all("tracks")[0].tracks[0].title = "Edited"
    db.all("personal:alice").splice(0)
    db.all("lists:alice")[0].songIds.pop()
    for (const [scope, value] of Object.entries(scopes)) assert.deepEqual(db.all(scope), [value])
  }
  assert.equal(reads.length, polled)
})

test("Cached lists reflect writes, key and scope deletion, and transaction rollback", (t) => {
  const { db, reads } = fixture(t)
  assert.deepEqual(db.all("tracks"), [])
  const polled = reads.length
  const row = { release: "album", tracks: ["First"] }
  db.put("tracks", row.release, row)
  row.tracks.push("Uncommitted")
  assert.deepEqual(db.all("tracks"), [{ release: "album", tracks: ["First"] }])
  db.tx(() => db.put("tracks", row.release, row))
  assert.deepEqual(db.all("tracks"), [row])
  db.put("tracks", "second", { release: "second", tracks: [] })
  db.del("tracks", "second")
  assert.deepEqual(db.all("tracks"), [row])
  assert.equal(reads.length, polled)
  assert.throws(() => db.tx(() => {
    db.del("tracks")
    db.put("tracks", "replacement", { release: "replacement" })
    assert.deepEqual(db.all("tracks"), [{ release: "replacement" }])
    throw new Error("cancel transaction")
  }), /cancel transaction/)
  assert.deepEqual(db.all("tracks"), [row])
  db.del("tracks")
  assert.deepEqual(db.all("tracks"), [])
})

test("Personal data stays isolated across accounts and libraries, including bulk song removal", (t) => {
  const { db } = fixture(t)
  const other = fixture(t).db
  db.put("personal:alice", "song", { id: "song", liked: true })
  db.put("personal:bob", "song", { id: "song", liked: false })
  db.put("repair", "job", { id: "job", songId: "song" })
  assert.equal(db.all("repair").length, 1)
  other.put("personal:alice", "song", { id: "song", plays: 4 })
  assert.deepEqual(db.all("personal:alice"), [{ id: "song", liked: true }])
  assert.deepEqual(db.all("personal:bob"), [{ id: "song", liked: false }])
  assert.deepEqual(other.all("personal:alice"), [{ id: "song", plays: 4 }])
  db.tx(() => {
    db.sql.exec("DELETE FROM records WHERE scope LIKE 'personal:%' AND key=?", "song")
    db.sql.exec("DELETE FROM records WHERE scope='repair' AND json_extract(value,'$.songId')=?", "song")
    db.clearSongDependents()
  })
  assert.deepEqual(db.all("personal:alice"), [])
  assert.deepEqual(db.all("personal:bob"), [])
  assert.deepEqual(db.all("repair"), [])
  assert.equal(db.get("repair", "job"), undefined)
  assert.deepEqual(other.all("personal:alice"), [{ id: "song", plays: 4 }])
})

test("Only the 20 most recently polled scopes stay warm, including empty lists", (t) => {
  const { db, reads } = fixture(t)
  for (let i = 0; i < 20; i++) db.all("personal:" + i)
  db.all("personal:0")
  db.all("personal:20")
  db.all("personal:0")
  assert.equal(reads.length, 21)
  db.all("personal:1")
  assert.equal(reads.length, 22)
  assert.equal(reads.at(-1), "personal:1")
})

test("The six-million-character limit counts replacements once and can recover after a delete", (t) => {
  const { db, reads } = fixture(t)
  const title = "x".repeat(1_500_000)
  db.all("music")
  for (const id of ["a", "b", "c", "a"]) db.put("music", id, { id, title })
  assert.equal(db.all("music").length, 3)
  assert.equal(reads.length, 1)
  db.put("music", "d", { id: "d", title })
  assert.equal(db.all("music").length, 4)
  assert.equal(reads.length, 2)
  db.del("music", "a")
  assert.equal(db.all("music").length, 3)
  assert.equal(db.all("music").length, 3)
  assert.equal(reads.length, 3)
})

test("Reviewer projections invalidate on membership, names, report changes and rollback", (t) => {
  const { db } = fixture(t)
  const warm = () => {
    db.requesterLists.set("song", new Map())
    db.requesterLists.set("repair", new Map())
  }
  warm()
  db.put("personal:alice", "song", { requestedByMe: true })
  assert.equal(db.requesterLists.has("song"), false)
  db.del("reports", "report")
  assert.equal(db.requesterLists.has("repair"), false)
  warm()
  db.put("users", "alice", { name: "New name" })
  assert.equal(db.requesterLists.size, 0)
  assert.throws(() => db.tx(() => {
    warm()
    throw new Error("cancel")
  }), /cancel/)
  assert.equal(db.requesterLists.size, 0)
  warm()
  db.clearSongDependents()
  assert.equal(db.requesterLists.size, 0)
})

test("Warm key reads are detached and track leases, holds, deletion and rollback", (t) => {
  const { db, reads } = fixture(t)
  for (const scope of ["song", "jobs", "holds", "opusJob", "instrumentalScan", "speed", "worker", "queue"]) {
    const row = { id: "a", nested: { n: 1 } }
    db.put(scope, "a", row)
    db.all(scope)
    const before = reads.length
    const edited = db.get(scope, "a")
    edited.nested.n++
    assert.deepEqual(db.get(scope, "a"), row)
    assert.equal(db.get(scope, "missing"), undefined)
    db.put(scope, "a", edited)
    assert.equal(db.get(scope, "a").nested.n, 2)
    assert.throws(() => db.tx(() => {
      db.del(scope, "a")
      assert.equal(db.get(scope, "a"), undefined)
      throw new Error("cancel")
    }), /cancel/)
    assert.equal(reads.length, before)
    assert.deepEqual(db.get(scope, "a"), edited)
  }
})

test("Housekeeping evicts stale queue entries without dropping recent ones", async (t) => {
  const { db } = fixture(t)
  const changes = []
  db.onLibraryChange = (scope, key) => changes.push([scope, key])
  db.put("queue", "a", { at: 1, ids: ["one"] })
  const current = db.put("queue", "b", { at: Date.now(), ids: ["two"] })
  assert.equal(db.all("queue").length, 2)
  await db.clean()
  assert.deepEqual(db.all("queue"), [current])
  assert.equal(db.get("queue", "a"), undefined)
  assert.deepEqual(changes.filter(([scope]) => scope === "queue"), [
    ["queue", "a"], ["queue", "b"], ["queue", undefined],
  ])
})

test("Unrelated profile, wallet and listening changes preserve reviewer projections", (t) => {
  const { db } = fixture(t)
  db.put("users", "a", { name: "Singer" })
  db.put("personal:a", "song", { requestedByMe: true })
  db.requesterLists.set("song", new Map())
  db.requesterLists.set("repair", new Map())
  db.put("users", "a", { name: "Singer", preferences: { queue: "[]" }, monthly: 99 })
  db.put("personal:a", "song", { requestedByMe: true, plays: 1 })
  assert.equal(db.requesterLists.size, 2)
  db.put("personal:a", "song", { requestedByMe: false })
  assert.equal(db.requesterLists.has("song"), false)
  assert.equal(db.requesterLists.has("repair"), true)
  db.put("users", "a", { name: "Updated" })
  assert.equal(db.requesterLists.size, 0)
})

test("Media reads reuse only descriptors, with isolated values across scopes, libraries and rollback", (t) => {
  const { db, reads } = fixture(t)
  const other = fixture(t).db
  const asset = { parts: [{ key: "audio/first", size: 15 }] }
  const rows = {
    cover: asset,
    version: { songId: "song", files: { original: asset } },
    opusFiles: { generation: "g", files: { low: asset } },
    opusIndex: { generation: "g", low: { original: { sizes: [2, 13] } } },
  }
  for (const [scope, row] of Object.entries(rows))
    db.put(scope, "a", scope === "version" ? { ...row, lyrics: ["text"], singers: { count: 2 } } : row)
  for (const [scope, row] of Object.entries(rows)) assert.deepEqual(db.media(scope, "a"), row)
  const before = reads.length
  db.media("cover", "a").parts.pop()
  db.media("version", "a").files.original.parts[0].size++
  db.media("opusFiles", "a").files.low.parts.pop()
  db.media("opusIndex", "a").low.original.sizes.reverse()
  for (const [scope, row] of Object.entries(rows)) assert.deepEqual(db.media(scope, "a"), row)
  assert.equal(reads.length, before)
  assert.equal(other.media("cover", "a"), undefined)
  assert.deepEqual(db.get("version", "a").lyrics, ["text"])
  db.put("cover", "a", { parts: [] })
  assert.deepEqual(db.media("cover", "a"), { parts: [] })
  db.del("cover", "a")
  assert.equal(db.media("cover", "a"), undefined)
  db.del("opusFiles")
  assert.equal(db.media("opusFiles", "a"), undefined)
  assert.throws(() => db.tx(() => {
    db.put("opusIndex", "a", { generation: "new" })
    assert.equal(db.media("opusIndex", "a").generation, "new")
    throw new Error("cancel")
  }), /cancel/)
  assert.deepEqual(db.media("opusIndex", "a"), rows.opusIndex)
})

test("Media eviction respects both recency and the UTF-8 byte limit", (t) => {
  const { db, reads } = fixture(t)
  for (let i = 0; i <= 256; i++) db.put("cover", String(i), { parts: [] })
  for (let i = 0; i < 256; i++) db.media("cover", String(i))
  db.media("cover", "0")
  db.media("cover", "256")
  db.media("cover", "0")
  assert.equal(reads.length, 257)
  db.media("cover", "1")
  assert.equal(reads.length, 258)
  for (const key of ["a", "b", "c"]) {
    db.put("opusIndex", key, { text: "č".repeat(200000) })
    db.media("opusIndex", key)
  }
  const warm = reads.length
  db.media("opusIndex", "b")
  db.media("opusIndex", "a")
  assert.equal(reads.length, warm + 1)
  db.put("opusIndex", "oversize", { text: "č".repeat(550000) })
  db.media("opusIndex", "oversize")
  db.media("opusIndex", "oversize")
  db.media("opusIndex", "b")
  assert.equal(reads.length, warm + 3)
})

test("Library change hooks include unrelated profile edits, deletes, bulk changes and rollback", (t) => {
  const { db } = fixture(t)
  const changes = []
  db.onLibraryChange = (scope, key) => changes.push([scope, key])
  db.put("users", "a", { name: "Singer" })
  db.requesterLists.set("song", new Map())
  db.put("users", "a", { name: "Singer", preferences: { queue: "[]" } })
  db.del("lists:a", "mix")
  db.clearSongDependents()
  assert.throws(() => db.tx(() => {
    db.put("music", "a", { title: "Edit" })
    throw new Error("cancel")
  }), /cancel/)
  assert.deepEqual(changes, [
    ["users", "a"], ["users", "a"], ["lists:a", "mix"], ["reset", undefined],
    ["music", "a"], ["reset", undefined],
  ])
})
