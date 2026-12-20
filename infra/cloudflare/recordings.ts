// The review recording is the unaltered original, shared by every revision
// of one song. Its lifetime follows reports, independently of repair jobs.
import type { Recording, Version } from "./library.ts"
import { busy, digests, present, sectionCount, verifyPacks } from "./compact.ts"
import { checkHeader, layout } from "./opus.ts"
import { type Asset, type Files, MB, collect, download, keys, publish, upload } from "./objects.ts"
import { type DB, type Doc, body, check, id, ok, valid, Problem } from "./state.ts"

const grace = 3600000, maxAttempts = 3, batch = 8
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const verified = (hashes?: string[]) => Array.isArray(hashes) && hashes.length > 0 &&
  hashes.every(h => typeof h === "string" && /^[a-f0-9]{64}$/.test(h))
type Work = {
  songId: string; version: string; attempts: number; expires: number
  attempt?: string; worker?: string; refresh?: boolean; previous?: string
  input?: { name: string; file: Asset; hashes: string[]; lossless: string[] }
}
type Due = { generation: string; expires: number; retries: number }

function pendingSongs(db: DB) {
  return db.sql.exec(
    "SELECT DISTINCT json_extract(value,'$.songId') AS songId FROM records INDEXED BY pending_by_song " +
    "WHERE scope='reports' AND json_extract(value,'$.status')='pending'",
  ).toArray().map(r => String(r.songId))
}

export function recordingStatus(db: DB, songId: string) {
  if (db.media("recording", songId)) return "ready"
  const j = db.get<Work>("recordingJob", songId)
  if (j && j.expires > Date.now()) return "processing"
  return j && j.attempts < maxAttempts ? "queued" : "failed"
}

export function enqueueRecording(db: DB, songId: string, version: string) {
  // A new report during grace reuses the same immutable URL. The object has
  // not been handed to the R2 garbage collector yet.
  db.del("recordingDue", songId)
  if (db.media("recording", songId)) return false
  const old = db.get<Work>("recordingJob", songId)
  if (old && (old.expires > Date.now() || old.attempts < maxAttempts)) return false
  if (old?.attempt) db.del("parts:" + old.attempt)
  db.put<Work>("recordingJob", songId, { songId, version, attempts: 0, expires: 0 })
  return true
}

export function cancelRecording(db: DB, songId: string) {
  const j = db.get<Work>("recordingJob", songId)
  if (j?.attempt) db.del("parts:" + j.attempt)
  db.del("recordingJob", songId)
  db.del("recordingDue", songId)
}

function schedule(db: DB, songId: string, generation: string, retries = 0) {
  const expires = Date.now() + (retries ? Math.min(grace, 60000 * 2 ** retries) : grace)
  db.put<Due>("recordingDue", songId, { generation, expires, retries })
  db.wake(expires)
}

export function reportClosed(db: DB, songId: string) {
  if (db.hasPendingReport(songId)) return
  cancelRecording(db, songId)
  const rec = db.media<Recording>("recording", songId)
  if (rec) schedule(db, songId, rec.generation)
}

function inputs(db: DB, j: Work) {
  const v = db.get<Version>("version", j.version)
  const source = db.get<Asset>("source", j.songId)
  check(v && v.songId === j.songId && source, "Recording unavailable", 409)
  const hashes = digests(source)
  if (v.files.original) {
    const original = v.files.original
    return { file: original, name: "original", hashes, lossless: digests(original) }
  }
  const proof = v.recovery
  check(proof?.v === 1 && same(proof.source, hashes) && verified(proof.files?.original),
    "Missing recording recovery", 409)
  return { file: source, name: "source", hashes, lossless: proof.files.original }
}

