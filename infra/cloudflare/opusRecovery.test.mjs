import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { json, origin, processor, processorEnv, worker } from "./runtime.mjs"

const id = n => String(n).padStart(32, "0")
const hash = data => createHash("sha256").update(data).digest("hex")
const songId = id(1), version = id(2), owner = id(3), token = id(4).repeat(2)
const auth = { Cookie: "__Host-pjevo=" + token, Origin: origin }
const capabilities = { opus: 1, opusRecovery: 1 }
const stems = ["lead", "backing", "instrumental"]
const source = { size: 6, type: "audio/mpeg", parts: [{ key: "source", size: 6, digest: hash("source") }] }
const flac = { size: 4, type: "audio/flac", parts: [{ key: "kept", size: 4, digest: hash("kept") }] }
const hashes = names => Object.fromEntries(names.map(k => [k, [hash(k)]]))
const compacted = {
  id: version, songId, lyrics: [], opusOnly: true, files: { instrumental: flac, doubles: flac },
  recovery: { v: 1, cpu: true, source: [hash("source")], files: hashes(["original", "lead", "backing", "harmony"]) },
}
const base = j => j.id + "/" + j.attempt + "/"

// Seed a compacted recording and inspect ownership/garbage in a local object.
// All claims, uploads, edits, and playback requests use the production routes.
async function fixture(t, v = compacted) {
  const bundle = await readFile(".cloudflare/output/v1/workers/default/bundle/index.js", "utf8")
  const mf = new Miniflare(await convertV4MiniflareOptions({
    cf: false, compatibilityDate: "2026-12-18",
    bindings: { ...processorEnv, PJEVO_PUBLIC_ORIGIN: origin, PJEVO_REVIEWER_ID: owner },
    r2Buckets: ["LIBRARY"],
    durableObjects: { LIBRARY_DO: { className: "Library", useSQLite: true } },
    modules: [
      { type: "ESModule", path: "test.js", contents: `
        export { default } from "./edge.js"
        import { Library as Core } from "./edge.js"
        export class Library extends Core {
          async fetch(req) {
            if (new URL(req.url).pathname !== "/processor/v2/fixture") return super.fetch(req)
            const db = this.api.db
            for (const [scope, key, value] of await req.json())
              value ? db.put(scope, key, value) : db.del(scope, key)
            if (req.headers.has("X-Alarm-Time")) {
              const time = Number(req.headers.get("X-Alarm-Time"))
              Date.now = () => time
              await super.alarm()
            }
            return Response.json({
              active: db.get("song", "${songId}")?.version, queue: db.all("compactQueue"),
              recording: db.get("recording", "${songId}"), due: db.get("recordingDue", "${songId}"),
              packs: db.get("opusFiles", "${version}"), owners: db.all("opusOwners"),
              garbage: db.sql.exec("SELECT key FROM garbage").toArray().map(r => r.key),
            })
          }
        }` },
      { type: "ESModule", path: "edge.js", contents: bundle },
    ],
  }))
  t.after(() => mf.dispose())
  const bucket = await mf.getR2Bucket("LIBRARY")
  await bucket.put("source", "source")
  await bucket.put("kept", "kept")
  const post = (path, body = {}, status = 200) => json(processor(mf, path, body), status)
  const state = (...changes) => post("fixture", changes)
  await state(
    ["sessions", hash(token), { user: owner, id: id(5), expires: Date.now() + 86400000 }],
    ["users", owner, { id: owner, registered: true, earned: 0 }],
    ["active", owner, { id: id(6), session: id(5), song: songId, at: Date.now() }],
    ["song", songId, { id: songId, version, status: "ready", hasStems: true, duration: 1 }],
    ["version", version, v], ["source", songId, source],
  )
  const path = origin + "/api/songs/" + songId
  return {
    mf, bucket, post, state,
    rebuild: (version, code) => post("opus/rebuild", { ...capabilities, version }, code),
    status: () => json(mf.dispatchFetch(origin + "/processor/v2/opus/status", { headers: worker })),
    details: () => json(mf.dispatchFetch(path, { headers: auth })),
    edit: () => json(mf.dispatchFetch(path, {
      method: "PATCH", headers: auth, body: JSON.stringify({ lyrics: [{ start: 0, end: 1, text: "Edit" }] }),
    })),
    range: (url, ticket = id(6)) => mf.dispatchFetch(origin + url, {
      headers: { ...auth, Range: "bytes=0-7", "X-Pjevo-Play": ticket },
    }),
    input: (job, k) => mf.dispatchFetch(origin + "/processor/v2/" + base(job) + "input/" + k, { headers: worker }),
  }
}

