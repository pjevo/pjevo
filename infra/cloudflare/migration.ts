import { external, musicText } from "./catalog.ts"
import { publishVersion, version } from "./library.ts"
import { queueMusic } from "./musicbrainz.ts"
import { type Asset, type Chunk, type Files, BLOCK, MAX, MB, collect, upload, publish, checkStems } from "./objects.ts"
import { type Doc, DB, body, check, hash, hex, id, lines, ok, song, text, valid, singerParts } from "./state.ts"

// Prepared recordings are insert-only. The web upload and processor job APIs
// remain the sole owners of their respective credit holds and work queues.
type Plan = {
  files: Record<string, { size: number; parts: string[] }>
  song: Doc
  version: Doc
  digest: string
  expires: number
}
const required = ["source", "original", "lead", "backing", "instrumental"]
const slots = [...required, "cover", "harmony", "doubles"]
const limit = (name: string) => name === "source" ? MAX : name === "cover" ? 4 * MB : 432 * MB

async function manifest(req: Request, key: string): Promise<Plan> {
  const p = await body(req, 1400000)
  const { song: s, version: v, files } = p
  check(s?.id === key && typeof s.externalId === "string" && external.test(s.externalId))
  check(text(s.title) && Number.isSafeInteger(s.createdAt) && s.createdAt > 0)
  check(Number.isFinite(s.duration) && s.duration > 0 && s.duration <= 1200 && v)
  check(files && required.every(k => files[k]) && !!files.harmony === !!files.doubles)
  for (const [name, spec] of Object.entries<Doc>(files)) {
    check(slots.includes(name) && Number.isSafeInteger(spec?.size) && spec.size > 0 && spec.size <= limit(name))
    check(Array.isArray(spec.parts) && spec.parts.length === Math.ceil(spec.size / BLOCK) &&
      spec.parts.every((x: unknown) => typeof x === "string" && /^[0-9a-f]{64}$/.test(x)))
  }
  return {
    digest: await hash(JSON.stringify(p)),
    // Staged chunks stay in the garbage queue for 24 hours. Never publish
    // chunks that could already be collected by an in-flight cleanup.
    expires: Date.now() + 23 * 3600000,
    files,
    song: {
      id: key, title: text(s.title), artist: musicText(s.artist), album: musicText(s.album),
      externalId: s.externalId, catalogSource: s.catalogSource === "video" ? "video" : undefined,
      duration: s.duration, createdAt: s.createdAt,
      completedAt: Number.isSafeInteger(s.completedAt) ? s.completedAt : s.createdAt,
      cover: files.cover ? "/media/" + key + "/cover" : "/api/artwork/" + s.externalId,
      hasSource: true, status: "ready", progress: 100, stage: "Ready to sing", mixStage: "done", error: null,
    },
    version: {
      lyrics: lines(v.lyrics, s.duration),
      catalogLyrics: v.catalogLyrics ? lines(v.catalogLyrics, s.duration) : undefined,
      singers: v.singers ? singerParts(v.singers, s.duration) : undefined,
      lyricsDraft: v.lyricsDraft === true, lyricsEdited: v.lyricsEdited === true,
      credit: text(v.credit) || undefined, repairCredit: text(v.repairCredit) || undefined,
      alignmentModel: text(v.alignmentModel) || undefined, transcriptionModel: text(v.transcriptionModel) || undefined,
    },
  }
}

function existing(db: DB, plan: Plan) {
  const key = plan.song.id, current = db.get("song", key)
  if (current) {
    const receipt = db.get("migrated", key)
    check(receipt?.digest === plan.digest && receipt.version === current.version, "Song ID conflict", 409)
    return ok({ status: "published", id: key })
  }
  const other = db.get<string>("recordings", plan.song.externalId)
  if (other) return ok({ status: "existing", id: other, state: song(db, other).status })
}

