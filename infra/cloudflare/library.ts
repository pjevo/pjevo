import { clearMusic, withMusic } from "./musicbrainz.ts"
import { languageFromNote, lyricLanguage } from "../../web/src/lyricLanguage.ts"
import { type Doc, type Actor, DB, admin, check, id, valid, lines, ok, text, song } from "./state.ts"
import type { Parties } from "./party.ts"
import { allowsPlayback, settle, reserveRequest, settleRequest, reward } from "./wallet.ts"
import { type Asset, type Files, coverDownload, download, keys, publish, revalidate } from "./objects.ts"
import { type Catalog, artistNames, external, musicText } from "./catalog.ts"
import { cancelOpus, opusAsset, opusDetails, removeOpus } from "./opus.ts"
import { cancelRecording, enqueueRecording, reportClosed } from "./recordings.ts"

export type Version = {
  id: string
  songId: string
  files: Files
  compact?: Files
  opusOnly?: boolean
  recovery?: { v: 1; source: string[]; files: Record<string, string[]>; cpu?: boolean }
  protectedAudio?: boolean
  lyrics: Doc[]
  instrumental?: boolean
  catalogLyrics?: Doc[]
  singers?: Doc
  lyricsEdited?: boolean
  lyricsDraft?: boolean
  alignmentModel?: string
  transcriptionModel?: string
  credit?: string
  repairCredit?: string
}
export type AudioVersion = Pick<Version, "songId" | "files" | "compact" | "opusOnly">
export type Recording = {
  file: Asset
  generation: string
  frames: number
  original: { offset: number; sizes: number[] }
  source: string[]
  lossless: string[]
}
export function version(db: DB, s: Doc, v = s.version) {
  const current = db.get<Version>("version", v || "")
  check(current && current.songId === s.id, "Version unavailable", 404)
  return current
}
function lyricStatus(v: Version) {
  return {
    hasLyrics: !!v.lyrics.length,
    instrumental: v.instrumental,
    lyricsDraft: !!v.lyricsDraft,
    lyricsStage: v.instrumental ? "instrumental" : v.lyrics.length ? "ready" : "unavailable",
  }
}
export function publishVersion(db: DB, s: Doc, v: Version) {
  // Lyric edits and successful corrections always supersede a prior detection.
  if (v.lyrics.length || v.lyricsEdited || v.singers?.segments?.length) delete v.instrumental
  db.del("instrumentalScan", s.id)
  if (s.version !== v.id) {
    cancelOpus(db, s.id)
    db.del("clock", "opusIdle")
  }
  db.put("version", v.id, v)
  publish(db, v.files)
  Object.assign(s, {
    version: v.id,
    hasStems: !!(v.files.lead || v.compact?.lead || v.recovery?.files.lead),
    ...lyricStatus(v),
    vocalVersion: v.id,
    alignmentVersion: v.id,
  })
  db.put("song", s.id, s)
}
export function summary(s: Doc, personal?: Doc, reviewer = false) {
  const { version, sourceKey, uploadId, ...song } = s
  if (s.status === "ready" && !reviewer && !personal?.requestedByMe) {
    delete song.completedAt
    delete song.progress
    delete song.mixStage
    delete song.downloadProgress
  }
  return { liked: false, plays: 0, playedAt: null, listenedMs: 0, ...song, ...personal }
}
// Request history survives settlement and guest login. A reservation lasts
// only for the current processing job.
function rememberRequest(db: DB, owner: string, key: string) {
  const scope = "personal:" + owner
  const history = db.get(scope, key)
  if (history?.requestedByMe) return history
  return db.put(scope, key, {
    id: key,
    plays: 0,
    liked: false,
    playedAt: null,
    ...history,
    requestedByMe: true,
  })
}
export function sharedRequest(db: DB, key: string) {
  return db.sql.exec(
    "SELECT 1 FROM records WHERE key=? AND scope GLOB 'personal:*' AND json_extract(value,'$.requestedByMe')=1 LIMIT 1 OFFSET 1",
    key,
  ).toArray().length > 0
}
export function migrateRequests(db: DB) {
  if (db.get("migrations", "requests")) return
  db.tx(() => {
    // Older settled ledger entries only have titles. Only live holds link
    // an account to an unambiguous song ID.
    for (const j of db.all("jobs")) {
      if (j.repair) continue
      const hold = db.get("holds", j.id)
      if (hold?.reason === "request") rememberRequest(db, hold.user, j.songId)
    }
    db.put("migrations", "requests", true)
  })
}
function visible(db: DB, a: Actor, s: Doc) {
  return a.reviewer || s.status === "ready" || db.get("personal:" + a.user.id, s.id)?.requestedByMe
}
export function visibleSong(db: DB, a: Actor, key: string) {
  const s = song(db, key)
  check(visible(db, a, s), "Song not found", 404)
  return s
}
// A recording is the source before separation. The Original preset may
// contain corrections. Only a pending report can authorize this extra URL.
function reviewRecording(db: DB, songId: string, version: string) {
  const rec = db.media<Recording>("recording", songId)
  if (!rec) return
  const url = "/media/" + songId + "/" + version + "-" + rec.generation + "-recording.opus"
  const channels = { original: rec.original }
  return { v: 1, frames: rec.frames, low: channels, high: channels, urls: { low: url, high: url } }
}
export function details(db: DB, s: Doc, a?: Actor, v = s.version, review = false) {
  const info = summary(withMusic(db, s), a ? db.get("personal:" + a.user.id, s.id) : undefined, a?.reviewer)
  if (!v) return { ...info, lyrics: [], audio: {} }
  const selected = version(db, s, v)
  const { files: lossless, compact, recovery, protectedAudio, opusOnly, id: key, songId, ...record } = selected
  const files: Files = opusOnly ? {} : { ...lossless, ...compact }
  const url = (slot: string) => "/media/" + s.id + "/" + key + "-" + slot + (compact?.[slot] ? ".mp3" : ".flac")
  const audio = Object.fromEntries(
    ["original", "lead", "backing", "instrumental"].filter((k) => files[k]).map((k) => [k, url(k)]),
  )
  return {
    ...info,
    ...record,
    ...lyricStatus(selected),
    audio,
    opus: opusDetails(db, s.id, key),
    recording: review ? reviewRecording(db, s.id, key) : undefined,
    vocalSplit:
      files.doubles && files.harmony ? { backing: url("harmony"), doubles: url("doubles") } : undefined,
  }
}
export function media(db: DB, a: Actor, req: Request, s: Doc, path: string, parties: Parties) {
  if (path === "cover") {
    const file = db.media<Asset>("cover", s.id)
    check(file, "Missing artwork", 404)
    return coverDownload(db, file, req)
  }
  const pack = /^([0-9a-f]{32})-([0-9a-f]{32})-(low|high|recording)\.opus$/.exec(path)
  const m = pack || /^([0-9a-f]{32})-(original|lead|backing|instrumental|harmony|doubles)\.(flac|mp3)$/.exec(path)
  check(m, "Missing recording", 404)
  const review = req.headers.get("X-Pjevo-Review"),
    ticket = req.headers.get("X-Pjevo-Play")
  if (review) {
    admin(a)
    const issue = db.get("reports", review),
      r = db.get("repair", issue?.job || "")
    check(
      issue &&
        issue.user !== a.user.id &&
        issue.status === "pending" &&
        r &&
        r.songId === s.id &&
        [r.original, r.fixed].includes(m[1]),
      "Invalid review",
      403,
    )
  } else {
    check(
      ticket && allowsPlayback(db, a, s.id, ticket, parties) && s.version === m[1],
      "Active play required",
      403,
    )
  }
  let file: Asset | undefined
  if (pack?.[3] === "recording") {
    check(review, "Review required", 403)
    const rec = db.media<Recording>("recording", s.id)
    if (rec?.generation === pack[2]) file = rec.file
    else {
      const old = db.get("retiringRecording", pack[2])
      if (old && old.songId === s.id && old.expires > Date.now()) file = old.file
    }
  } else if (pack) file = opusAsset(db, pack[1], pack[2], pack[3])
  else {
    const current = db.media<AudioVersion>("version", m[1])
    check(current && current.songId === s.id, "Version unavailable", 404)
    file = m[3] === "mp3" ? current.compact?.[m[2]] : current.files[m[2]]
    if (!file && m[3] === "mp3") {
      const old = db.get("retiringMp3", m[1])
      if (old && old.expires > Date.now()) file = old.files[m[2]]
    }
    if (!file && m[3] === "flac") {
      // Old tabs may still have the previous set of range URLs.
      const old = db.get("retiringAudio", m[1])
      if (old && old.expires > Date.now()) file = old.files[m[2]]
    }
  }
  check(file, "Missing recording", 404)
  // The path includes the immutable version and stem or pack generation. Revalidate each reuse
  // after checking the current play, even if the previous play was authorized.
  if (review || !req.headers.has("Range")) return download(db, file, req)
  return revalidate(db, file, req, '"' + path + '"', "Cookie, X-Pjevo-Review")
}
export function playlist(db: DB, a: Actor, method: string, key: string, p: Doc) {
  const scope = "lists:" + a.user.id
  if (method === "GET" && !key) return ok(db.all(scope))
  const old = key ? db.get(scope, key) : undefined
  check(!key || old, "Playlist not found", 404)
  if (old) check(p.revision === old.revision, "This playlist changed. Refresh and try again.", 409)
  if (old && method === "DELETE") {
    db.del(scope, key)
    return ok()
  }
  check(old ? method === "PATCH" : method === "POST")
  const name = text(p.name ?? old?.name, 120),
    songIds = p.songIds ?? old?.songIds ?? []
  check(
    name &&
      Array.isArray(songIds) &&
      songIds.length <= 2000 &&
      songIds.every(valid) &&
      new Set(songIds).size === songIds.length,
  )
  const ids = new Set(db.all("song").map((s) => s.id))
  check(songIds.every((k) => ids.has(k)))
  key = key || id()
  return ok(db.put(scope, key, { id: key, name, songIds, revision: (old?.revision ?? 0) + 1 }))
}
export function event(db: DB, a: Actor, p: Doc) {
  check(
    valid(p.eventId) &&
      valid(p.sessionId) &&
      Array.isArray(p.queue) &&
      p.queue.length <= 1000 &&
      p.queue.every(valid),
  )
  check(["add", "move", "remove", "request", "play", "clear", "sync"].includes(p.action))
  const marker = a.user.id + ":" + p.eventId
  if (db.get("events", marker)) return ok()
  if (p.action !== "sync") {
    db.put("events", marker, Date.now())
    const seq = [p.currentId, ...p.queue],
      i = seq.indexOf(p.songId, 1)
    if (i > 0 && ["add", "move", "request"].includes(p.action))
      for (const j of [i - 1, i]) {
        const from = seq[j],
          to = seq[j + 1]
        if (valid(from) && valid(to) && from !== to && db.get("song", from) && db.get("song", to)) {
          const key = from + ":" + to
          db.put("learn", key, { from, to, count: (db.get("learn", key)?.count ?? 0) + 1 })
        }
      }
  }
  db.put("queue", a.user.id, { at: Date.now(), ids: p.queue })
  return ok()
}
export async function suggestions(db: DB, a: Actor, catalog: Catalog, q: URLSearchParams) {
  const after = db.get("song", q.get("after") || "")
  const seed = after && visible(db, a, after) ? after : undefined
  const exclude = new Set((q.get("exclude") || "").split(","))
  const ready = db.all("song").filter((s) => s.status === "ready" && s.id !== seed?.id)
  const counts = new Map<string, number>()
  // Transition keys are "from:to". Seek only the prefix for this song.
  if (seed) {
    for (const row of db.sql.exec(
      "SELECT value FROM records WHERE scope='learn' AND key>=? AND key<?", seed.id + ":", seed.id + ";",
    )) {
      const pair = JSON.parse(String(row.value))
      counts.set(pair.to, pair.count)
    }
  }
  const local = ready
    .sort(
      (a, b) =>
        (counts.get(b.id) || 0) - (counts.get(a.id) || 0) ||
        (b.listenedMs || 0) - (a.listenedMs || 0) ||
        b.createdAt - a.createdAt,
    )
    .map((s) => ({ ...summary(s), source: counts.has(s.id) ? "local" : "library", count: counts.get(s.id) }))
  let catalogUnavailable = false
  const remote = seed ? await catalog.search("", false, seed).catch(() => {
    catalogUnavailable = true
    return []
  }) : []
  const all = [
    ...local.filter((s) => s.count),
    ...remote.map((s) => {
      const key = db.get<string>("recordings", s.externalId)
      const local = key && db.get("song", key)
      return { ...s, source: "catalog", id: local && visible(db, a, local) ? key : undefined }
    }),
    ...local.filter((s) => !s.count),
  ]
  const seen = new Set([seed?.id, seed?.externalId].filter(Boolean))
  const items = all.filter((s: Doc) => {
    if ([s.id, s.externalId].some((k) => k && (exclude.has(k) || seen.has(k)))) return false
    if (s.id) seen.add(s.id)
    if (s.externalId) seen.add(s.externalId)
    return true
  })
  const start = Math.max(0, Number(q.get("cursor")) || 0),
    limit = Math.min(50, Math.max(1, Number(q.get("limit")) || 8))
  return ok({
    catalogUnavailable: catalogUnavailable || undefined,
    items: items.slice(start, start + limit),
    nextCursor: items.length > start + limit ? String(start + limit) : null,
  })
}
export function schedule(db: DB, a: Actor, s: Doc) {
  const job = id()
  reserveRequest(db, a, job, s.title)
  db.del("savedRequests", s.id) // Legacy single-owner record.
  db.put("jobs", job, {
    id: job,
    songId: s.id,
    createdAt: Date.now(),
    phase: "prepare",
    resubmitted: s.status === "failed",
    attempts: 0,
    readyAt: 0,
  })
  Object.assign(s, {
    status: "processing",
    stage: "Queued",
    progress: s.hasSource ? 5 : 0,
    error: null,
    retry: undefined,
  })
  db.put("song", s.id, s)
}
export function joinProcessing(db: DB, a: Actor, s: Doc) {
  const job = db.all("jobs").find((j) => !j.repair && j.songId === s.id)
  check(job, "Missing job", 409)
  reserveRequest(db, a, job.id, s.title, true)
}
export function request(db: DB, a: Actor, p: Doc, source?: Asset, cover?: Asset, digest?: string) {
  const key = p.catalogId || p.externalId || null
  check(!key || (typeof key === "string" && external.test(key)))
  if (p.requestId) {
    check(valid(p.requestId) && !key && source)
    visibleSong(db, a, p.requestId)
  }
  const existing =
    p.requestId ||
    (key && db.get<string>("recordings", key)) ||
    (!key && digest && db.get<string>("uploads", digest))
  const s: Doc = existing
    ? song(db, existing)
    : {
        id: id(),
        title: text(p.title) || "Recording",
        artist: musicText(p.artist),
        album: musicText(p.album),
        duration: Number.isFinite(p.duration) && p.duration > 0 && p.duration <= 1200 ? p.duration : 0,
        cover: key ? "/api/artwork/" + key : null,
        externalId: key,
        catalogSource: p.catalogSource === "video" ? "video" : undefined,
        createdAt: Date.now(),
        hasLyrics: false,
        hasStems: false,
        hasSource: false,
        status: "requested",
        stage: "Waiting for audio",
        error: null,
      }
  if (s.status === "processing") joinProcessing(db, a, s)
  const personal = rememberRequest(db, a.user.id, s.id)
  if (
    s.status === "ready" ||
    s.status === "processing" ||
    (existing && !source && !p.acquire) ||
    (source && s.hasSource && s.status === "failed")
  )
    return summary(withMusic(db, s), personal)
  check(key || source)
  // An attachment can supply corrections to a saved request. Never retain
  // credits from the old artist when the user has replaced the byline.
  if (source && existing) {
    s.title = text(p.title) || s.title
    const artist = musicText(p.artist)
    if (artist && artist !== s.artist) {
      s.artist = artist
      delete s.artists
    }
  }
  if (source || !s.album) s.album = musicText(p.album) || s.album
  if (source || !s.artists?.length) s.artists = artistNames(p.artists) ?? s.artists
  if (key) db.put("recordings", key, s.id)
  if (source) {
    check(!s.hasSource, "Source already saved", 409)
    if (digest && !s.externalId) {
      db.put("uploads", digest, s.id)
      s.sourceKey = digest
    }
    db.put("source", s.id, source)
    publish(db, { source })
    if (cover) {
      db.put("cover", s.id, cover)
      publish(db, { cover })
      s.cover = "/media/" + s.id + "/cover"
    }
    s.hasSource = true
    if (p.lyrics) {
      const parsed = parseLrc(p.lyrics)
      db.put("sheet", s.id, { lyrics: parsed, credit: "Imported lyrics", lyricsEdited: true })
      s.hasLyrics = true
    }
  }
  if (source || p.acquire === true) schedule(db, a, s)
  else db.put("song", s.id, s)
  return summary(s, personal)
}
function parseLrc(value: string) {
  check(typeof value === "string" && value.length <= 256000)
  const rows = value
    .split(/\r?\n/)
    .flatMap((line) => {
      const words = line.replace(/\[[^\]]+\]/g, "").trim()
      if (!words) return []
      return Array.from(line.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g), (m) => ({
        start: Number(m[1]) * 60 + Number(m[2]),
        text: words,
      }))
    })
    .sort((a, b) => a.start - b.start)
  check(rows.length, "Choose a timed LRC file")
  return lines(rows.map((row, i) => ({ ...row, end: rows[i + 1]?.start ?? Math.min(row.start + 5, 1200) })))
}
export function remove(db: DB, s: Doc) {
  clearMusic(db, s.id)
  cancelOpus(db, s.id)
  cancelRecording(db, s.id)
  const rec = db.get<Recording>("recording", s.id)
  if (rec) {
    db.retire(keys({ recording: rec.file }))
    db.del("recording", s.id)
  }
  const files: Files = {}
  for (const name of ["cover", "source"]) {
    const file = db.get<Asset>(name, s.id)
    if (file) files[name] = file
  }
  db.retire(keys(files))
  for (const row of db.sql
    .exec("SELECT key,value FROM records WHERE scope='version' AND json_extract(value,'$.songId')=?", s.id)
    .toArray()) {
    const v: Version = JSON.parse(String(row.value))
    db.retire([...keys(v.files), ...keys(v.compact ?? {})])
    const work = db.get("compactQueue", v.id)
    if (work?.attempt) db.del("parts:" + work.attempt)
    db.del("compactQueue", v.id)
    db.del("retiringAudio", v.id)
    db.del("retiringMp3", v.id)
    removeOpus(db, String(row.key))
    db.del("version", String(row.key))
  }
  for (const j of db.all("jobs").filter((j) => j.songId === s.id)) {
    settleRequest(db, j.id, false)
    db.del("jobs", j.id)
  }
  // Imported songs have a checksum receipt in the migrated scope.
  for (const name of ["song", "cover", "source", "sheet", "migrated", "savedRequests", "instrumentalScan"])
    db.del(name, s.id)
  for (const key of [s.externalId, s.requestedExternalId]) if (key) db.del("recordings", key)
  if (s.sourceKey) db.del("uploads", s.sourceKey)
  for (const play of db.all("active").filter((p) => p.song === s.id)) settle(db, play.id, false)
  db.sql.exec("DELETE FROM records WHERE scope='active' AND json_extract(value,'$.song')=?", s.id)
  db.sql.exec("DELETE FROM records WHERE scope LIKE 'personal:%' AND key=?", s.id)
  db.sql.exec(
    "DELETE FROM records WHERE scope IN ('reports','repair','votes') AND json_extract(value,'$.songId')=?",
    s.id,
  )
  db.clearSongDependents()
  for (const row of db.sql.exec("SELECT scope,key,value FROM records WHERE scope LIKE 'lists:%'").toArray()) {
    const p = JSON.parse(String(row.value))
    if (p.songIds.includes(s.id))
      db.put(String(row.scope), String(row.key), {
        ...p,
        revision: p.revision + 1,
        songIds: p.songIds.filter((k: string) => k !== s.id),
      })
  }
}
export function decision(db: DB, r: Doc, approve: boolean) {
  check(r.status === "pending", "Already decided", 409)
  const pending = db
    .all("reports")
    .filter((i) => i.fingerprint === r.fingerprint && i.status === "pending")
    .sort((x, y) => x.at - y.at || x.id.localeCompare(y.id))
  check(pending[0]?.id === r.id, "Review the earliest report first", 409)
  if (approve) {
    reward(db, r.user, r.title)
    for (const i of pending.slice(1)) db.put("reports", i.id, { ...i, status: "duplicate" })
  }
  db.put("reports", r.id, { ...r, status: approve ? "approved" : "rejected" })
  reportClosed(db, r.songId)
}
// Only the reviewer gets account identities. Never send the user record,
// which also contains preferences, credits and other private state.
function requesters(db: DB, kind: "song" | "repair") {
  const cached = db.requesterLists.get(kind)
  if (cached) return cached
  const source = kind === "song"
    ? "SELECT key target, substr(scope,10) owner FROM records INDEXED BY requesters_by_song WHERE scope GLOB 'personal:*' AND json_extract(value,'$.requestedByMe')=1"
    : "SELECT DISTINCT json_extract(value,'$.job') target, json_extract(value,'$.user') owner FROM records WHERE scope='reports'"
  const rows = db.sql.exec(
    `SELECT target, owner, json_extract(u.value,'$.name') name
     FROM (${source}) JOIN records u ON u.scope='users' AND u.key=owner ORDER BY target,owner`,
  )
  const result = new Map<string, Doc[]>()
  let count = 0
  for (const { target, owner, name } of rows) {
    count++
    const key = String(target)
    const people = result.get(key) ?? []
    people.push({ id: owner, name })
    result.set(key, people)
  }
  if (count <= 5000) db.requesterLists.set(kind, result)
  return result
}
// The shared catalog is not a request history. Return only eligible IDs
// alongside the authorized repairs, independently of client-side filtering.
export function requests(db: DB, a: Actor) {
  const repairs = visibleRepairs(db, a)
  if (!a.reviewer) {
    const songs = db.all("personal:" + a.user.id).filter((s) => s.requestedByMe).map((s) => s.id)
    return { songs, repairs }
  }
  return {
    songs: db.all("song").map((s) => s.id),
    requesters: Object.fromEntries(requesters(db, "song")),
    repairs,
  }
}
// Select the latest repair per song *after* filtering by reporter. Multiple
// people may share a job without sharing their reasons or playback positions.
export function visibleRepairs(db: DB, a: Actor, songId?: string) {
  const latest = new Map<string, Doc>()
  if (a.reviewer) {
    const reporters = requesters(db, "repair")
    for (const j of db.all("repair")) {
      if ((songId && j.songId !== songId) || latest.get(j.songId)?.createdAt >= j.createdAt) continue
      const { original, fixed, note, partPositions, ...job } = j
      latest.set(j.songId, { ...job, requesters: reporters.get(j.id) ?? [] })
    }
    return [...latest.values()].sort((x, y) => y.createdAt - x.createdAt)
  }
  const rows = db.sql.exec(
    `SELECT r.value job, json_group_array(DISTINCT json_extract(i.value,'$.reason')) reasons,
            min(json_extract(i.value,'$.position')) position
     FROM records i INDEXED BY reports_by_user
     JOIN records r ON r.scope='repair' AND r.key=json_extract(i.value,'$.job')
     WHERE i.scope='reports' AND json_extract(i.value,'$.user')=?
       ${songId === undefined ? "" : "AND json_extract(i.value,'$.songId')=?"}
     GROUP BY r.key ORDER BY json_extract(r.value,'$.createdAt') DESC`,
    a.user.id,
    ...(songId === undefined ? [] : [songId]),
  )
  for (const row of rows) {
    const { original, fixed, note, partPositions, ...job } = JSON.parse(String(row.job))
    if (!latest.has(job.songId))
      latest.set(job.songId, { ...job, reasons: JSON.parse(String(row.reasons)), position: row.position })
  }
  return [...latest.values()]
}
function enqueueRepair(db: DB, r: Doc) {
  db.put("repair", r.id, r)
  if (!db.get("jobs", r.id))
    db.put("jobs", r.id, {
      id: r.id, songId: r.songId, repair: true, createdAt: Date.now(),
      phase: "prepare", readyAt: 0, attempts: 0,
    })
}

