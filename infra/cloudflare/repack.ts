// Operator-only migration. Use the same short-lived leases and retirement
// grace as a rebuild, without running a model or exposing lossless inputs.
import { type DB, body, check, id, ok, valid } from "./state.ts"
import { type Asset, type Files, MAX, collect, download, keys, publish, upload } from "./objects.ts"
import { digests, sectionCount } from "./compact.ts"
import type { Version } from "./library.ts"
import {
  type Index, type Job, type LibraryDB, type Packs, busy, checkHeader, dropLease, layout, retirePacks, sharePacks,
} from "./opus.ts"

const tiers = ["low", "high"] as const
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
function available(db: DB, version: string) {
  const packs = db.media<Packs>("opusFiles", version)
  const index = db.media<Index>("opusIndex", version)
  if (!packs?.files || Object.keys(packs.files).length !== 2 || index?.v !== 1 ||
      !valid(packs.generation) || index.generation !== packs.generation || !Number.isSafeInteger(index.frames) ||
      index.frames <= 0 || index.frames > 1200 * 48000 || !tiers.every(t =>
        packs.files[t]?.type === "audio/ogg" && packs.files[t].size > 0 && packs.files[t].parts?.length &&
        index[t]?.original?.sizes?.length)) return
  return { packs, index }
}

function pair(db: DB, version: string, generation?: string) {
  const found = available(db, version)
  check(found && (!generation || generation === found.packs.generation), "Publication changed", 409)
  return found
}

function describe({ packs, index }: ReturnType<typeof pair>) {
  const files = Object.fromEntries(tiers.map(t => [t, { size: packs.files[t].size, hashes: digests(packs.files[t]) }]))
  return { files, index }
}

function candidate(db: DB, v: Version, current: string) {
  if (v.id === current || v.protectedAudio || !v.recovery) return
  const other = db.get<Version>("version", current)
  if (other?.id !== current || other.songId !== v.songId || !other.opusOnly || other.protectedAudio ||
      !same(v.recovery, other.recovery) || !same(v.files, other.files) || !same(v.compact, other.compact)) return
  const peer = available(db, current)
  if (peer?.packs.packed === 1) return peer
}

function exclusive(db: DB, v: Version, packs: Packs) {
  const source = db.get<Asset>("source", v.songId)
  check(v.opusOnly && v.recovery?.v === 1 && source && same(v.recovery.source, digests(source)) &&
    !db.get("opusOwners", packs.sharedFrom ?? packs.generation) && db.ownsPacks(v.id, keys(packs.files)),
    "Unsafe to replace audio", 409)
}

export async function requestRepack(db: DB, req: Request, worker: string, leaseTime: number) {
  const p = await body(req, 4096)
  check(p.repack === 1)
  if (p.list === true) {
    check(p.after === undefined || valid(p.after))
    const page = db.sql.exec(
      "SELECT f.key AS version,json_extract(v.value,'$.songId') AS songId FROM records f " +
      "JOIN records v ON v.scope='version' AND v.key=f.key WHERE f.scope='opusFiles' AND f.key>? " +
      "AND json_extract(f.value,'$.packed') IS NOT 1 AND json_extract(v.value,'$.opusOnly')=1 " +
      "ORDER BY f.key LIMIT 64", p.after ?? "",
    ).toArray()
    return ok({
      versions: page.map(r => ({ version: r.version, historical: db.get("song", String(r.songId))?.version !== r.version })),
      after: page.length === 64 ? page[63].version : undefined,
    })
  }
  check(valid(p.version))
  return db.tx(() => {
    const v = db.get<Version>("version", p.version)
    check(v && v.id === p.version, "Version unavailable", 404)
    const song = db.get("song", v.songId)
    check(song?.status === "ready" && valid(song.version), "Song unavailable", 409)
    const before = pair(db, v.id)
    if (before.packs.packed === 1) return ok({ skipped: "packed" })
    if (db.get("opusOwners", before.packs.sharedFrom ?? before.packs.generation)) return ok({ skipped: "shared" })
    const now = Date.now()
    const active = db.all<Job>("opusJob").filter(j => j.expires > now)
    if (busy(db, v, now) || active.some(j => j.songId === v.songId) ||
        active.filter(j => j.worker === worker && j.repack).length >= 2)
      return ok({ skipped: "busy" })
    exclusive(db, v, before.packs)
    const peer = candidate(db, v, song.version)
    const historical = v.id !== song.version
    const key = historical ? v.id : v.songId
    const attempt = id()
    dropLease(db, key)
    db.put<Job>("opusJob", key, {
      songId: v.songId, version: v.id, inputs: [], worker, attempt, attempts: 1, expires: now + leaseTime,
      background: true, manual: true, historical, previous: before.packs.generation,
      repack: { current: song.version, peer: peer?.packs.generation },
    })
    return ok({ id: key, attempt, repack: 1, before: describe(before), peer: peer && describe(peer) })
  })
}