async function upload(mf, job, size = 64) {
  const names = new Set([...Object.keys(job.inputs), ...Object.keys(job.recovery?.files ?? {})])
  names.delete("source")
  const slots = names.has("original") ? ["original"] : ["original", "karaoke", "guide", ...names]
  const files = {}, opus = { v: 1, frames: 48000 }
  for (const tier of ["low", "high"]) {
    const chunk = Buffer.alloc(size, size)
    chunk.write("OggS")
    chunk.write("OpusHead\x01\x02", 28)
    const body = Buffer.concat(slots.map(() => chunk))
    opus[tier] = Object.fromEntries(slots.map((k, i) => [k, { offset: size * i, sizes: [size] }]))
    files[tier] = body.length
    await json(mf.dispatchFetch(origin + "/processor/v2/" + base(job) + "output/" + tier + "/0", {
      method: "PUT", headers: { ...worker, "X-Content-SHA256": hash(body) }, body,
    }))
  }
  const rebuilt = job.recovery && Object.fromEntries(Object.keys(job.recovery.files).map(k => [k, k.length]))
  return { files, opus, rebuilt }
}

test("A missing pair uses only verified missing slots and an opted-in processor", async t => {
  const { post, mf, input, status, state, details } = await fixture(t)
  assert.deepEqual(await post("claim", { opus: 1 }), { idle: true })
  assert.deepEqual(await post("opus/claim", { opus: 1 }), { idle: true })
  const j = await post("claim", capabilities)
  assert.deepEqual(j.inputs, { source: 6, instrumental: 4, doubles: 4 })
  assert.deepEqual(j.recovery, {
    v: 1, source: [hash("source")], cpu: true, files: hashes(["lead", "backing", "harmony"]),
  })
  assert.equal(await (await input(j, "source")).text(), "source")
  assert.equal(await (await input(j, "instrumental")).text(), "kept")
  for (const k of ["original", "lead"]) assert.equal((await input(j, k)).status, 404)
  const body = await upload(mf, j)
  await post(base(j) + "finish", { ...body, rebuilt: {} }, 422)
  await post(base(j) + "finish", body)
  assert.deepEqual((await state()).queue, [])
  assert.ok((await details()).opus.low.harmony)
  assert.equal((await status()).karaoke.flacBytes, "backing".length + 4)
  assert.deepEqual(await post("claim", capabilities), { idle: true })
})