// One light original-only encode can run alongside the repair processor.
// No separator or corrected tracks participate in this job.
export function claimRecording(db: DB, worker: string, leaseTime: number, restore?: Work) {
  const now = Date.now()
  const jobs = db.all<Work>("recordingJob")
  if (jobs.some(j => j.worker === worker && j.expires > now)) return
  for (const j of restore ? [restore] : jobs) {
    if (j.expires > now) continue
    if (j.attempts >= maxAttempts) {
      if (j.attempt) {
        db.del("parts:" + j.attempt)
        db.put<Work>("recordingJob", j.songId, {
          songId: j.songId, version: j.version, attempts: maxAttempts, expires: 0,
        })
      }
      continue
    }
    const prior = db.media<Recording>("recording", j.songId)
    if (!db.hasPendingReport(j.songId) || (prior && !j.refresh)) {
      cancelRecording(db, j.songId)
      continue
    }
    const compact = db.get("compactQueue", j.version)
    if (compact?.recording && compact.expires > now) continue
    if (j.attempt) db.del("parts:" + j.attempt)
    let recipe
    try {
      recipe = inputs(db, j)
    } catch (e) {
      if (!(e instanceof Problem) || restore) throw e
      db.put("recordingJob", j.songId, { ...j, attempts: maxAttempts, expires: 0 })
      continue
    }
    const attempt = id()
    db.put<Work>("recordingJob", j.songId, {
      ...j, worker, attempt, attempts: j.attempts + 1, expires: now + leaseTime, previous: prior?.generation,
      // Pin the original across v3 compaction. Exactly matched originals
      // become a proof while their immutable chunks remain for one hour.
      input: recipe,
    })
    const { name, file, hashes, lossless } = recipe
    return {
      id: j.songId, attempt, recording: 1, inputs: { [name]: file.size },
      originalDigests: name === "original" ? lossless : undefined,
      recovery: name === "source" ? { v: 1, source: hashes, files: { original: lossless } } : undefined,
    }
  }
}

// Verify all versions sharing a recording before discarding the derivative.
// Capture immutable owners across R2 awaits. A changed snapshot defers GC.
async function safeToRelease(db: DB, songId: string, rec: Recording) {
  const source = db.get<Asset>("source", songId)
  const song = db.get("song", songId)
  const versions = () => db.sql.exec(
    "SELECT key,value FROM records INDEXED BY versions_by_song " +
    "WHERE scope='version' AND json_extract(value,'$.songId')=? ORDER BY key", songId,
  ).toArray()
  const rows = versions()
  check(song?.status === "ready" && rows.some(r => r.key === song.version) && source &&
    valid(rec.generation) && rec.file?.type === "audio/ogg" && verified(rec.lossless) &&
    verified(rec.source) && same(rec.source, digests(source)), "Unsafe recording", 409)
  const retired = new Set(keys({ recording: rec.file }))
  check(db.ownsRecording(songId, [...retired]), "Shared recording", 409)
  const separate = (files: Files) => check(keys(files).every(k => !retired.has(k)), "Shared recording", 409)
  separate({ source })
  layout({ original: rec.original }, ["original"], sectionCount(rec.frames), rec.file.size)
  await Promise.all([present(db, source), present(db, rec.file), checkHeader(db, rec.file)])
  const packs = new Map<string, string>()
  for (const row of rows) {
    const v: Version = JSON.parse(String(row.value))
    check(v.id === row.key && v.songId === songId && !v.compact && v.opusOnly && v.recovery?.v === 1 &&
      same(v.recovery.source, rec.source) && same(rec.lossless,
        v.files.original ? digests(v.files.original) : v.recovery.files?.original), "Unsafe original", 409)
    separate(v.files)
    for (const file of Object.values(v.files)) await present(db, file)
    const generation = await verifyPacks(db, v, rec.frames)
    const pair = db.media<{ files: Files; generation: string }>("opusFiles", v.id)
    check(pair && pair.generation === generation, "Pack changed", 409)
    packs.set(v.id, generation)
    separate(pair.files)
  }
  return () => db.ownsRecording(songId, [...retired]) &&
    same(rows, versions()) && same(source, db.get("source", songId)) &&
    same(rec, db.get("recording", songId)) && [...packs].every(([key, generation]) =>
      db.media<Doc>("opusFiles", key)?.generation === generation)
}

function occupied(db: DB, songId: string) {
  return busy(db, songId) || db.get("recordingJob", songId)?.expires > Date.now() || !!db.sql.exec(
    "SELECT 1 FROM records WHERE scope='compactQueue' AND json_extract(value,'$.expires')>? " +
    "AND json_extract(value,'$.songId')=? LIMIT 1", Date.now(), songId,
  ).toArray().length
}