// An operator can replay one unresolved pre-picker report. Never accept a
// replacement language, song or text from the caller, or create a new vote.
export function retryLanguage(db: DB, job: string) {
  const r = db.get("repair", job)
  check(r && r.status === "unchanged" && !r.targetLanguage && !r.fixed &&
    r.reasons.length === 1 && r.reasons[0] === "wrong_words", "Repair unavailable", 409)
  const targetLanguage = languageFromNote(r.note)
  const s = song(db, r.songId)
  const current = version(db, s)
  check(targetLanguage && current.id === r.original && current.lyricsDraft && !current.lyricsEdited &&
    !db.all("jobs").some(j => j.songId === s.id) &&
    db.all("reports").some(i => i.job === job && i.songId === s.id && i.status === "pending" &&
      i.reason === "wrong_words" && i.note === r.note), "Report unavailable", 409)
  enqueueRepair(db, {
    ...r, targetLanguage, status: "queued", stage: "Queued", summary: "", progress: 0,
    completedAt: undefined, repairStep: undefined, stepProgress: undefined, retry: undefined,
  })
}

export function feedback(db: DB, a: Actor, s: Doc, method: string, action: string, p: Doc) {
  const personal = a.user.id + ":" + s.id
  const latest = () =>
    db
      .all("repair")
      .filter((r) => r.songId === s.id)
      .sort((x, y) => y.createdAt - x.createdAt)[0]
  if (action) {
    admin(a)
    const r = p.jobId ? db.get("repair", p.jobId) : latest()
    check(r && r.songId === s.id, "Repair unavailable", 404)
    if (action === "preview" && method === "GET") return ok(details(db, s, a, r.fixed ?? r.original))
    check(method === "POST" && !db.get("jobs", r.id))
    if (action === "revert" && r.fixed === s.version) {
      publishVersion(db, s, version(db, s, r.original))
      r.status = "reverted"
    } else if (action === "apply" && r.fixed && s.version === r.original) {
      publishVersion(db, s, version(db, s, r.fixed))
      r.status = "applied"
    } else check(action === "keep", "Version changed", 409)
    db.put("repair", r.id, r)
  } else if (method === "POST") {
    db.throttle("report:" + a.user.id, 30)
    check(s.status === "ready" && ["good", "bad"].includes(p.rating))
    db.put("votes", personal, { user: a.user.id, songId: s.id, rating: p.rating })
    if (p.rating === "bad") {
      const reasons = [...new Set<string>(Array.isArray(p.reasons) ? p.reasons : [])]
      check(
        reasons.length &&
          reasons.every((r) =>
            [
              "early",
              "late",
              "drift",
              "wrong_words",
              "wrong_language",
              "missing_lyrics",
              "wrong_part",
              "lead_bleed",
              "backing",
              "artifacts",
              "other",
            ].includes(r),
          ),
      )
      const position = p.position ?? null
      check(
        position === null
          ? !reasons.includes("wrong_part")
          : Number.isFinite(position) && position >= 0 && position <= s.duration,
      )
      const now = Date.now(),
        note = text(p.note, 600)
      const explicit = reasons.includes("wrong_language")
      check(explicit ? lyricLanguage(p.targetLanguage) : p.targetLanguage === undefined)
      const targetLanguage = explicit ? p.targetLanguage :
        reasons.some(reason => ["wrong_words", "missing_lyrics", "other"].includes(reason))
          ? languageFromNote(note) : undefined
      const old = latest()
      const r: Doc =
        old?.status === "queued" && old.original === s.version && old.targetLanguage === targetLanguage
          ? old
          : {
              id: id(),
              songId: s.id,
              createdAt: now,
              original: s.version,
              status: "queued",
              stage: "Queued",
              progress: 0,
              summary: "",
              reasons: [],
              targetLanguage,
              partPositions: [],
              position,
              note,
              previewAudio: false,
              previewLyrics: false,
            }
      let added = false
      // Collapse overlapping lyric reasons into a single language report.
      // Keep any separately marked mix, part or timing issue.
      const submitted = explicit ? reasons.filter(reason => !["wrong_words", "missing_lyrics"].includes(reason)) : reasons
      for (const reason of submitted) {
        const language = (explicit ? reason === "wrong_language" : ["wrong_words", "missing_lyrics", "other"].includes(reason))
          ? targetLanguage : undefined
        const fingerprint = language ? [s.id, s.version, "wrong_language", language].join(":")
          : [s.id, s.version, reason, Math.floor((position ?? 0) / 10)].join(":")
        const prior = db.all("reports").filter((i) => i.fingerprint === fingerprint)
        if (prior.some((i) => i.status === "approved" || (i.user === a.user.id && i.status === "pending")))
          continue
        const key = id()
        db.put("reports", key, {
          id: key,
          user: a.user.id,
          songId: s.id,
          title: s.title,
          reason,
          targetLanguage: language,
          note,
          position: reason === "wrong_language" ? null : position,
          job: r.id,
          fingerprint,
          at: now,
          status: "pending",
        })
        if (!r.reasons.includes(reason)) r.reasons.push(reason)
        if (reason === "wrong_part") r.partPositions.push(position)
        added = true
      }
      if (added) {
        if (explicit && !r.reasons.includes("wrong_language")) delete r.targetLanguage
        enqueueRecording(db, s.id, s.version)
        enqueueRepair(db, r)
      }
    }
  } else check(method === "GET")
  const votes = db.sql.exec(
    `SELECT count(*) FILTER (WHERE json_extract(value,'$.rating')='good') AS good,
            count(*) FILTER (WHERE json_extract(value,'$.rating')='bad') AS bad
     FROM records INDEXED BY votes_by_song
     WHERE scope='votes' AND json_extract(value,'$.songId')=?`,
    s.id,
  ).one()
  return ok({
    good: votes.good,
    bad: votes.bad,
    job: visibleRepairs(db, a, s.id)[0] ?? null,
  })
}
