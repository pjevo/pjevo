import type { Recording, Version } from "./library.ts"
import { checkHeader, layout } from "./opus.ts"
import { type Asset, type Files, BLOCK, keys, collect, upload, download, publish } from "./objects.ts"
import { type DB, type Doc, body, check, id, ok, valid } from "./state.ts"

const names = ["original", "lead", "backing", "instrumental", "harmony", "doubles"]
const grace = 3600000
const maxMp3 = 20 * 1024 ** 2
type Work = {
  songId: string
  version: string
  attempts: number
  expires: number
  attempt?: string
  worker?: string
  protectedAudio?: boolean
  cpu?: boolean
  recording?: boolean
  retention?: boolean
  refresh?: boolean
  matched?: string[]
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
export function digests(file: Asset) {
  if (file.sourceHashes) {
    check(file.sourceHashes.length === Math.ceil(file.size / BLOCK) &&
      file.sourceHashes.every(h => /^[a-f0-9]{64}$/.test(h)), "Invalid source checksums", 422)
    return file.sourceHashes
  }
  check(file.parts.length && file.parts.every((p, i) =>
    /^[a-f0-9]{64}$/.test(p.digest) && (i === file.parts.length - 1 || p.size === BLOCK)
  ), "Missing checksum", 422)
  return file.parts.map(p => p.digest)
}
const missing = (v: Version) => Object.keys(v.files).filter(k => !v.compact?.[k])
export function busy(db: DB, songId: string) {
  return db.all("jobs").some(j => j.songId === songId && j.phase === "leased")
    || db.all("opusJob").some(j => j.songId === songId && j.expires > Date.now())
    || !!db.get("instrumentalScan", songId)
}

// The processor can only request existing versions with both Opus packs.
// Enqueue the old library explicitly once. New pack publication enqueues itself.
export function seedCompact(db: DB, recording = false) {
  db.sql.exec(
    "INSERT OR IGNORE INTO records(scope,key,value) " +
    "SELECT 'compactQueue',v.key,json_object('songId',json_extract(v.value,'$.songId')," +
    "'version',v.key,'attempts',0,'expires',0,'recording',?) FROM records v " +
    "JOIN records p ON p.scope='opusFiles' AND p.key=v.key " +
    "WHERE v.scope='version' AND json_extract(v.value,'$.opusOnly') IS NOT 1 " +
    "AND (? OR json_type(v.value,'$.compact') IS NULL)", Number(recording), Number(recording)
  )
  // rowsWritten includes the secondary index as well as each new version.
  return ok({ added: db.sql.exec("SELECT changes() AS added").one().added })
}

export function compactStatus(db: DB) {
  const queue = db.sql.exec(
    "SELECT count(*) remaining,coalesce(sum(json_extract(value,'$.expires')>?),0) active," +
    "coalesce(sum(json_extract(value,'$.attempts')>=3 AND json_extract(value,'$.expires')<=?),0) failed " +
    "FROM records WHERE scope='compactQueue'", Date.now(), Date.now()
  ).one()
  const counts = db.sql.exec(
    "SELECT count(*) versions, count(json_extract(value,'$.compact.original')) compact," +
    "count(json_extract(value,'$.recovery.files.original')) originals," +
    "count(json_extract(value,'$.opusOnly')) opusOnly," +
    "(SELECT count(*) FROM records WHERE scope='recording') recordings," +
    "count(json_extract(value,'$.recovery.files.lead')) leads," +
    "count(json_extract(value,'$.files.lead')) keptLeads," +
    "coalesce(sum(json_extract(value,'$.recovery.cpu')=1),0) cpuRecovered," +
    "coalesce(sum(json_extract(value,'$.recovery.cpu')=0),0) cpuKept " +
    "FROM records WHERE scope='version'"
  ).one()
  return ok({ ...counts, ...queue })
}

// A manual retry covers recordings separated on CPU before acceleration.
// Only select fully published, uncorrected versions with all their separated
// masters intact. An explicit false records a completed, differing retry.
function cpuCandidates(db: DB) {
  return db.sql.exec(
    "SELECT key,json_extract(value,'$.songId') songId FROM records v WHERE scope='version' " +
    "AND json_type(value,'$.recovery.files.original')='array' " +
    "AND json_type(value,'$.recovery.cpu') IS NULL AND json_extract(value,'$.protectedAudio') IS NOT 1 " +
    "AND json_extract(value,'$.opusOnly') IS NOT 1 " +
    "AND json_type(value,'$.files.lead')='object' AND json_type(value,'$.files.backing')='object' " +
    "AND json_type(value,'$.files.instrumental')='object' AND json_type(value,'$.compact.lead')='object' " +
    "AND NOT EXISTS(SELECT 1 FROM records w WHERE w.scope='compactQueue' AND w.key=v.key) LIMIT 12"
  ).toArray().map(row => ({
    songId: String(row.songId), version: String(row.key), cpu: true, attempts: 0, expires: 0,
  }))
}

export function claimCompact(db: DB, worker: string, now: number, leaseTime: number, cpu = false, mode = 1, restore?: Work) {
  const recording = mode === 2, retention = mode === 3
  const pending = restore ? [restore] : db.sql.exec(
    "SELECT value FROM records WHERE scope='compactQueue' AND json_extract(value,'$.expires')<=? " +
    "AND json_extract(value,'$.attempts')<3 AND coalesce(json_extract(value,'$.cpu'),0)=? " +
    "AND (coalesce(json_extract(value,'$.recording'),0)=0 OR ?) " +
    "ORDER BY json_extract(value,'$.expires') LIMIT 12", now, Number(cpu), Number(recording || retention)
  ).toArray().map(row => JSON.parse(String(row.value)) as Work)
  if (cpu && !pending.length) pending.push(...cpuCandidates(db))
  for (const j of pending) {
    if (busy(db, j.songId)) continue
    // Older agents must not repopulate review audio for every new import.
    if (recording && !db.hasPendingReport(j.songId)) continue
    if (recording && db.get("recordingJob", j.songId)?.expires > now) continue
    if (j.refresh && !restore) {
      if (j.attempt) db.del("parts:" + j.attempt)
      db.del("compactQueue", j.version)
      continue
    }
    const v = db.get<Version>("version", j.version)
    const source = db.get<Asset>("source", j.songId)
    if (!v || (v.opusOnly && !j.refresh) || v.songId !== j.songId || !source || (!cpu && mode === 1 && !missing(v).length) ||
        !source.parts.length || (!source.sourceHashes && source.parts.some(p => !/^[a-f0-9]{64}$/.test(p.digest)))) {
      db.del("compactQueue", j.version)
      continue
    }
    const repair = db.all("repair").find(r => r.songId === v.songId && r.fixed === v.id)
    const prior = repair && db.get<Version>("version", repair.original)
    const protectedAudio = !!(v.protectedAudio || repair && (
      repair.previewAudio || !prior || prior.protectedAudio ||
      (!prior.compact && !same(prior.files.lead, v.files.lead))
    ))
    const slots = j.refresh ? [] : cpu ? Object.keys(v.files) : missing(v)
    if (cpu && (protectedAudio || !v.recovery?.files.original || v.recovery.cpu !== undefined ||
        !slots.every(k => k !== "original" && v.compact?.[k] && !v.recovery?.files[k]))) continue
    const inputs: Record<string, number> = { source: source.size }
    let recovery, originalDigests
    if (recording && !slots.includes("original")) {
      if (v.files.original) {
        inputs.original = v.files.original.size
        originalDigests = digests(v.files.original)
      } else {
        const proof = v.recovery
        if (!proof?.files.original?.length || !same(proof.source, digests(source))) {
          db.put("compactQueue", j.version, { ...j, attempts: 3, expires: 0 })
          continue
        }
        recovery = { v: 1, source: proof.source, files: { original: proof.files.original } }
      }
    }
    if (j.attempt) db.del("parts:" + j.attempt)
    const attempt = id()
    db.put<Work>("compactQueue", j.version, {
      songId: j.songId, version: j.version, attempts: j.attempts + 1,
      attempt, worker, expires: now + leaseTime, protectedAudio, cpu: j.cpu, recording, retention, refresh: j.refresh,
    })
    return {
      id: v.id, attempt, compact: mode, inputs,
      slots, protectedAudio, cpu: j.cpu, recovery, originalDigests,
    }
  }
}

// No audio or model code runs in the request path for a listener. Only
// the offline repair lease gets a reconstruction recipe and its checksums.
export function repairInput(db: DB, v: Version) {
  const required = names.slice(0, 4)
  const files: Files = Object.fromEntries(required.filter(k => v.files[k]).map(k => [k, v.files[k]]))
  const restore = required.filter(k => !v.files[k])
  if (!restore.length) return { files, recovery: undefined }
  const source = db.get<Asset>("source", v.songId)
  const proof = v.recovery
  check(source && proof?.v === 1 && same(proof.source, digests(source)) &&
    restore.every(k => proof.files[k]?.length), "Version cannot be restored", 409)
  return {
    files: { ...files, source } as Files,
    recovery: { v: 1, source: proof.source, cpu: proof.cpu || undefined,
      files: Object.fromEntries(restore.map(k => [k, proof.files[k]])) },
  }
}

export async function present(db: DB, file: Asset) {
  check(file.parts.length && file.parts.reduce((n, p) => n + p.size, 0) === file.size, "Incomplete audio", 422)
  for (const part of file.parts) {
    const obj = await db.env.LIBRARY.head(part.key)
    check(obj && obj.size === part.size, "Missing audio object", 422)
  }
}

export const sectionCount = (frames: number) => 1 + Math.max(0, Math.ceil((frames - 72000) / 192000))
export async function verifyPacks(db: DB, v: Version, frames: number) {
  const packs = db.media<{ generation: string; files: Files }>("opusFiles", v.id)
  const manifest = db.media<Doc>("opusIndex", v.id)
  check(packs && valid(packs.generation) && manifest?.v === 1 &&
    manifest.generation === packs.generation && manifest.frames === frames &&
    Number.isSafeInteger(frames) && frames > 0 && frames <= 1200 * 48000, "Opus required", 409)
  const slots = new Set(["original", ...Object.keys(v.files), ...Object.keys(v.recovery?.files ?? {}),
    ...Object.keys(v.compact ?? {})])
  if (slots.has("lead")) for (const s of ["karaoke", "guide"]) slots.add(s)
  await Promise.all(["low", "high"].map(async tier => {
    const f = packs.files[tier]
    check(f, "Missing Opus pack", 409)
    layout(manifest[tier], [...slots], sectionCount(frames), f.size)
    await present(db, f)
    await checkHeader(db, f)
  }))
  return packs.generation
}

async function verifyPlayback(db: DB, v: Version, slots: string[], files: Files, frames: number) {
  await verifyPacks(db, v, frames)
  await Promise.all(slots.map(async k => {
    const f = files[k]
    check(f.size === (Math.ceil(frames / 1152) + 1) * 384, "MP3 duration mismatch", 422)
    const header = await db.env.LIBRARY.get(f.parts[0].key, { range: { offset: 0, length: 6 } })
    check(header, "Missing MP3", 422)
    const h = new Uint8Array(await header.arrayBuffer())
    check(h.length === 6 && h[0] === 255 && h[1] === 251 && h[2] === 148 &&
      h[3] < 128 && !h[4] && !(h[5] & 128), "Invalid compatibility audio", 422)
  }))
}

function commit(db: DB, v: Version, j: Work, source: Asset, files: Files) {
  const retired: Files = {}
  const recovery: NonNullable<Version["recovery"]> = v.recovery ?? { v: 1, source: digests(source), files: {} }
  check(same(recovery.source, digests(source)), "Source changed", 409)
  if (j.cpu) {
    check(!v.protectedAudio && !j.protectedAudio && recovery.cpu === undefined)
    recovery.cpu = !!j.matched?.length
  }
  for (const k of j.matched!) {
    check(!j.protectedAudio || k === "original")
    recovery.files[k] = digests(v.files[k])
    retired[k] = v.files[k]
    delete v.files[k]
  }
  if (j.recording || j.retention) v.opusOnly = true
  else v.compact = { ...v.compact, ...files }
  v.recovery = recovery
  if (j.protectedAudio) v.protectedAudio = true
  publish(db, files)
  db.put("version", v.id, v)
  // Immutable chunks can be shared by a lyric edit or by a repaired
  // version of the same recording. Only the last owner retires each key.
  const expires = Date.now() + grace
  const unused = new Set(keys(retired))
  if (unused.size) {
    for (const row of db.sql.exec(
      "SELECT json_extract(value,'$.files') files FROM records " +
      "WHERE scope='version' AND json_extract(value,'$.songId')=?", v.songId
    ).toArray()) {
      for (const key of keys(JSON.parse(String(row.files)))) unused.delete(key)
    }
    for (const part of source.parts) unused.delete(part.key)
    const old = db.get("retiringAudio", v.id)
    // Both passes keep the original grace deadline for pre-migration tabs.
    // Preserve all unexpired legacy URLs if a CPU pass finishes early.
    if (!j.cpu || old?.expires > Date.now()) db.put("retiringAudio", v.id, {
      files: { ...old?.files, ...retired }, expires: old?.expires ?? expires,
    })
    db.retire([...unused], expires)
  }
  db.del("parts:" + j.attempt)
  db.del("compactQueue", v.id)
  return ok({ recovered: j.matched, retained: Object.keys(v.files), retiringChunks: unused.size })
}

// An explicit, separate post-rollout step. Switching playback never deletes
// an MP3. Recheck both immutable packs, the source and recovery receipts
// before retiring any shared objects, and leave old tab URLs valid for an hour.
async function retireMp3(db: DB) {
  const targets = db.sql.exec(
    "SELECT key FROM records WHERE scope='version' AND json_extract(value,'$.opusOnly')=1 " +
    "AND json_type(value,'$.compact')='object' LIMIT 8",
  ).toArray()
  let versions = 0, chunks = 0, bytes = 0
  for (const { key } of targets) {
    const v = db.get<Version>("version", String(key))
    if (!v?.opusOnly || !v.compact || busy(db, v.songId)) continue
    const source = db.get<Asset>("source", v.songId)
    const rec = db.get<Recording>("recording", v.songId)
    check(source && rec && valid(rec.generation) && v.recovery?.v === 1 && same(rec.source, digests(source)) &&
      same(v.recovery.source, rec.source) &&
      same(rec.lossless, v.files.original ? digests(v.files.original) : v.recovery.files.original),
      "Missing recording recovery", 409)
    for (const [k, f] of Object.entries(v.compact)) {
      check(names.includes(k) && f.type === "audio/mpeg" &&
        (v.files[k] || (v.recovery.files[k]?.length && (!v.protectedAudio || k === "original"))),
        "Missing lossless recovery", 409)
    }
    const generation = await verifyPacks(db, v, rec.frames)
    layout({ original: rec.original }, ["original"], sectionCount(rec.frames), rec.file.size)
    await Promise.all([source, rec.file, ...Object.values(v.files)].map(f => present(db, f)))
    await checkHeader(db, rec.file)
    db.tx(() => {
      check(!busy(db, v.songId) && same(v, db.get("version", v.id)) &&
        same(source, db.get("source", v.songId)) && same(rec, db.get("recording", v.songId)) &&
        db.media<Doc>("opusFiles", v.id)?.generation === generation, "Inputs changed", 409)
      const files = v.compact!
      delete v.compact
      db.put("version", v.id, v)
      const expires = Date.now() + grace
      db.put("retiringMp3", v.id, { files, expires })
      const unused = new Map(Object.values(files).flatMap(f => f.parts).map(p => [p.key, p.size]))
      for (const row of db.sql.exec(
        "SELECT json_extract(value,'$.compact') AS files FROM records WHERE scope='version' " +
        "AND json_extract(value,'$.songId')=? AND json_type(value,'$.compact')='object'", v.songId
      ).toArray()) {
        for (const k of keys(JSON.parse(String(row.files)))) unused.delete(k)
      }
      for (const k of keys({ ...v.files, source, recording: rec.file })) unused.delete(k)
      db.retire([...unused.keys()], expires)
      versions++
      chunks += unused.size
      for (const size of unused.values()) bytes += size
    })
  }
  return ok({ versions, chunks, bytes, done: targets.length === 0 })
}

export async function compactRequest(db: DB, req: Request, path: string, worker: string, leaseTime: number) {
  if (path === "status" && req.method === "GET") return compactStatus(db)
  if (path === "rebuild" && req.method === "POST") {
    const p = await body(req, 4096)
    check(p.compact === 2 && valid(p.version))
    return db.tx(() => {
      const v = db.get<Version>("version", p.version)
      const old = db.get<Work>("compactQueue", p.version)
      check(v?.opusOnly && (!old || (old.refresh && old.expires <= Date.now())), "Version unavailable", 409)
      if (old?.attempt) db.del("parts:" + old.attempt)
      const lease = claimCompact(db, worker, Date.now(), leaseTime, false, 2, {
        version: v.id, songId: v.songId, attempts: 0, expires: 0, recording: true, refresh: true,
      })
      check(lease, "Recording unavailable", 409)
      return ok(lease)
    })
  }
  if (path === "retire" && req.method === "POST") {
    const options = await body(req, 4096)
    check(options.compact === 2 && options.retire === "mp3")
    return retireMp3(db)
  }
  if ((path === "seed" || path === "claim") && req.method === "POST") {
    const options = await body(req, 4096)
    const modern = options.compact === 2 || options.compact === 3
    check(options.compact === 1 || (modern && !options.cpu))
    return db.tx(() => path === "seed" ? seedCompact(db, modern) :
      ok(claimCompact(db, worker, Date.now(), leaseTime, options.cpu === true, options.compact) ?? { idle: true }))
  }
  const [key, attempt, op, file, index, ...extra] = path.split("/")
  check(valid(key) && valid(attempt) && !extra.length)
  const group = "parts:" + attempt
  const leased = () => {
    const j = db.get<Work>("compactQueue", key)
    check(j && j.attempt === attempt && j.worker === worker && j.expires > Date.now(), "Lease expired", 409)
    const v = db.get<Version>("version", key)
    const source = db.get<Asset>("source", j.songId)
    check(v && source && v.songId === j.songId, "Version unavailable", 409)
    return { j, v, source }
  }
  const { j, v, source } = leased()
  const slots = j.refresh ? [] : j.cpu ? Object.keys(v.files) : missing(v)
  check((slots.length || j.recording || j.retention) && slots.every(k => names.includes(k) && v.files[k].type === "audio/flac"))
  if (file) {
    if (op === "input" && req.method === "GET" && !index) {
      if (file === "source") return download(db, source, req)
      if (j.recording && file === "original" && v.files.original && !slots.includes(file))
        return download(db, v.files.original, req)
      check(!j.cpu && !j.retention && slots.includes(file) && j.matched && !j.matched.includes(file))
      return download(db, v.files[file], req)
    }
    check(!j.cpu && !j.retention && (j.recording ? file === "recording" : slots.includes(file)) && j.matched)
    if (op === "verify" && req.method === "GET" && !index) {
      const parts = db.get<Asset["parts"]>(group, file)
      check(parts?.length)
      return download(db, { parts, type: j.recording ? "audio/ogg" : "audio/mpeg", size: parts.reduce((n, c) => n + c.size, 0) }, req)
    }
    check(op === "output" && req.method === "PUT" && index && /^\d+$/.test(index))
    return upload(db, req, group, file, Number(index), j.recording ? 32 * 1024 ** 2 : maxMp3, leased)
  }
  check(!index && req.method === "POST")
  const p = await body(req, 48 * 1024)
  if (op !== "finish") return db.tx(() => {
    const { j, v, source } = leased()
    if (op === "prove") {
      check(!j.cpu && !j.matched && same(p.source, digests(source)) && p.files, "Source mismatch", 422)
      j.matched = slots.filter(k => (!j.protectedAudio || k === "original") && same(p.files[k], digests(v.files[k])))
      db.put("compactQueue", key, j)
      const keep = slots.filter(k => !j.matched!.includes(k))
      return ok({ keep: Object.fromEntries(keep.map(k => [k, {
        size: v.files[k].size, digests: digests(v.files[k]),
      }])) })
    }
    check(op === "progress" || op === "fail")
    if (op === "fail") db.del(group)
    j.expires = op === "fail" ? 0 : Date.now() + leaseTime
    if (op === "fail" && j.refresh) db.del("compactQueue", key)
    else db.put("compactQueue", key, j)
    db.put("worker", worker, { at: Date.now() })
    return ok()
  })
  if (j.retention) {
    check(j.matched && !p.files && !p.recording && same(p.source, digests(source)), "Invalid retention proof", 422)
    const original = v.files.original ? digests(v.files.original) : v.recovery?.files.original
    check(original?.length && (!v.recovery || same(v.recovery.source, p.source)), "Missing original proof", 409)
    const frames = db.media<Doc>("opusIndex", key)?.frames
    const generation = await verifyPacks(db, v, frames)
    await present(db, source)
    for (const [k, f] of Object.entries(v.files)) if (!j.matched.includes(k)) await present(db, f)
    return db.tx(() => {
      const live = leased()
      check(!busy(db, v.songId) && live.j.retention && same(live.j.matched, j.matched) &&
        same(live.source, source) && same(live.v, v) &&
        db.media<Doc>("opusFiles", key)?.generation === generation, "Inputs changed", 409)
      return commit(db, live.v, live.j, source, {})
    })
  }
  if (j.recording) {
    check(j.matched && same(p.source, digests(source)) && Number.isSafeInteger(p.size))
    const file = collect(db, group, "recording", "audio/ogg", p.size)
    check(same(p.readback, digests(file)), "Recording readback mismatch", 422)
    const generation = await verifyPacks(db, v, p.frames)
    const original = layout({ original: p.recording }, ["original"], sectionCount(p.frames), file.size).original
    await checkHeader(db, file)
    return db.tx(() => {
      const live = leased()
      check(!busy(db, v.songId) && live.j.recording && same(live.j.matched, j.matched) &&
        same(live.source, source) && same(live.v, v) && same(db.get(group, "recording"), file.parts) &&
        db.media<Doc>("opusFiles", key)?.generation === generation, "Inputs changed", 409)
      const lossless = v.files.original ? digests(v.files.original) : v.recovery?.files.original
      check(lossless?.length, "Missing source proof", 409)
      const prior = db.get<Recording>("recording", v.songId)
      if (prior) {
        // All versions of one song have the same unaltered recording.
        check(same(prior.source, p.source) && same(prior.lossless, lossless) && prior.frames === p.frames,
          "Different source recording", 409)
      }
      if (!db.hasPendingReport(v.songId) || (prior && !j.refresh)) db.retire(keys({ file }))
      else {
        if (prior) {
          const expires = Date.now() + grace
          db.put("retiringRecording", prior.generation, { songId: v.songId, file: prior.file, expires })
          db.retire(keys({ recording: prior.file }), expires)
        }
        publish(db, { file })
        db.put<Recording>("recording", v.songId, {
          generation: id(), file, original, frames: p.frames, source: p.source, lossless,
        })
      }
      return commit(db, live.v, live.j, source, {})
    })
  }
  if (j.cpu) {
    check(p.cpu === true && !j.protectedAudio && !v.protectedAudio && v.compact && v.recovery &&
      same(p.source, digests(source)) && p.rebuilt && slots.every(k => k !== "original" && v.compact?.[k]),
      "Invalid CPU retry", 422)
    // Re-check the already published fallbacks without uploading or replacing them.
    const frames = db.media<Doc>("opusIndex", v.id)?.frames
    await verifyPlayback(db, v, slots, v.compact, frames)
    return db.tx(() => {
      const live = leased()
      check(!busy(db, v.songId) && live.j.cpu && same(live.source, source) && same(live.v.files, v.files) &&
        same(live.v.compact, v.compact) && same(live.v.recovery, v.recovery), "Inputs changed", 409)
      live.j.matched = slots.filter(k => same(p.rebuilt[k], digests(v.files[k])))
      return commit(db, live.v, live.j, source, {})
    })
  }
  check(j.matched && p.files && p.readback && same(p.source, digests(source)))
  const files: Files = {}
  for (const k of slots) {
    const f = collect(db, group, k, "audio/mpeg", p.files[k])
    check(same(p.readback[k], digests(f)), "Readback mismatch", 422)
    files[k] = f
  }
  await verifyPlayback(db, v, slots, files, p.frames)
  return db.tx(() => {
    const live = leased()
    check(!busy(db, v.songId) && same(live.source, source) && same(live.v.files, v.files) &&
      same(live.v.compact, v.compact) && same(live.j.matched, j.matched), "Inputs changed", 409)
    for (const k of slots) check(same(db.get(group, k), files[k].parts), "Upload changed", 409)
    return commit(db, live.v, live.j, source, files)
  })
}