// Pre-existing recordings are considered only on an explicit protected sweep.
// Cursor by immutable song ID so busy or unsafe rows never strand later pages.
async function retire(db: DB, after: string) {
  const rows = db.sql.exec(
    "SELECT key FROM records WHERE scope='recording' AND key>? ORDER BY key LIMIT ?", after, batch + 1,
  ).toArray()
  const skipped = { pending: 0, busy: 0, unsafe: 0, retiring: 0 }
  let songs = 0, bytes = 0, chunks = 0
  for (const row of rows.slice(0, batch)) {
    const songId = String(row.key)
    const rec = db.get<Recording>("recording", songId)
    if (!rec) continue
    if (db.hasPendingReport(songId)) { skipped.pending++; continue }
    if (db.get("recordingDue", songId)) { skipped.retiring++; continue }
    if (occupied(db, songId)) { skipped.busy++; continue }
    let unchanged
    try {
      unchanged = await safeToRelease(db, songId, rec)
    } catch (e) {
      if (!(e instanceof Problem)) throw e
      skipped.unsafe++
      continue
    }
    db.tx(() => {
      if (db.hasPendingReport(songId)) { skipped.pending++; return }
      if (db.get("recordingDue", songId)) { skipped.retiring++; return }
      if (occupied(db, songId) || !unchanged()) { skipped.busy++; return }
      schedule(db, songId, rec.generation)
      songs++
      bytes += rec.file.size
      chunks += rec.file.parts.length
    })
  }
  const done = rows.length <= batch
  return ok({ songs, bytes, chunks, skipped, done, after: done ? null : rows[batch - 1].key })
}

export async function expireRecordings(db: DB) {
  const due = db.sql.exec(
    "SELECT key,value FROM records WHERE scope='recordingDue' AND json_extract(value,'$.expires')<=? " +
    "ORDER BY json_extract(value,'$.expires') LIMIT ?", Date.now(), batch,
  ).toArray()
  for (const row of due) {
    const songId = String(row.key)
    const expected: Due = JSON.parse(String(row.value))
    const rec = db.get<Recording>("recording", songId)
    if (!rec || rec.generation !== expected.generation || db.hasPendingReport(songId)) {
      db.del("recordingDue", songId)
      continue
    }
    const defer = () => {
      if (!same(expected, db.get("recordingDue", songId))) return
      if (expected.retries < 6) schedule(db, songId, rec.generation, expected.retries + 1)
      else db.del("recordingDue", songId)
    }
    if (occupied(db, songId)) { defer(); continue }
    let unchanged
    try {
      unchanged = await safeToRelease(db, songId, rec)
    } catch (e) {
      if (!(e instanceof Problem)) throw e
      defer()
      continue
    }
    db.tx(() => {
      if (!same(expected, db.get("recordingDue", songId))) return
      if (db.hasPendingReport(songId)) return db.del("recordingDue", songId)
      if (occupied(db, songId) || !unchanged()) return defer()
      db.del("recordingDue", songId)
      db.del("recording", songId)
      db.retire(keys({ recording: rec.file }), Date.now())
    })
  }
  const next = db.sql.exec(
    "SELECT json_extract(value,'$.expires') AS expires FROM records WHERE scope='recordingDue' " +
    "ORDER BY json_extract(value,'$.expires') LIMIT 1",
  ).toArray()[0]
  if (next) db.wake(Number(next.expires))
}

function summary(db: DB) {
  const counts = db.sql.exec(
    "SELECT count(*) AS recordings,coalesce(sum(json_extract(value,'$.file.size')),0) AS bytes," +
    "(SELECT count(*) FROM records WHERE scope='recordingDue') AS retiring FROM records WHERE scope='recording'",
  ).one()
  const pending = pendingSongs(db)
  const states = { queued: 0, processing: 0, ready: 0, failed: 0 }
  for (const songId of pending) states[recordingStatus(db, songId)]++
  return ok({ ...counts, pending: pending.length, ...states })
}

