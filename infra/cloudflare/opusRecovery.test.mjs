import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { claim, json, origin, processor, processorEnv, worker } from "./runtime.mjs"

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

test("A pending legacy language report retries exactly once on its original machine draft", async t => {
  const { mf, state, post } = await fixture(t, { ...compacted, lyricsDraft: true })
  const job = id(44), issue = id(45), note = "lyrics in english, should be in Croatian"
  const report = { id: issue, songId, job, note, reason: "wrong_words", status: "pending" }
  const repair = { id: job, songId, note, reasons: ["wrong_words"], status: "unchanged", original: version }
  const path = "repair/retry-language"
  await state(["repair", job, repair], ["reports", issue, { ...report, status: "approved" }])
  await post(path, { job }, 409)
  await state(["reports", issue, report], ["repair", job, { ...repair, original: id(47) }])
  await post(path, { job }, 409)
  await state(["repair", job, repair])
  await post(path, { job, targetLanguage: "en" }, 400)
  await post(path, { job })
  await post(path, { job }, 409)
  const leased = await claim(mf, { compact: 3, cpuRecovery: 1, languageRepair: 1 })
  assert.equal(leased.id, job)
  assert.equal(leased.repair.targetLanguage, "hr")
  await post(base(leased) + "finish", {})
  await post(path, { job }, 409)
})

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
  await post("opus/repack", { repack: 1, version: older }, 409)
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

const receipt = ({ index, files }) => ({
  generation: index.generation, frames: index.frames, verified: 1,
  inputs: { low: files.low.hashes, high: files.high.hashes },
})
const repack = (post, target = version, status) => post("opus/repack", { repack: 1, version: target }, status)

test("Verified repack swaps both tiers, preserves old grants, rejects missing proofs and removes only old packs", async t => {
  const { mf, post, state, details, bucket, range, status } = await fixture(t)
  const initial = await post("opus/claim", capabilities)
  await post(base(initial) + "finish", await upload(mf, initial))
  const old = (await details()).opus.urls
  const listing = { repack: 1, list: true }
  assert.equal((await processor(mf, "opus/repack", listing, auth)).status, 401)
  assert.deepEqual((await post("opus/repack", listing)).versions, [{ version, historical: false }])
  const job = await repack(post)
  const path = base(job)
  const previous = (await state()).packs
  assert.deepEqual(await repack(post), { skipped: "busy" })
  const next = id(44), nextVersion = id(45)
  await state(["song", next, { id: next, status: "ready", duration: 1, version: nextVersion }],
    ["version", nextVersion, { id: nextVersion, songId: next, files: { original: flac } }])
  const foreground = await post("claim", capabilities)
  assert.equal(foreground.id, next)
  await post(base(foreground) + "fail")
  const read = (op, k) => mf.dispatchFetch(origin + "/processor/v2/" + path + op + "/" + k, { headers: worker })
  assert.equal((await read("input", "source")).status, 400)
  assert.equal((await read("peer", "low")).status, 404)
  const { files, opus } = await upload(mf, { ...initial, ...job }, 54)
  const proof = { ...receipt(job.before), files, index: opus, readback: {} }
  for (const tier of ["low", "high"]) {
    assert.equal(hash(Buffer.from(await (await read("input", tier)).arrayBuffer())), proof.inputs[tier][0])
    proof.readback[tier] = [hash(Buffer.from(await (await read("verify", tier)).arrayBuffer()))]
  }
  const finish = (changes, code) => post(path + "finish", { ...proof, ...changes }, code)
  await finish({ frames: 48001 }, 400)
  await finish({ inputs: {} }, 422)
  await finish({ readback: { high: proof.readback.high } }, 422)
  await finish({ share: true }, 400)
  await finish({ index: { ...opus, low: { ...opus.low, guide: opus.low.original } } }, 400)
  assert.deepEqual((await details()).opus.urls, old)
  const saved = await finish({})
  assert.deepEqual(saved, { saved: 160, shared: false })
  const active = (await details()).opus.urls
  assert.notEqual(active.low, old.low)
  assert.equal((await status()).karaoke.lowBytes, 54)
  assert.deepEqual(await repack(post), { skipped: "packed" })
  assert.deepEqual((await post("opus/repack", listing)).versions, [])
  assert.equal((await range(old.low, id(99))).status, 403)
  for (const url of [old.low, old.high, active.low, active.high]) {
    const res = await range(url)
    assert.equal(res.status, 206)
    assert.equal(new Uint8Array(await res.arrayBuffer())[4], Object.values(old).includes(url) ? 64 : 54)
  }
  const { garbage, packs } = await state()
  const keys = p => Object.values(p.files).flatMap(f => f.parts.map(c => c.key)).sort()
  assert.deepEqual(garbage.sort(), keys(previous))
  const later = Date.now() + 3700000
  await json(processor(mf, "fixture", [], { ...worker, "X-Alarm-Time": String(later) }))
  await state(["active", owner, { id: id(6), session: id(5), song: songId, at: later }])
  for (const key of keys(previous)) assert.equal(await bucket.head(key), null)
  for (const key of ["source", "kept", ...keys(packs)]) assert.ok(await bucket.head(key))
  assert.equal((await range(old.low)).status, 404)
})