test("Legacy review cleanup requires explicit authorization and rechecks every pending report before expiry", async t => {
  const { mf, post, bucket, state, details } = await fixture(t)
  const original = await post("claim", capabilities)
  await post(base(original) + "finish", await upload(mf, original))
  const before = await details()
  const key = "audio/" + id(33)
  const bytes = Buffer.alloc(128)
  bytes.write("OggS")
  bytes.write("OpusHead\x01\x02", 28)
  await bucket.put(key, bytes)
  const rec = {
    generation: id(34), frames: 48000, source: [hash("source")], lossless: [hash("original")],
    original: { offset: 0, sizes: [128] },
    file: { size: 128, type: "audio/ogg", parts: [{ key, size: 128, digest: hash(bytes) }] },
  }
  const alarm = time => json(processor(mf, "fixture", [], { ...worker, "X-Alarm-Time": String(time) }))
  const now = Date.now()
  const requested = { recording: 1, retire: "unused" }
  const retire = () => post("recording/retire", requested)
  const pending = { id: id(35), songId, status: "pending" }
  await state(["recording", songId, rec])
  assert.equal((await alarm(now + 4000000)).due, undefined)
  assert.equal((await processor(mf, "recording/retire", requested, auth)).status, 401)
  await post("recording/retire", { recording: 1 }, 400)
  await state(["reports", pending.id, pending])
  assert.equal((await retire()).skipped.pending, 1)
  await state(["reports", pending.id], ["recording", songId, { ...rec, source: [hash("other")] }])
  assert.equal((await retire()).skipped.unsafe, 1)
  await state(["recording", songId, rec])
  await bucket.delete("source")
  assert.equal((await retire()).skipped.unsafe, 1)
  await bucket.put("source", "source")
  // Even a reference outside the song must prevent retiring a shared key.
  await state(["source", id(50), rec.file])
  assert.equal((await retire()).skipped.unsafe, 1)
  await state(["source", id(50)], ["recording", songId, rec])
  const result = await retire()
  assert.deepEqual([result.songs, result.chunks, result.bytes], [1, 1, 128])
  assert.equal((await retire()).songs, 0)
  const due = (await state()).due
  assert.ok(due.expires > now + 4000000)
  await state(["reports", pending.id, pending])
  const saved = await alarm(due.expires + 1)
  assert.deepEqual(saved.recording, rec)
  assert.ok(!saved.garbage.includes(key))
  await state(["reports", pending.id])
  assert.equal((await retire()).songs, 1)
  const expiry = (await state()).due.expires
  await alarm(expiry + 1)
  const after = await alarm(expiry + 1000)
  assert.equal(after.recording, undefined)
  assert.equal(await bucket.head(key), null)
  assert.ok(await bucket.head("source"))
  assert.ok(await bucket.head("kept"))
  for (const pack of Object.values(after.packs.files)) assert.ok(await bucket.head(pack.parts[0].key))
  assert.deepEqual((await details()).opus, before.opus)
})

test("Rebuilding damaged objects swaps both packs together and preserves authorized old ranges", async t => {
  const { mf, post, rebuild, state, details, range, status, bucket } = await fixture(t)
  const original = await post("opus/claim", capabilities)
  await post(base(original) + "finish", await upload(mf, original))
  const old = (await details()).opus.urls
  const { packs } = await state()
  const key = packs.files.low.parts[0].key
  await bucket.delete(packs.files.high.parts[0].key)
  assert.equal((await processor(mf, "opus/rebuild", { ...capabilities, version }, {})).status, 401)
  await post("opus/rebuild", { opus: 1, version }, 400)
  await state(["compactQueue", version, { expires: Date.now() + 50000 }])
  await rebuild(version, 409)
  await state(["compactQueue", version])
  const failed = await rebuild(version)
  await rebuild(version, 409)
  await post(base(failed) + "fail")
  await post(base(failed) + "progress", {}, 409)
  const replacement = await rebuild(version)
  const body = await upload(mf, replacement, 80)
  await post(base(replacement) + "finish", { ...body, opus: { ...body.opus, high: {} } }, 400)
  assert.deepEqual((await details()).opus.urls, old)
  assert.ok(!(await state()).garbage.includes(key))
  const before = await range(old.low)
  assert.equal(before.status, 206)
  await before.arrayBuffer()
  await post(base(replacement) + "finish", body)
  const current = (await details()).opus.urls
  assert.notEqual(current.low, old.low)
  assert.notEqual(current.high, old.high)
  assert.ok((await state()).garbage.includes(key))
  assert.equal((await status()).karaoke.lowBytes, 80)
  assert.equal((await range(old.low, id(8))).status, 403)
  for (const url of [old.low, current.low, current.high]) {
    const res = await range(url)
    assert.equal(res.status, 206)
    assert.equal(new Uint8Array(await res.arrayBuffer())[4], url === old.low ? 64 : 80)
  }
  await state(["retiringOpus", packs.generation, { version, files: packs.files, expires: 0 }])
  assert.equal((await range(old.low)).status, 404)
})

