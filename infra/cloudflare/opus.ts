import { type DB, type Doc, body, check, id, ok, valid } from "./state.ts"
import { type Asset, type Files, BLOCK, MAX, collect, download, publish, upload } from "./objects.ts"
import type { AudioVersion, Version } from "./library.ts"

const tiers = ["low", "high"] as const
const stems = ["lead", "backing", "instrumental"]
const split = ["harmony", "doubles"]
const maxAttempts = 3
type Layout = Record<string, { offset: number; sizes: number[] }>
export type Index = { generation: string; v: 1; frames: number; low: Layout; high: Layout }
export type Job = {
  songId: string
  version: string
  inputs: string[]
  worker: string
  attempt: string
  attempts: number
  expires: number
  background?: boolean
  historical?: boolean
  manual?: boolean
  previous?: string
  repack?: { current: string; peer?: string }
  recovery?: Version["recovery"]
}

// Keep the section index off the listing and the range-serving hot path.
// Each version has one active pair of packs, including after a repair revert.
export function opusDetails(db: DB, songId: string, version: string) {
  const index = db.media<Index>("opusIndex", version)
  if (!index || !pair(db.media<Packs>("opusFiles", version), index)) return
  const { generation, ...manifest } = index
  const url = "/media/" + songId + "/" + version + "-" + generation + "-"
  return { ...manifest, urls: { low: url + "low.opus", high: url + "high.opus" } }
}

export type Packs = {
  generation: string
  packed?: 1
  // When metadata-only repairs share all chunks, each URL still has its own generation.
  sharedFrom?: string
  files: Files
  karaoke?: { low: number; high: number; flac: number }
}
type Size = { low: number; high: number; karaoke?: Packs["karaoke"] }
type Target = { id: string; version: string; completedAt?: number }
export type LibraryDB = DB & { opusSizes?: Map<string, Size>; opusVersions?: Target[] }

function pair(packs: Packs | undefined, index: Index) {
  return packs && valid(index.generation) && index.generation === packs.generation &&
    tiers.every(t => packs.files?.[t]?.size > 0)
}

// Keep only sizes on this Library instance. Polling idle processors shouldn't
// reread every published version. SQLite remains authoritative on cold start.
function published(db: LibraryDB) {
  if (db.opusSizes) return db.opusSizes
  const sizes = new Map<string, Size>()
  for (const row of db.sql.exec(
    "SELECT key,json_extract(value,'$.files.low.size') AS low,json_extract(value,'$.files.high.size') AS high, " +
      "json_extract(value,'$.karaoke') AS karaoke FROM records p WHERE scope='opusFiles' " +
      "AND low > 0 AND high > 0 AND (json_extract(value,'$.generation') IS NULL OR EXISTS " +
      "(SELECT 1 FROM records i WHERE i.scope='opusIndex' AND i.key=p.key AND " +
      "json_extract(i.value,'$.generation')=json_extract(p.value,'$.generation')))",
  )) {
    sizes.set(String(row.key), {
      low: Number(row.low), high: Number(row.high),
      karaoke: row.karaoke ? JSON.parse(String(row.karaoke)) : undefined,
    })
  }
  db.opusSizes = sizes
  return sizes
}

export function opusAsset(db: DB, version: string, generation: string, tier: string) {
  const packs = db.media<Packs>("opusFiles", version)
  if (packs?.generation === generation) return packs.files?.[tier]
  // The caller already checked the grant for this exact version. An open
  // player can keep seeking in its own generation during the retirement grace.
  const old = db.get("retiringOpus", generation)
  if (old && old.version === version && old.expires > Date.now()) return old.files?.[tier] as Asset | undefined
}

function identical(a: Files = {}, b: Files = {}) {
  const slots = Object.keys(a)
  return slots.length === Object.keys(b).length &&
    slots.every((name) => JSON.stringify(a[name]) === JSON.stringify(b[name]))
}