export async function processRepack(
  db: LibraryDB, req: Request, worker: string, key: string, attempt: string, op: string, tier?: string, part?: string,
) {
  const leased = () => {
    const j = db.get<Job>("opusJob", key)
    check(j?.repack && j.attempt === attempt && j.worker === worker && j.expires > Date.now(), "Lease expired", 409)
    const song = db.get("song", j.songId)
    check(song?.status === "ready" && song.version === j.repack.current, "Recording changed", 409)
    return { j, repack: j.repack }
  }
  const { j, repack } = leased()
  const group = "parts:" + attempt
  if (op !== "finish") {
    check(tier === "low" || tier === "high")
    if (op === "output" && req.method === "PUT" && part && /^\d+$/.test(part))
      return upload(db, req, group, tier, Number(part), MAX, leased)
    check(req.method === "GET" && !part)
    if (op === "verify") {
      const parts = db.get<Asset["parts"]>(group, tier)
      check(parts?.length)
      return download(db, { parts, type: "audio/ogg", size: parts.reduce((n, c) => n + c.size, 0) }, req)
    }
    check(op === "input" || (op === "peer" && repack.peer), "Input unavailable", 404)
    const src = op === "input" ? pair(db, j.version, j.previous) : pair(db, repack.current, repack.peer)
    return download(db, src.packs.files[tier], req)
  }
  check(req.method === "POST" && !tier && !part)
  const p = await body(req, 128 * 1024)
  const old = pair(db, j.version, j.previous)
  const frames = old.index.frames
  const sharing = p.share === true
  check(p.verified === 1 && p.generation === j.previous && p.frames === frames &&
    (!sharing || (repack.peer && p.peer === repack.peer)))
  const files: Files = {}
  const manifest: Index = { generation: id(), v: 1, frames, low: {}, high: {} }
  const peer = sharing ? pair(db, repack.current, repack.peer) : undefined
  let before = 0, after = 0
  for (const t of tiers) {
    const prev = old.packs.files[t]
    check(same(p.inputs?.[t], digests(prev)), "Input checksum mismatch", 422)
    const slots = Object.keys(old.index[t])
    const count = sectionCount(frames)
    layout(old.index[t], slots, count, prev.size)
    if (peer) {
      check(peer.index.frames === frames)
      files[t] = peer.packs.files[t]
      layout(peer.index[t], slots, count, files[t].size)
    } else {
      const size = p.files?.[t]
      check(Number.isSafeInteger(size) && size > 0 && size < prev.size && size <= MAX && p.index?.[t])
      files[t] = collect(db, group, t, "audio/ogg", size)
      manifest[t] = layout(p.index[t], slots, count, size)
      after += size
    }
    check(same(p.readback?.[t], digests(files[t])), "Unverified output", 422)
    before += prev.size
  }
  await Promise.all(tiers.map(t => checkHeader(db, files[t])))
  return db.tx(() => {
    leased()
    const v = db.get<Version>("version", j.version)
    check(v?.id === j.version && v.songId === j.songId && !busy(db, v, Date.now()) &&
      same(old, pair(db, j.version, j.previous)), "Version changed", 409)
    exclusive(db, v, old.packs)
    retirePacks(db, j.version, old.packs)
    if (peer) {
      check(same(peer, candidate(db, v, repack.current)), "Shared audio changed", 409)
      sharePacks(db, j.version, peer.packs, peer.index)
    } else {
      for (const t of tiers)
        check(same(files[t].parts, db.get(group, t)), "Upload changed", 409)
      const bytes = (t: typeof tiers[number]) => manifest[t].karaoke.sizes.reduce((a, b) => a + b, 0)
      const karaoke = old.packs.karaoke && { ...old.packs.karaoke, low: bytes("low"), high: bytes("high") }
      db.put<Packs>("opusFiles", j.version, { generation: manifest.generation, files, karaoke, packed: 1 })
      db.put("opusIndex", j.version, manifest)
      publish(db, files)
    }
    db.opusSizes = undefined
    dropLease(db, key)
    return ok({ shared: sharing, saved: before - after })
  })
}