test("Historical replacements keep shared packs alive and an edit cancels a stale rebuild", async t => {
  const { mf, post, rebuild, state, details, edit, status } = await fixture(t)
  const original = await post("claim", capabilities)
  await post(base(original) + "finish", await upload(mf, original))
  const stale = await rebuild(version)
  const body = await upload(mf, stale)
  const chosen = (await edit()).opus
  await post(base(stale) + "finish", body, 409)
  const { active, packs, queue, owners } = await state()
  assert.notEqual(active, version)
  assert.deepEqual(queue, [])
  assert.deepEqual(owners, [2])
  const key = packs.files.low.parts[0].key
  const historical = await rebuild(version)
  assert.equal(historical.id, version)
  await post(base(historical) + "finish", await upload(mf, historical, 96))
  assert.deepEqual((await details()).opus, chosen)
  assert.ok(!(await state()).garbage.includes(key))
  assert.equal((await status()).karaoke.lowBytes, 64)
  const current = await rebuild(active)
  await post(base(current) + "finish", await upload(mf, current, 88))
  assert.ok((await state()).garbage.includes(key))
  assert.equal((await status()).karaoke.lowBytes, 88)
})

test("Invalid proofs block reconstruction and protected stems remain authoritative", async t => {
  const { mf, post, rebuild, state, input } = await fixture(t, { ...compacted, protectedAudio: true })
  await rebuild(version, 409)
  await state(["version", version, compacted], ["source", songId, flac])
  await rebuild(version, 409)
  const files = Object.fromEntries(stems.map(k => [k, flac]))
  await state(["version", version, { ...compacted, protectedAudio: true, files,
    recovery: { v: 1, source: [hash("source")], files: hashes(["original"]) },
  }])
  const job = await rebuild(version)
  assert.deepEqual(job.inputs, { lead: 4, backing: 4, instrumental: 4 })
  assert.equal(job.recovery, undefined)
  assert.equal((await input(job, "source")).status, 404)
  await post(base(job) + "finish", await upload(mf, job))
})

test("A lyric edit during a recording migration inherits the queue mode but never the lease", async t => {
  const { mf, post, state, edit } = await fixture(t, {
    ...compacted, opusOnly: false, compact: { lead: flac, original: flac },
  })
  const j = await post("claim", capabilities)
  await post(base(j) + "finish", await upload(mf, j))
  await state(["compactQueue", version, {
    songId, version, attempts: 1, recording: 1, worker: "mac", attempt: id(8), expires: Date.now() + 50000,
  }])
  await edit()
  const { active, queue } = await state()
  assert.equal(queue.length, 2)
  assert.deepEqual(queue.find(q => q.version === active), {
    songId, version: active, attempts: 0, expires: 0, recording: true,
  })
})

test("A single-track historical version with an incomplete tier pair recovers independently", async t => {
  const { mf, post, state, status, details } = await fixture(t)
  const older = id(7), generation = id(8)
  await state(
    ["version", older, {
      id: older, songId, lyrics: [], files: {}, opusOnly: true,
      recovery: { v: 1, source: [hash("source")], files: hashes(["original"]) },
    }],
    ["opusFiles", older, { generation, files: {
      low: { type: "audio/ogg", size: 4, parts: [{ key: "survivor", size: 4, digest: hash("OggS") }] },
    } }],
    ["opusIndex", older, { generation, v: 1, frames: 48000 }],
  )
  const claim = flags => post("opus/claim", { historical: true, ...flags })
  assert.deepEqual(await claim({ opus: 1 }), { idle: true })
  const historical = await claim(capabilities)
  assert.equal(historical.id, older)
  assert.deepEqual(historical.inputs, { source: 6 })
  assert.deepEqual(historical.recovery.files, hashes(["original"]))
  await post(base(historical) + "finish", await upload(mf, historical))
  assert.deepEqual(await claim(capabilities), { idle: true })
  assert.equal((await details()).opus, undefined)
  assert.equal((await status()).ready, 0)
  assert.ok((await state()).garbage.includes("survivor"))
  assert.deepEqual((await state()).queue, [])
})