// Called in the same transaction as publishing a metadata-only repair.
// Validate the stored inputs, even when some lossless slots have been retired.
export function reuseOpus(db: LibraryDB, fromVersion: string, toVersion: string) {
  if (fromVersion === toVersion || db.media("opusFiles", toVersion) || db.media("opusIndex", toVersion)) return false
  const packs = db.media<Packs>("opusFiles", fromVersion)
  const index = db.media<Index>("opusIndex", fromVersion)
  if (!packs || !index || !pair(packs, index)) return false
  const from = db.get<Version>("version", fromVersion)
  const to = db.get<Version>("version", toVersion)
  if (!from || !to || from.songId !== to.songId ||
      JSON.stringify(from.recovery) !== JSON.stringify(to.recovery) ||
      !identical(from.files, to.files) || !identical(from.compact, to.compact)) return false
  sharePacks(db, toVersion, packs, index)
  const slot = from.files.lead || from.compact?.lead ? "lead" : "original"
  if (!to.opusOnly) {
    // A lyric edit during migration needs its own queue entry, including
    // when the parent already has MP3s and is awaiting recording migration.
    const recording = !!db.get("compactQueue", fromVersion)?.recording
    if (recording || (from.files[slot] && !from.compact?.[slot]))
      db.put("compactQueue", toVersion, {
        songId: from.songId, version: toVersion, attempts: 0, expires: 0, recording: recording || undefined,
      })
  }
  db.opusSizes = undefined
  return true
}

export function sharePacks(db: DB, toVersion: string, packs: Packs, index: Index) {
  const generation = id()
  const sharedFrom = packs.sharedFrom ?? packs.generation
  db.put("opusOwners", sharedFrom, (db.get<number>("opusOwners", sharedFrom) ?? 1) + 1)
  db.put<Packs>("opusFiles", toVersion, { ...packs, generation, sharedFrom })
  db.put<Index>("opusIndex", toVersion, { ...index, generation })
}

export function retirePacks(db: DB, version: string, previous: Packs) {
  const expires = Date.now() + 3600000
  if (valid(previous.generation))
    db.put("retiringOpus", previous.generation, { version, files: previous.files, expires })
  releasePacks(db, previous, expires)
}

function releasePacks(db: DB, packs: Packs, expires?: number) {
  const sharedFrom = packs.sharedFrom ?? packs.generation
  if (!valid(sharedFrom)) return // Preserve unidentifiable chunks rather than guessing ownership.
  const count = db.get<number>("opusOwners", sharedFrom) ?? 1
  // An incomplete pair can still own the surviving tier.
  if (count === 1) db.retire(tiers.flatMap(t => packs.files?.[t]?.parts?.map(p => p.key) ?? []), expires)
  else if (count === 2) db.del("opusOwners", sharedFrom)
  else db.put("opusOwners", sharedFrom, count - 1)
}

export function removeOpus(db: LibraryDB, version: string) {
  // Invalidate instead of mutating the cache inside the song deletion transaction.
  db.opusSizes = undefined
  db.opusVersions = undefined
  dropLease(db, version)
  db.del("clock", "opusIdle")
  const packs = db.get<Packs>("opusFiles", version)
  if (packs) releasePacks(db, packs)
  db.sql.exec("DELETE FROM records WHERE scope='retiringOpus' AND json_extract(value,'$.version')=?", version)
  db.del("opusFiles", version)
  db.del("opusIndex", version)
}

export function dropLease(db: DB, key: string) {
  const job = db.get<Job>("opusJob", key)
  if (!job) return
  // Unpublished chunks are already in the normal R2 garbage queue.
  db.del("parts:" + job.attempt)
  db.del("opusJob", key)
}

// Selection changes and deletion invalidate work for that song, including
// any historical version which may now be selected or no longer exist.
export function cancelOpus(db: LibraryDB, songId: string) {
  db.opusVersions = undefined
  dropLease(db, songId)
  for (const j of db.all<Job>("opusJob"))
    if (j.historical && j.songId === songId) dropLease(db, j.version)
}

const eligible = (s: Doc) => s.status === "ready" && s.version && s.duration > 0 && s.duration <= 1200