export async function recordingRequest(db: DB, req: Request, path: string, worker: string, leaseTime: number) {
  if (path === "status" && req.method === "GET") return summary(db)
  if (["claim", "rebuild", "seed", "retire"].includes(path) && req.method === "POST") {
    const p = await body(req, 4096)
    check(p.recording === 1)
    if (path === "retire") {
      check(p.retire === "unused" && (p.after == null || valid(p.after)))
      return retire(db, p.after ?? "")
    }
    return db.tx(() => {
      if (path === "claim") return ok(claimRecording(db, worker, leaseTime) ?? { idle: true })
      if (path === "seed") {
        const pending = pendingSongs(db)
        let added = 0
        for (const songId of pending) {
          const s = db.get("song", songId)
          if (s?.version && enqueueRecording(db, songId, s.version)) added++
        }
        return ok({ pending: pending.length, added })
      }
      check(valid(p.version))
      const v = db.get<Version>("version", p.version)
      check(v && db.hasPendingReport(v.songId) && !(db.get("recordingJob", v.songId)?.expires > Date.now()),
        "No pending recording", 409)
      cancelRecording(db, v.songId)
      const lease = claimRecording(db, worker, leaseTime, {
        songId: v.songId, version: v.id, attempts: 0, expires: 0, refresh: true,
      })
      check(lease, "Recording unavailable", 409)
      return ok(lease)
    })
  }
  const [songId, attempt, op, file, index, ...extra] = path.split("/")
  check(valid(songId) && valid(attempt) && !extra.length)
  const group = "parts:" + attempt
  const leased = () => {
    const j = db.get<Work>("recordingJob", songId)
    check(j && j.attempt === attempt && j.worker === worker && j.expires > Date.now(), "Lease expired", 409)
    return j
  }
  const j = leased()
  if (file) {
    if (op === "input" && req.method === "GET" && !index) {
      const current = j.input
      check(current && file === current.name, "Input unavailable", 404)
      return download(db, current.file, req)
    }
    check(file === "recording")
    if (op === "verify" && req.method === "GET" && !index) {
      const parts = db.get<Asset["parts"]>(group, file)
      check(parts?.length)
      return download(db, { parts, type: "audio/ogg", size: parts.reduce((n, c) => n + c.size, 0) }, req)
    }
    check(op === "output" && req.method === "PUT" && index && /^\d+$/.test(index))
    return upload(db, req, group, file, Number(index), 32 * MB, leased)
  }
  check(!index && req.method === "POST")
  const p = await body(req, 48 * 1024)
  if (op === "progress" || op === "fail") return db.tx(() => {
    const live = leased()
    if (op === "fail") db.del(group)
    live.expires = op === "fail" ? 0 : Date.now() + leaseTime
    db.put("recordingJob", songId, live)
    db.put("worker", worker, { at: Date.now() })
    return ok()
  })
  check(op === "finish" && Number.isSafeInteger(p.size) && p.size > 0)
  const asset = collect(db, group, "recording", "audio/ogg", p.size)
  check(same(p.readback, digests(asset)), "Recording readback mismatch", 422)
  const s = db.get("song", songId)
  check(s && s.status === "ready" && Number.isSafeInteger(p.frames) && p.frames > 0 && p.frames <= 1200 * 48000 &&
    Math.abs(p.frames / 48000 - s.duration) < 0.1, "Recording timing mismatch", 422)
  const original = layout({ original: p.recording }, ["original"], sectionCount(p.frames), asset.size).original
  await checkHeader(db, asset)
  return db.tx(() => {
    const live = leased()
    const { hashes, lossless } = inputs(db, live)
    const prior = db.get<Recording>("recording", songId)
    check(db.hasPendingReport(songId) && same(db.get(group, "recording"), asset.parts) &&
      prior?.generation === live.previous, "Recording changed", 409)
    check(same(p.lossless, lossless) && same(live.input?.lossless, lossless) &&
      same(live.input?.hashes, hashes), "Original mismatch", 422)
    const index = db.media<Doc>("opusIndex", live.version)
    if (index) check(index.frames === p.frames, "Different duration", 409)
    if (prior) {
      check(live.refresh && same(prior.source, hashes) && same(prior.lossless, lossless) &&
        prior.frames === p.frames, "Different source recording", 409)
      check(db.ownsRecording(songId, keys({ file: prior.file })), "Shared recording", 409)
      const expires = Date.now() + grace
      db.put("retiringRecording", prior.generation, { songId, file: prior.file, expires })
      db.retire(keys({ file: prior.file }), expires)
    }
    publish(db, { recording: asset })
    db.put<Recording>("recording", songId, {
      generation: id(), file: asset, original, frames: p.frames, source: hashes, lossless,
    })
    cancelRecording(db, songId)
    return ok()
  })
}
