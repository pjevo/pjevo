import type { Version } from "./library.ts"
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
  matched?: string[]
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
function digests(file: Asset) {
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
function busy(db: DB, songId: string) {
  return db.all("jobs").some(j => j.songId === songId && j.phase === "leased")
    || !!db.get("instrumentalScan", songId)
}

// The processor can only request existing versions with both Opus packs.
// Enqueue the old library explicitly once. New pack publication enqueues itself.
export function seedCompact(db: DB) {
  db.sql.exec(
    "INSERT OR IGNORE INTO records(scope,key,value) " +
    "SELECT 'compactQueue',v.key,json_object('songId',json_extract(v.value,'$.songId')," +
    "'version',v.key,'attempts',0,'expires',0) FROM records v " +
    "JOIN records p ON p.scope='opusFiles' AND p.key=v.key " +
    "WHERE v.scope='version' AND json_type(v.value,'$.compact') IS NULL"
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
    "AND json_type(value,'$.files.lead')='object' AND json_type(value,'$.files.backing')='object' " +
    "AND json_type(value,'$.files.instrumental')='object' AND json_type(value,'$.compact.lead')='object' " +
    "AND NOT EXISTS(SELECT 1 FROM records w WHERE w.scope='compactQueue' AND w.key=v.key) LIMIT 12"
  ).toArray().map(row => ({
    songId: String(row.songId), version: String(row.key), cpu: true, attempts: 0, expires: 0,
  }))
}

export function claimCompact(db: DB, worker: string, now: number, leaseTime: number, cpu = false) {
  const pending = db.sql.exec(
    "SELECT value FROM records WHERE scope='compactQueue' AND json_extract(value,'$.expires')<=? " +
    "AND json_extract(value,'$.attempts')<3 AND coalesce(json_extract(value,'$.cpu'),0)=? " +
    "ORDER BY json_extract(value,'$.expires') LIMIT 12", now, Number(cpu)
  ).toArray().map(row => JSON.parse(String(row.value)) as Work)
  if (cpu && !pending.length) pending.push(...cpuCandidates(db))
  for (const j of pending) {
    if (busy(db, j.songId)) continue
    const v = db.get<Version>("version", j.version)
    const source = db.get<Asset>("source", j.songId)
    if (!v || v.songId !== j.songId || !source || (!cpu && !missing(v).length) ||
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
    const slots = cpu ? Object.keys(v.files) : missing(v)
    if (cpu && (protectedAudio || !v.recovery?.files.original || v.recovery.cpu !== undefined ||
        !slots.every(k => k !== "original" && v.compact?.[k] && !v.recovery?.files[k]))) continue
    if (j.attempt) db.del("parts:" + j.attempt)
    const attempt = id()
    db.put<Work>("compactQueue", j.version, {
      songId: j.songId, version: j.version, attempts: j.attempts + 1,
      attempt, worker, expires: now + leaseTime, protectedAudio, cpu: j.cpu,
    })
    return {
      id: v.id, attempt, compact: 1, inputs: { source: source.size },
      slots, protectedAudio, cpu: j.cpu,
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

async function verifyPlayback(db: DB, v: Version, slots: string[], files: Files, frames: number) {
  const packs = db.media<{ generation: string; files: Files }>("opusFiles", v.id)
  const manifest = db.media<Doc>("opusIndex", v.id)
  check(packs && manifest && manifest.generation === packs.generation && manifest.frames === frames &&
    Number.isSafeInteger(frames) && frames > 0 && frames <= 1200 * 48000, "Opus required", 409)
  for (const tier of ["low", "high"]) {
    check(packs.files[tier] && ["original", ...slots, ...(slots.includes("lead") ? ["karaoke", "guide"] : [])]
      .every(k => manifest[tier]?.[k]?.sizes?.length), "Missing Opus slot", 409)
    for (const part of packs.files[tier].parts) {
      const obj = await db.env.LIBRARY.head(part.key)
      check(obj && obj.size === part.size, "Missing Opus object", 422)
    }
  }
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
  v.compact = { ...v.compact, ...files }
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

export async function compactRequest(db: DB, req: Request, path: string, worker: string, leaseTime: number) {
  if (path === "status" && req.method === "GET") return compactStatus(db)
  if ((path === "seed" || path === "claim") && req.method === "POST") {
    const options = await body(req, 4096)
    check(options.compact === 1)
    return db.tx(() => path === "seed" ? seedCompact(db) :
      ok(claimCompact(db, worker, Date.now(), leaseTime, options.cpu === true) ?? { idle: true }))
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
  const slots = j.cpu ? Object.keys(v.files) : missing(v)
  check(slots.length && slots.every(k => names.includes(k) && v.files[k].type === "audio/flac"))
  if (file) {
    if (op === "input" && req.method === "GET" && !index) {
      if (file === "source") return download(db, source, req)
      check(!j.cpu && slots.includes(file) && j.matched && !j.matched.includes(file))
      return download(db, v.files[file], req)
    }
    check(!j.cpu && slots.includes(file) && j.matched)
    if (op === "verify" && req.method === "GET" && !index) {
      const parts = db.get<Asset["parts"]>(group, file)
      check(parts?.length)
      return download(db, { parts, type: "audio/mpeg", size: parts.reduce((n, c) => n + c.size, 0) }, req)
    }
    check(op === "output" && req.method === "PUT" && index && /^\d+$/.test(index))
    return upload(db, req, group, file, Number(index), maxMp3, leased)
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
    db.put("compactQueue", key, j)
    db.put("worker", worker, { at: Date.now() })
    return ok()
  })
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