export function opusStatus(db: DB, since: string | null = null) {
  check(since === null || (/^\d{1,16}$/.test(since) && Number.isSafeInteger(Number(since))), "Invalid timestamp")
  const now = Date.now()
  const recent = since === null ? undefined : {
    since: Number(since), total: 0, ready: 0, pending: 0, active: 0, failed: 0,
    newestCompletedAt: null as number | null, newestPublishedCompletedAt: null as number | null,
    jobs: { queued: 0, processing: 0, failedImports: 0 },
  }
  if (recent) {
    // Current foreground work may have started before the requested window.
    for (const job of db.all("jobs")) {
      if ((job.phase === "leased" || job.phase === "fetching") && job.expires > now) recent.jobs.processing++
      else recent.jobs.queued++
    }
  }
  const sizes = published(db)
  const jobs = new Map(db.all<Job>("opusJob").filter((j) => !j.historical).map((j) => [j.songId, j]))
  let total = 0, ready = 0, active = 0, failed = 0, lowBytes = 0, highBytes = 0
  const karaoke = { count: 0, lowBytes: 0, highBytes: 0, flacBytes: 0, lowOver5MB: 0 }
  for (const s of db.all("song")) {
    const inWindow = recent && Number.isSafeInteger(s.completedAt) && s.completedAt >= recent.since
    if (inWindow && s.status === "failed") recent.jobs.failedImports++
    if (!eligible(s)) continue
    if (inWindow) {
      recent.total++
      recent.newestCompletedAt = Math.max(recent.newestCompletedAt ?? 0, s.completedAt)
    }
    total++
    const size = sizes.get(s.version)
    if (size) {
      ready++
      if (inWindow) {
        recent.ready++
        recent.newestPublishedCompletedAt = Math.max(recent.newestPublishedCompletedAt ?? 0, s.completedAt)
      }
      lowBytes += size.low
      highBytes += size.high
      if (size.karaoke) {
        const k = size.karaoke
        karaoke.count++
        karaoke.lowBytes += k.low
        karaoke.highBytes += k.high
        karaoke.flacBytes += k.flac
        if (k.low > 5_000_000) karaoke.lowOver5MB++
      }
    } else {
      const j = jobs.get(s.id)
      if (j && j.version === s.version) {
        if (j.expires > now) {
          active++
          if (inWindow) recent.active++
        } else if (j.attempts >= maxAttempts) {
          failed++
          if (inWindow) recent.failed++
        }
      }
    }
  }
  if (recent) recent.pending = recent.total - recent.ready - recent.active - recent.failed
  return ok({
    total, ready, remaining: total - ready, active, failed,
    bytes: lowBytes + highBytes, lowBytes, highBytes, karaoke, recent,
  })
}

// Only an explicit historical backfill scans version IDs. Keep this small
// projection for the rest of the batch, without reading complete lyric sheets.
function historicalTargets(db: LibraryDB, ready: Map<string, Size>) {
  db.opusVersions ??= db.sql.exec(
    "SELECT key,json_extract(value,'$.songId') AS songId FROM records WHERE scope='version'",
  ).toArray().map((row) => ({ id: String(row.songId), version: String(row.key) }))
  const songs = new Map(db.all("song").filter(eligible).map((s) => [s.id, s.version]))
  return db.opusVersions.filter((v) =>
    !ready.has(v.version) && songs.has(v.id) && songs.get(v.id) !== v.version)
}