test("Only a verified same-song historical pack can share a current generation", async t => {
  const { mf, post, state, details, rebuild } = await fixture(t)
  const current = await post("claim", capabilities)
  await post(base(current) + "finish", { ...await upload(mf, current), packed: 1 })
  const active = (await details()).opus
  const prior = id(7)
  await state(["version", prior, { ...compacted, id: prior }])
  const original = await rebuild(prior)
  await post(base(original) + "finish", await upload(mf, original, 72))
  const job = await repack(post, prior)
  assert.equal(job.id, prior)
  const proof = { ...receipt(job.before), share: true, peer: job.peer.index.generation, readback: receipt(job.peer).inputs }
  const finish = (changes, code) => post(base(job) + "finish", { ...proof, ...changes }, code)
  await finish({ peer: id(77) }, 400)
  await finish({ readback: proof.inputs }, 422)
  await state(["version", prior, { ...compacted, id: prior, protectedAudio: true }])
  await finish({}, 409)
  assert.deepEqual((await state()).garbage, [])
  await state(["version", prior, { ...compacted, id: prior }])
  assert.deepEqual(await finish({}), { shared: true, saved: 1152 })
  assert.deepEqual((await state()).owners, [2])
  assert.deepEqual((await details()).opus, active)
  const key = (await state()).packs.files.low.parts[0].key
  const replaced = await rebuild(version)
  await post(base(replaced) + "finish", await upload(mf, replaced, 92))
  assert.ok(!(await state()).garbage.includes(key))
  const last = await rebuild(prior)
  await post(base(last) + "finish", await upload(mf, last, 80))
  assert.ok((await state()).garbage.includes(key))
})

test("Shared chunks, source changes and concurrent edits protect existing audio during repacking", async t => {
  const { mf, post, state, edit, details } = await fixture(t)
  const initial = await post("claim", capabilities)
  await post(base(initial) + "finish", await upload(mf, initial))
  const { packs } = await state()
  await state(["source", songId, flac])
  await repack(post, version, 409)
  await state(["source", songId, source])
  const j = await repack(post)
  await state(["cover", songId, packs.files.low])
  const { files, opus } = await upload(mf, { ...initial, ...j }, 54)
  const data = await mf.dispatchFetch(origin + "/processor/v2/" + base(j) + "verify/low", { headers: worker })
  const digests = [hash(Buffer.from(await data.arrayBuffer()))]
  const proof = { ...receipt(j.before), files, index: opus, readback: { low: digests, high: digests } }
  await post(base(j) + "finish", proof, 409)
  await state(["cover", songId])
  await edit()
  await post(base(j) + "finish", proof, 409)
  assert.deepEqual(await repack(post), { skipped: "shared" })
  assert.deepEqual((await details()).opus.high, j.before.index.high)
  assert.ok(!(await state()).garbage.includes(packs.files.low.parts[0].key))
})