async function verify(db: DB, key: string, offset: number) {
  const current = song(db, key), receipt = db.get("migrated", key)
  check(receipt && receipt.version === current.version, "Version changed", 409)
  const { files } = version(db, current)
  const source = db.get<Asset>("source", key), cover = db.get<Asset>("cover", key)
  check(source && !!cover === receipt.cover, "Missing asset", 409)
  const parts = [source, ...Object.values(files), ...(cover ? [cover] : [])].flatMap(f => f.parts)
  check(Number.isSafeInteger(offset) && offset >= 0 && offset < parts.length)
  const batch = parts.slice(offset, offset + 32)
  await Promise.all(batch.map(async part => {
    const obj = await db.env.LIBRARY.head(part.key)
    check(obj?.size === part.size && obj.checksums.sha256 && hex(obj.checksums.sha256) === part.digest,
      "Object verification failed", 422)
  }))
  return ok({ checked: batch.length, total: parts.length })
}

export async function migrate(db: DB, req: Request, path: string) {
  const [key, op, part, ...rest] = path.split("/")
  check(valid(key) && op && !rest.length)
  const group = "migration:" + key
  if (req.method === "GET" && op === "verify" && /^\d+$/.test(part)) return verify(db, key, Number(part))
  if (req.method === "POST" && op === "begin" && part === undefined) {
    const plan = await manifest(req, key)
    return db.tx(() => {
      const match = existing(db, plan)
      if (match) return match
      const old = db.get<Plan>("migrating", key)
      if (old && old.expires > Date.now()) check(old.digest === plan.digest, "Import changed", 409)
      else {
        db.del(group)
        db.put("migrating", key, plan)
        db.wake(plan.expires)
      }
      const received = Object.fromEntries(Object.keys(plan.files).map(name =>
        [name, db.get<Chunk[]>(group, name)?.length ?? 0]))
      return ok({ status: "upload", received })
    })
  }
  const plan = db.get<Plan>("migrating", key)
  check(plan && plan.expires > Date.now(), "Restart the import", 409)
  const active = () => {
    const current = db.get<Plan>("migrating", key)
    check(current?.digest === plan.digest && current.expires === plan.expires && current.expires > Date.now(),
      "Import expired", 409)
  }
  if (req.method === "PUT" && slots.includes(op) && /^\d+$/.test(part)) {
    const spec = plan.files[op], i = Number(part)
    check(spec && i < spec.parts.length && req.headers.get("X-Content-SHA256") === spec.parts[i] &&
      Number(req.headers.get("Content-Length")) === Math.min(BLOCK, spec.size - i * BLOCK), "Wrong chunk", 422)
    return upload(db, req, group, op, i, limit(op), active)
  }
  check(req.method === "POST" && op === "finish" && part === undefined)
  const stems: Files = {}
  for (const [name, spec] of Object.entries(plan.files)) {
    if (name !== "source" && name !== "cover") stems[name] = collect(db, group, name, "audio/flac", spec.size)
  }
  const source = collect(db, group, "source", "application/octet-stream", plan.files.source.size)
  const cover = plan.files.cover && collect(db, group, "cover", "image/jpeg", plan.files.cover.size)
  if (cover) {
    const head = await db.env.LIBRARY.get(cover.parts[0].key, { range: { offset: 0, length: 3 } })
    check(head && hex(await head.arrayBuffer()) === "ffd8ff", "Invalid artwork", 422)
  }
  await checkStems(db, stems, plan.song.duration)
  return db.tx(() => {
    active()
    const match = existing(db, plan)
    if (match) return match
    const s = plan.song, v = plan.version, versionId = id()
    db.put("recordings", s.externalId, key)
    db.put("source", key, source)
    if (cover) db.put("cover", key, cover)
    publish(db, cover ? { source, cover } : { source })
    const sheet = v.catalogLyrics ?? (!v.lyricsDraft ? v.lyrics : undefined)
    if (sheet?.length) db.put("sheet", key, { lyrics: sheet, credit: v.credit, lyricsEdited: v.lyricsEdited })
    publishVersion(db, s, { ...v, id: versionId, songId: key, lyrics: v.lyrics, files: stems })
    db.put("migrated", key, { digest: plan.digest, version: versionId, cover: !!cover })
    db.del(group)
    db.del("migrating", key)
    queueMusic(db, s)
    return ok({ status: "published", id: key })
  })
}