// A compacted version can have any subset of its lossless tracks left.
// The encoder mixes the original preset from the stems when they exist.
// Never silently downgrade a damaged multi-track recording to a single mix.
function encodingInputs(db: DB, v: Version, allowRecovery: boolean) {
  if (v.protectedAudio && !stems.every(k => v.files[k])) return
  const proof = v.recovery
  const known = (k: string) => v.files[k] || proof?.files?.[k] || v.compact?.[k]
  const inputs = stems.some(known) || split.some(known)
    ? [...stems, ...(split.some(known) ? split : [])] : ["original"]
  const retained = inputs.filter(k => v.files[k])
  const sizes: Record<string, number> = Object.fromEntries(retained.map(k => [k, v.files[k].size]))
  const missing = inputs.filter(k => !v.files[k])
  if (!missing.length) return { inputs, sizes, recovery: undefined }
  if (!allowRecovery || proof?.v !== 1 || !proof.files || v.protectedAudio) return
  const source = db.get<Asset>("source", v.songId)
  const validHashes = (hashes?: string[]) => Array.isArray(hashes) && hashes.length &&
    hashes.every(h => typeof h === "string" && /^[a-f0-9]{64}$/.test(h))
  if (!source || !validHashes(proof.source) || proof.source.length !== Math.ceil(source.size / BLOCK) ||
      JSON.stringify(proof.source) !== JSON.stringify(source.sourceHashes ?? source.parts.map(p => p.digest)) ||
      !missing.every(k => validHashes(proof.files[k]))) return
  const recovery: Version["recovery"] = {
    v: 1, source: proof.source, cpu: proof.cpu || undefined,
    files: Object.fromEntries(missing.map(k => [k, proof.files[k]])),
  }
  return { inputs, sizes: { ...sizes, source: source.size }, recovery }
}

export function busy(db: DB, v: Version, now: number) {
  return db.all("jobs").some(j => j.songId === v.songId) ||
    db.get("instrumentalScan", v.songId)?.expires > now ||
    db.get("compactQueue", v.id)?.expires > now
}

function leaseOpus(
  db: DB, v: Version, worker: string, expires: number,
  { background, historical, allowRecovery, manual = false, attempts = 0 }: {
    background: boolean; historical: boolean; allowRecovery: boolean; manual?: boolean; attempts?: number
  },
) {
  const recipe = encodingInputs(db, v, allowRecovery)
  if (!recipe) return
  const key = historical ? v.id : v.songId
  const attempt = id()
  const { inputs, sizes, recovery } = recipe
  const previous = db.media<Packs>("opusFiles", v.id)?.generation
  dropLease(db, key)
  db.put<Job>("opusJob", key, {
    songId: v.songId, version: v.id, inputs, attempt, worker, background, historical,
    expires, attempts: attempts + 1, manual, previous, recovery,
  })
  return { id: key, attempt, opus: 1, inputs: sizes, recovery }
}

// An authenticated operator can replace either an active or a historical
// pair, including a damaged object that still has healthy SQLite metadata.
// This job is not a request to retire, unpublish, or switch the recording.
export async function requestOpusRebuild(db: DB, req: Request, worker: string, leaseTime: number) {
  const p = await body(req, 4096)
  check(p.opus === 1 && p.opusRecovery === 1 && valid(p.version))
  return db.tx(() => {
    const now = Date.now()
    const v = db.get<Version>("version", p.version)
    check(v && v.id === p.version, "Version unavailable", 404)
    const s = db.get("song", v.songId)
    check(s && eligible(s), "Recording unavailable", 409)
    const active = db.all<Job>("opusJob").filter(j => j.expires > now)
    check(!busy(db, v, now) && !active.some(j => j.songId === v.songId) &&
      active.filter(j => j.worker === worker).length < 2, "Recording busy", 409)
    const job = leaseOpus(db, v, worker, now + leaseTime, {
      background: true, historical: v.id !== s.version, allowRecovery: true, manual: true,
    })
    check(job, "Lossless inputs unavailable", 409)
    return ok(job)
  })
}

export function claimOpus(
  db: DB, worker: string, now: number, leaseTime: number, background = false, historical = false, allowRecovery = false,
) {
  check(!historical || background)
  const leases = db.all<Job>("opusJob").filter(j => {
    if (!j.manual || j.expires > now) return true
    dropLease(db, j.historical ? j.version : j.songId)
    return false
  })
  // An explicit backfill on the same machine can coexist with a foreground
  // model job. Bound the total number of concurrent encodes per processor.
  // Lossless repacking uses no models. Keep a foreground slot for newly
  // published songs even while the operator is migrating old versions.
  const active = leases.filter((j) => j.worker === worker && j.expires > now && (background || !j.repack))
  if (active.length >= (background ? 2 : 1)) return
  const jobs = new Map(leases.filter((j) => !!j.historical === historical)
    .map((j) => [historical ? j.version : j.songId, j]))
  // The processor can wake a cold object every minute. Remember only a
  // completely drained backlog. New versions invalidate this in the same
  // transaction, and a deployment or periodic check forces a fresh scan.
  if (!historical && !jobs.size) {
    const idle = db.get("clock", "opusIdle")
    if (idle && idle.revision === db.env.PJEVO_REVISION && idle.until > now) return
  }
  const ready = published(db)
  const pending = historical
    ? historicalTargets(db, ready)
    : db.all("song").filter((s) => eligible(s) && !ready.has(s.version))
  if (!historical && !pending.length && !jobs.size)
    db.put("clock", "opusIdle", { revision: db.env.PJEVO_REVISION, until: now + 15 * 60000 })
  pending.sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0))
  for (const s of pending) {
    const key = historical ? s.version : s.id
    const old = jobs.get(key)
    if (old?.expires && old.expires > now) continue
    if (old?.expires) {
      db.del("parts:" + old.attempt)
      if (old.attempts >= maxAttempts) db.put("opusJob", key, { ...old, expires: 0 })
    }
    const attempts = old && old.version === s.version ? old.attempts : 0
    if (attempts >= maxAttempts) continue
    const v = db.get<Version>("version", s.version)
    if (!v || v.id !== s.version || v.songId !== s.id) continue
    if (v.recovery && busy(db, v, now)) continue
    const lease = leaseOpus(db, v, worker, now + leaseTime, { background, historical, allowRecovery, attempts })
    if (lease) return lease
  }
}

export function layout(data: Doc, slots: string[], count: number, size: number) {
  check(data && Object.keys(data).length === slots.length)
  const result: Layout = {}
  for (const slot of slots) {
    const { offset, sizes } = data[slot] ?? {}
    check(Number.isSafeInteger(offset) && Array.isArray(sizes) && sizes.length === count)
    check(sizes.every((n) => Number.isSafeInteger(n) && n >= 38 && n <= 512 * 1024))
    result[slot] = { offset, sizes }
  }
  let next = 0
  for (const part of Object.values(result).sort((a, b) => a.offset - b.offset)) {
    check(part.offset === next)
    next += part.sizes.reduce((a, b) => a + b, 0)
  }
  check(next === size, "Incomplete Opus pack", 422)
  return result
}

export async function checkHeader(db: DB, file: Asset) {
  const head = await db.env.LIBRARY.get(file.parts[0].key, { range: { offset: 0, length: 38 } })
  check(head, "Missing upload", 422)
  const bytes = new Uint8Array(await head.arrayBuffer())
  const decoder = new TextDecoder()
  check(
    decoder.decode(bytes.subarray(0, 4)) === "OggS" &&
      decoder.decode(bytes.subarray(28, 36)) === "OpusHead" && bytes[36] === 1 && bytes[37] === 2,
    "Invalid Opus pack", 422,
  )
}

export async function processOpus(
  db: LibraryDB, req: Request, worker: string, leaseTime: number,
  key: string, attempt: string, op: string, file?: string, index?: string,
) {
  const leased = () => {
    const j = db.get<Job>("opusJob", key)
    check(j && j.attempt === attempt && j.worker === worker && j.expires > Date.now(), "Lease expired", 409)
    const s = db.get("song", j.songId)
    check(s && eligible(s) && (j.historical ? s.version !== j.version : s.version === j.version),
      "Recording changed", 409)
    return { j, s }
  }
  const { j, s } = leased()
  const group = "parts:" + attempt
  if (op === "input" && req.method === "GET") {
    check(file && !index, "Input unavailable", 404)
    if (file === "source" && j.recovery) {
      const source = db.get<Asset>("source", j.songId)
      check(source, "Source unavailable", 404)
      return download(db, source, req)
    }
    check(j.inputs.includes(file) && !j.recovery?.files[file], "Input unavailable", 404)
    const v = db.media<AudioVersion>("version", j.version)
    check(v && v.songId === j.songId && v.files[file], "Input unavailable", 404)
    return download(db, v.files[file], req)
  }
  if (op === "output" && req.method === "PUT") {
    check((file === "low" || file === "high") && index && /^\d+$/.test(index))
    return upload(db, req, group, file, Number(index), MAX, leased)
  }
  check(req.method === "POST" && !file && !index)
  const p = await body(req, op === "finish" ? 128 * 1024 : 4096)
  if (op === "progress" || op === "fail") {
    return db.tx(() => {
      const { j } = leased()
      if (op === "fail" && j.manual) dropLease(db, key)
      else {
        if (op === "fail") db.del(group)
        j.expires = op === "fail" ? 0 : Date.now() + leaseTime
        db.put("opusJob", key, j)
      }
      db.put("worker", worker, { at: Date.now() })
      return ok()
    })
  }
  check(op === "finish" && p.opus?.v === 1 && p.files && Object.keys(p.files).length === 2)
  if (j.recovery) {
    const restored = Object.entries(j.recovery.files)
    check(p.rebuilt && Object.keys(p.rebuilt).length === restored.length &&
      restored.every(([k, hashes]) => Number.isSafeInteger(p.rebuilt[k]) &&
        Math.ceil(p.rebuilt[k] / BLOCK) === hashes.length), "Invalid restored sizes", 422)
  }
  const { frames } = p.opus
  check(Number.isSafeInteger(frames) && frames > 0 && frames <= 1200 * 48000 && Math.abs(frames / 48000 - s.duration) < 0.1)
  const count = 1 + Math.max(0, Math.ceil((frames - 72000) / 192000))
  const slots = j.inputs.includes("original") ? j.inputs : ["original", "karaoke", "guide", ...j.inputs]
  const files: Files = {}
  const manifest: Index = { generation: id(), v: 1, frames, low: {}, high: {} }
  for (const tier of tiers) {
    const size = p.files[tier]
    check(Number.isSafeInteger(size) && size > 0 && size <= MAX)
    files[tier] = collect(db, group, tier, "audio/ogg", size)
    manifest[tier] = layout(p.opus[tier], slots, count, size)
  }
  await Promise.all(tiers.map((tier) => checkHeader(db, files[tier])))
  const size = db.tx(() => {
    leased()
    const previous = db.get<Packs>("opusFiles", j.version)
    check(previous?.generation === j.previous, "Publication changed", 409)
    for (const tier of tiers) {
      const fresh = collect(db, group, tier, "audio/ogg", files[tier].size)
      check(JSON.stringify(fresh.parts) === JSON.stringify(files[tier].parts), "Upload changed", 409)
    }
    const source = db.get<Version>("version", j.version)
    check(source && source.songId === j.songId &&
      (!(j.manual || j.recovery) || !busy(db, source, Date.now())), "Recording changed", 409)
    const live = encodingInputs(db, source, true)
    check(live && JSON.stringify(live.inputs) === JSON.stringify(j.inputs) &&
      JSON.stringify(live.recovery) === JSON.stringify(j.recovery), "Inputs changed", 409)
    const bytes = (k: string) => source.files[k]?.size ?? p.rebuilt[k]
    const karaoke = manifest.low.karaoke && {
      low: manifest.low.karaoke.sizes.reduce((a, b) => a + b, 0),
      high: manifest.high.karaoke.sizes.reduce((a, b) => a + b, 0),
      flac: bytes("instrumental") + bytes("backing"),
    }
    if (previous) retirePacks(db, j.version, previous)
    db.put<Packs>("opusFiles", j.version, {
      generation: manifest.generation, files, karaoke, packed: p.packed === 1 ? 1 : undefined,
    })
    db.put("opusIndex", j.version, manifest)
    if (!source.opusOnly && !db.get("compactQueue", j.version))
      db.put("compactQueue", j.version, { songId: j.songId, version: j.version, attempts: 0, expires: 0 })
    publish(db, files)
    dropLease(db, key)
    return { low: files.low.size, high: files.high.size, karaoke }
  })
  db.opusSizes?.set(j.version, size)
  return ok()
}
