import { musicList, queueMusic } from "./musicbrainz.ts"
import { type Doc, DB, check, id, valid, ok, body, song, lines, text, Problem } from "./state.ts"
import { type Catalog, Retry, artistNames, musicText } from "./catalog.ts"
import { type Asset, type Files, upload, collect, download, MAX, MB, publish, keys } from "./objects.ts"
import { type Version, version, publishVersion, decision, sharedRequest, summary, retryLanguage } from "./library.ts"
import { settleRequest } from "./wallet.ts"
import { claimScan, eligibleForDetection, scanInputs } from "./instrumentals.ts"
import { claimOpus, opusStatus, processOpus, requestOpusRebuild, reuseOpus } from "./opus.ts"
import { requestRepack, processRepack } from "./repack.ts"
import { claimCompact, compactRequest, repairInput } from "./compact.ts"
import { claimRecording, expireRecordings, recordingRequest } from "./recordings.ts"

const leaseTime = 120000
const outputs = ["original", "lead", "backing", "instrumental", "harmony", "doubles"]
// Only these display fields may come from the source file. Do not copy
// arbitrary processor data, MusicBrainz IDs or matching status onto a song.
function applyTags(s: Doc, tags?: Doc) {
  if (!tags) return
  if (s.title === "Recording") s.title = musicText(tags.title) || s.title
  if (!s.artist) s.artist = musicText(tags.artist)
  if (!s.album) s.album = musicText(tags.album)
  const albumArtist = musicText(tags.album_artist) || musicText(tags.albumartist)
  const position = (v: unknown) => Number(/^(\d{1,4})(?:\/\d+)?$/.exec(musicText(v))?.[1])
  const year = Number(/^(\d{4})/.exec(musicText(tags.date) || musicText(tags.year))?.[1])
  const track = position(tags.track), disc = position(tags.disc)
  if (albumArtist || year || track || disc)
    s.music = {
      albumArtist: albumArtist || undefined,
      year: year || undefined,
      track: track || undefined,
      disc: disc || undefined,
    }
}
function current(db: DB, j: Doc) {
  const fresh = db.get("jobs", j.id)
  return fresh && fresh.attempt === j.attempt && fresh.phase === j.phase ? fresh : undefined
}
function progress(db: DB, j: Doc, patch: Doc) {
  const scope = j.repair ? "repair" : "song",
    key = j.repair ? j.id : j.songId
  const old = db.get(scope, key)
  check(old, "Missing job", 409)
  db.put(scope, key, { ...old, ...patch })
}
type QueueValidity = { until: number; queued: boolean }
function sorted(db: DB, validity?: QueueValidity) {
  const jobs = db.all("jobs")
  if (jobs.length < 2) return jobs
  const pending = new Set(jobs.filter((j) => !j.repair).map((j) => j.songId))
  const rank = new Map<string, number>()
  for (const queue of pending.size ? db.all("queue") : []) {
    if (queue.at < Date.now() - 120000) continue
    if (validity) validity.until = Math.min(validity.until, queue.at + 120001)
    let pos = 0
    for (const key of queue.ids) if (pending.has(key)) rank.set(key, Math.min(pos++, rank.get(key) ?? Infinity))
  }
  const score = (j: Doc) => (j.repair ? -2 : j.priority ? -1 : (rank.get(j.songId) ?? 999999))
  return jobs.sort(
    (x, y) =>
      score(x) - score(y) ||
      (y.priority || 0) - (x.priority || 0) ||
      x.createdAt - y.createdAt ||
      x.id.localeCompare(y.id),
  )
}
// Lyrics may already be available while the song is still queued. A lease
// starts processing even at 0%, and its start time survives automatic retries.
export function waitingForProcessing(s: Doc, j?: Doc) {
  if (s.status === "requested" && !j) return true
  return s.status === "processing" && s.stage === "Queued" && !s.retry &&
    !!j && !j.repair && !j.started && !j.resubmitted && j.phase !== "leased"
}
export function listing(db: DB, owner: string, admin: boolean, validity?: QueueValidity): Doc[] {
  const personal = new Map(db.all("personal:" + owner).map((p) => [p.id, p]))
  const items = db
    .all("song")
    .sort((x, y) => y.createdAt - x.createdAt)
    .map((s) => summary(s, personal.get(s.id), admin) as Doc)
  const map = new Map(items.map((s) => [s.id, s]))
  const jobs = sorted(db, validity)
  if (validity) validity.queued = jobs.length > 0
  // Only for the reviewer display. Cancellation itself always checks the
  // current membership inside the transaction, even for an old browser tab.
  const people = admin && db.requesterLists.get("song")
  const shared = (key: string) => people ? (people.get(key)?.length ?? 0) > 1 : sharedRequest(db, key)
  const canCancel = (s: Doc, j?: Doc) =>
    waitingForProcessing(s, j) && (!!s.requestedByMe || (admin && !shared(s.id)))
  for (const s of items)
    if (s.status === "requested" && (admin || s.requestedByMe))
      s.canCancel = canCancel(s)
  const rates = jobs.length ? db.all("speed") : []
  const rate = rates.length ? rates.reduce((sum, r) => sum + r.ratio, 0) / rates.length : 0.6
  const online = jobs.length ? db.all("worker").filter(w => w.at > Date.now() - 90000) : []
  if (validity) for (const worker of online) validity.until = Math.min(validity.until, worker.at + 90000)
  const lanes = Array.from({ length: Math.max(1, online.length) }, () => 0)
  // Estimate against the entire workload, but number only visible jobs.
  let position = 0
  for (const j of [...jobs.filter((j) => j.phase === "leased"), ...jobs.filter((j) => j.phase !== "leased")]) {
    const s = map.get(j.songId)
    if (!s) continue
    const seconds = j.repair
      ? 30
      : (s.duration || 210) * (rates.find((r) => r.worker === j.worker)?.ratio ?? rate)
    const lane = lanes.indexOf(Math.min(...lanes))
    const remaining = Math.max(2, seconds * (1 - (j.repair ? 0 : (s.progress ?? 0)) / 100))
    lanes[lane] += remaining
    if (!j.repair && (admin || s.requestedByMe))
      Object.assign(s, {
        processingPosition: ++position,
        canCancel: canCancel(s, j),
        canPrioritize: admin && j.phase !== "leased" && position > 1,
        etaSeconds: Math.ceil(lanes[lane]),
        progressRate: 100 / seconds,
      })
  }
  return musicList(db, items.filter((s) => admin || s.status === "ready" || s.requestedByMe))
}
function retry(db: DB, j: Doc, error?: Retry, phase = "prepare", failure?: string) {
  if (j.attempt) db.del("parts:" + j.attempt)
  const attempts = j.attempts + 1
  if (failure || (!error && attempts >= 4)) {
    progress(db, j, {
      status: "failed",
      stage: "Failed",
      error: failure || "Processing failed. Retry this recording.",
      completedAt: Date.now(),
      retry: undefined,
    })
    db.del("jobs", j.id)
    settleRequest(db, j.id, false)
    return
  }
  const readyAt = error?.until ?? Date.now() + 1000 * Math.min(300, 2 ** attempts)
  db.put("jobs", j.id, {
    ...j,
    phase,
    attempts,
    readyAt,
    attempt: undefined,
    worker: undefined,
    expires: undefined,
  })
  progress(db, j, {
    status: j.repair ? "queued" : "processing",
    stage: "Queued",
    retry: error ? { retryAt: readyAt, attempt: attempts, provider: error.provider } : undefined,
  })
}
export class Scheduler {
  private notifiedRecording?: string
  constructor(
    public db: DB,
    public catalog: Catalog,
    private ctx: DurableObjectState,
  ) {}
  notify() {
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send("work")
      } catch {}
    }
  }
  plan(notify = true) {
    const db = this.db
    let when = Infinity,
      fetching = 0,
      waiting = false
    const jobs = db.all("jobs")
    for (const j of jobs)
      if (j.expires) {
        when = Math.min(when, j.expires)
        if (j.phase === "fetching") fetching++
      }
    for (const j of jobs) {
      if (j.phase === "prepare" && fetching < 3) when = Math.min(when, j.readyAt || Date.now() + 1)
      if (j.phase === "ready") {
        if (j.readyAt > Date.now()) when = Math.min(when, j.readyAt)
        else waiting = true
      }
    }
    let queued: string | undefined, processing = false
    for (const j of db.all("recordingJob")) {
      if (j.expires > Date.now()) {
        processing = true
        when = Math.min(when, j.expires)
      } else if (j.attempts < 3) queued ??= j.songId
    }
    if (!queued || processing) this.notifiedRecording = undefined
    else if (notify && queued !== this.notifiedRecording) {
      this.notifiedRecording = queued
      waiting = true
    }
    if (waiting && notify) this.notify()
    if (when !== Infinity) db.wake(when)
  }
  async alarm() {
    const db = this.db
    db.del("clock", "alarm")
    try {
      const now = Date.now()
      for (const j of db.all("jobs"))
        if (j.expires && j.expires <= now)
          db.tx(() => retry(db, j, undefined, j.phase === "leased" ? "ready" : "prepare"))
      const jobs = sorted(db)
      const free = Math.max(0, 3 - jobs.filter((j) => j.phase === "fetching").length)
      const batch = jobs.filter((j) => j.phase === "prepare" && j.readyAt <= now).slice(0, free)
      const tasks = batch.map((j) =>
        this.prepare(db.put("jobs", j.id, { ...j, phase: "fetching", attempt: id(), expires: now + 300000 })),
      )
      this.plan()
      await Promise.all([...tasks, expireRecordings(db).then(() => db.clean())])
    } finally {
      this.plan()
    }
  }
  async prepare(j: Doc) {
    const db = this.db
    try {
      let s = song(db, j.songId)
      const needsAudio = !j.repair && !s.hasSource
      const acquire = needsAudio ? await this.catalog.acquisition(s) : undefined
      if (!current(db, j)) return
      if (needsAudio && !acquire) {
        progress(db, j, { stage: "Retrieving audio", retry: undefined })
        let last = -1
        const result = await this.catalog.audio(s, (n) => {
          if (n >= last + 1 && current(db, j)) {
            last = n
            progress(db, j, { downloadProgress: Math.floor(n), progress: Math.floor(n * 0.05) })
          }
        })
        if (!current(db, j)) return
        db.tx(() => {
          s = song(db, j.songId)
          if (result.recording.externalId !== s.externalId) {
            check(!db.get("recordings", result.recording.externalId))
            s.requestedExternalId = s.externalId
            s.externalId = result.recording.externalId
            s.catalogSource = result.recording.catalogSource
            s.title = result.recording.title
            s.artist = result.recording.artist || s.artist
            s.album = result.recording.album || ""
            s.artists = result.recording.artists
            s.duration = result.recording.duration || s.duration
            s.cover = "/api/artwork/" + s.externalId
            db.put("recordings", s.externalId, s.id)
          }
          if (!s.artist) s.artist = text(result.meta.artist || result.meta.uploader)
          s.album = musicText(result.meta.album) || s.album
          s.artists = artistNames(result.meta.artists) ?? s.artists
          if (s.title === "Recording") s.title = text(result.meta.track || result.meta.title) || s.title
          db.put("source", s.id, result.file)
          publish(db, { source: result.file })
          Object.assign(s, { hasSource: true, stage: "Queued", progress: 5, downloadProgress: 100 })
          db.put("song", s.id, s)
        })
      }
      const cached = db.get("sheet", s.id)
      const report = j.repair && db.get("repair", j.id)
      const needsSheet = j.repair
        ? !report?.targetLanguage && report?.reasons.some((r: string) =>
              r === "missing_lyrics" || r === "wrong_words" || (r === "other" && !s.instrumental),
            )
        : !cached
      const sheet =
        needsSheet && s.duration > 0 && !cached?.lyricsEdited ? await this.catalog.lyrics(s) : undefined
      const active = current(db, j)
      if (!active) return
      db.tx(() => {
        if (sheet?.lyrics?.length || (sheet?.context && !cached?.lyrics)) db.put("sheet", s.id, sheet)
        const update: Doc = { stage: "Queued", retry: undefined }
        if (!j.repair) {
          const matched = !!db.get("sheet", s.id)?.lyrics?.length
          Object.assign(update, { lyricsStage: matched ? "ready" : "pending", hasLyrics: matched })
        }
        progress(db, j, update)
        db.put("jobs", j.id, {
          ...active,
          acquire,
          attempt: undefined,
          phase: "ready",
          expires: undefined,
          readyAt: 0,
          attempts: 0,
        })
      })
    } catch (e) {
      if (current(db, j)) db.tx(() => retry(db, j, e instanceof Retry ? e : undefined))
    }
  }
  claim(worker: string, providers: string[], checkInstrumental: boolean, opus: boolean, compact = 0, cpuRecovery = false, opusRecovery = false, recording = false, languageRepair = false) {
    const db = this.db,
      now = Date.now()
    const jobs = sorted(db)
    if (
      jobs.some((j) => j.worker === worker && j.phase === "leased") ||
      db.all("opusJob").some((j) => j.worker === worker && !j.background && j.expires > now) ||
      db.all("instrumentalScan").some((j) => j.worker === worker && j.expires > now)
    ) return ok({ idle: true })
    if (recording) {
      const review = claimRecording(db, worker, leaseTime)
      if (review) return ok(review)
    }
    let restored: ReturnType<typeof repairInput> | undefined
    let v: Version | undefined
    let r: Doc | undefined
    const j = jobs.find(j => {
      if (j.phase !== "ready" || j.readyAt > now ||
        (j.acquire && (!providers.includes(j.acquire.provider) ||
          (db.get<number>("cooldown", "plugin:" + j.acquire.provider + ":audio") ?? 0) > now)) ||
        jobs.some(other => other.songId === j.songId && other.phase === "leased")) return false
      if (!j.repair) return true
      const report = db.get("repair", j.id)
      check(report, "Missing repair", 409)
      if (report.targetLanguage && !languageRepair) return false
      try {
        const original = version(db, song(db, j.songId), report.original)
        const inputs = repairInput(db, original)
        if (inputs.recovery && (!compact || (inputs.recovery.cpu && !cpuRecovery))) return false
        restored = inputs
        v = original
        r = report
        return true
      } catch (e) {
        // A missing archive is specific to one repair. Without a lease, a
        // failed claim would keep that job first in line on every poll.
        if (!(e instanceof Problem) || ![404, 409, 422].includes(e.status)) throw e
        retry(db, j, undefined, "ready", "Lossless repair inputs unavailable.")
        return false
      }
    })
    if (!j) {
      const scan = checkInstrumental && !jobs.length && claimScan(db, worker, now, leaseTime)
      const pack = !scan && opus && claimOpus(db, worker, now, leaseTime, false, false, opusRecovery)
      const cleanup = !scan && !pack && !jobs.length && compact && claimCompact(db, worker, now, leaseTime, false, compact)
      return ok(scan || pack || cleanup || { idle: true })
    }
    const s = song(db, j.songId),
      sheet = db.get("sheet", s.id)
    const inputs: Files = restored
      ? restored.files
      : j.acquire
        ? {}
        : { source: db.get<Asset>("source", s.id)! }
    const attempt = id()
    db.put("jobs", j.id, { ...j, attempt, worker, started: now, phase: "leased", expires: now + leaseTime })
    progress(db, j, {
      status: "processing",
      stage: j.repair ? "Preparing repair" : j.acquire ? "Retrieving audio" : "Reading audio",
      progress: j.repair || j.acquire ? 0 : 6,
      retry: undefined,
    })
    const info = v
      ? {
          song: {
            id: s.id,
            title: s.title,
            artist: s.artist,
            album: s.album,
            duration: s.duration,
            externalId: s.externalId,
            lyrics: v.lyrics,
            instrumental: v.instrumental,
            credit: v.credit,
            singers: v.singers,
            lyricsEdited: v.lyricsEdited,
            lyricsDraft: v.lyricsDraft,
            repairCredit: v.repairCredit,
          },
          reasons: r!.reasons,
          targetLanguage: r!.targetLanguage,
          position: r!.position,
          partPositions: r!.partPositions,
          note: r!.note,
        }
      : undefined
    return ok({
      id: j.id,
      attempt,
      acquire: j.acquire,
      repair: info,
      recovery: restored?.recovery,
      sheet: r?.targetLanguage ? undefined : sheet,
      duration: s.duration,
      inputs: Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.size])),
    })
  }
  async processor(req: Request, worker: string, path: string) {
    const db = this.db
    if (path === "repair/retry-language" && req.method === "POST") {
      const p = await body(req, 4096)
      check(valid(p.job) && Object.keys(p).length === 1)
      db.tx(() => retryLanguage(db, p.job))
      this.plan()
      return ok()
    }
    if (path.startsWith("recording/")) {
      const result = await recordingRequest(db, req, path.slice(10), worker, leaseTime)
      if (path !== "recording/status" && req.method === "POST") this.plan(path !== "recording/claim")
      return result
    }
    if (path.startsWith("compact/")) return compactRequest(db, req, path.slice(8), worker, leaseTime)
    if (path === "opus/rebuild" && req.method === "POST") return requestOpusRebuild(db, req, worker, leaseTime)
    if (path === "opus/repack" && req.method === "POST") return requestRepack(db, req, worker, leaseTime)
    if (path === "opus/status" && req.method === "GET") return opusStatus(db, req.headers.get("X-Pjevo-Since"))
    if (path === "opus/claim" && req.method === "POST") {
      const p = await body(req, 4096)
      check(p.opus === 1)
      const pack = db.tx(() => claimOpus(db, worker, Date.now(), leaseTime, true, p.historical === true, p.opusRecovery === 1))
      return ok(pack || { idle: true })
    }
    if (path === "events" && req.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair()
      for (const old of this.ctx.getWebSockets(worker)) old.close(1000, "Reconnected")
      const tags = [worker]
      if (worker === db.env.PJEVO_SEARCH_PROCESSOR) {
        const ids = new Set(req.headers.get("X-Pjevo-Search")?.split(","))
        for (const id of ids) {
          if (tags.length < 10 && /^[a-z][a-z0-9-]{0,47}$/.test(id)) tags.push("search:" + id)
        }
      }
      this.ctx.acceptWebSocket(pair[1], tags)
      return new Response(null, { status: 101, webSocket: pair[0] })
    }
    if (path === "claim" && req.method === "POST") {
      const { acquisitionProviders = [], checkInstrumental, opus, compact, cpuRecovery, opusRecovery, recording, languageRepair } = await body(req, 4096)
      check(
        Array.isArray(acquisitionProviders) &&
          acquisitionProviders.length <= 32 &&
          acquisitionProviders.every((id) => typeof id === "string" && /^[a-z][a-z0-9-]{0,47}$/.test(id)),
      )
      db.put("worker", worker, { at: Date.now() })
      const response = db.tx(() => this.claim(
        worker, acquisitionProviders, checkInstrumental === true, opus === 1,
        [1, 2, 3].includes(compact) ? compact : 0, cpuRecovery === 1, opusRecovery === 1, recording === 1,
        languageRepair === 1,
      ))
      this.plan(false)
      return response
    }
    const [key, attempt, op, file, index, ...extra] = path.split("/")
    check(valid(key) && valid(attempt) && !extra.length, "Unknown job", 404)
    const pack = db.get("opusJob", key)
    if (pack?.attempt === attempt) {
      if (pack.repack && op !== "progress" && op !== "fail")
        return processRepack(db, req, worker, key, attempt, op, file, index)
      return processOpus(db, req, worker, leaseTime, key, attempt, op, file, index)
    }
    const leased = () => {
      const j = db.get("jobs", key) ?? db.get("instrumentalScan", key)
      check(
        j && j.phase === "leased" && j.worker === worker && j.attempt === attempt && j.expires > Date.now(),
        "Lease expired",
        409,
      )
      return j
    }
    const job = leased()
    if (job.checkInstrumental) {
      const s = song(db, job.songId)
      check(s.version === job.version, "Recording changed", 409)
      if (op === "input" && req.method === "GET" && scanInputs.includes(file))
        return download(db, version(db, s).files[file], req)
      check(req.method === "POST" && !file)
      const p = await body(req, 4096)
      return db.tx(() => {
        const scan = leased()
        if (op === "finish") {
          check(typeof p.instrumental === "boolean")
          const current = song(db, scan.songId)
          check(current.version === scan.version, "Recording changed", 409)
          publishVersion(db, current, { ...version(db, current), instrumental: p.instrumental })
        } else {
          check(op === "progress" || op === "fail")
          scan.expires = op === "fail" ? 0 : Date.now() + leaseTime
          db.put("instrumentalScan", key, scan)
          db.put("worker", worker, { at: Date.now() })
        }
        return ok()
      })
    }
    if (op === "input" && req.method === "GET") {
      const s = song(db, job.songId)
      const asset =
        job.repair && (outputs.slice(0, 4).includes(file) || file === "source")
          ? repairInput(db, version(db, s, db.get("repair", job.id)!.original)).files[file]
          : !job.repair && file === "source"
            ? db.get<Asset>("source", s.id)
            : undefined
      check(asset, "Input unavailable", 404)
      return download(db, asset, req)
    }
    const group = "parts:" + attempt
    if (op === "output" && req.method === "PUT") {
      check(
        (job.acquire ? file === "source" : outputs.includes(file)) &&
          (!job.repair || ["lead", "backing", "instrumental"].includes(file)) &&
          /^\d+$/.test(index),
      )
      return upload(db, req, group, file, Number(index), job.acquire ? MAX : 432 * MB, () => {
        check(!!leased().acquire === !!job.acquire, "Input changed", 409)
      })
    }
    check(req.method === "POST" && !file)
    const p = await body(req, 1400000)
    if (op === "acquired" || op === "acquisition-error") {
      db.tx(() => {
        const j = leased()
        check(j.acquire && !j.repair, "Acquisition not expected", 409)
        if (op === "acquisition-error") {
          check(["denied", "unavailable", "failed", "rate_limited"].includes(p.error))
          const limit =
            p.error === "rate_limited"
              ? this.catalog.cooldown(j.acquire.provider, "audio", p.retryAfter)
              : undefined
          const message = ["denied", "unavailable"].includes(p.error)
            ? "Audio unavailable. Attach an authorized recording."
            : undefined
          retry(db, j, limit, "ready", message)
          return
        }
        const s = song(db, j.songId)
        check(!s.hasSource && Number.isSafeInteger(p.size) && p.size > 0 && p.size <= MAX)
        const source = collect(db, group, "source", "application/octet-stream", p.size)
        db.put("source", s.id, source)
        publish(db, { source })
        db.del(group, "source")
        db.put("jobs", key, { ...j, acquire: undefined, attempts: 0 })
        progress(db, j, { hasSource: true, stage: "Reading audio", progress: 6, downloadProgress: 100 })
      })
      this.plan()
      return ok()
    }
    if (op === "decoded") {
      const j = leased()
      check(!j.acquire && !j.repair && Number.isFinite(p.duration) && p.duration > 0 && p.duration <= 1200)
      const s = song(db, j.songId)
      s.duration = p.duration
      applyTags(s, p.tags)
      db.put("song", s.id, s)
      const cached = db.get("sheet", s.id)
      if (cached?.lyricsEdited) return ok({ sheet: cached })
      try {
        const sheet = await this.catalog.lyrics(s)
        leased()
        if (sheet.lyrics || sheet.context) db.put("sheet", s.id, sheet)
        else db.del("sheet", s.id)
        progress(db, j, { hasLyrics: !!sheet.lyrics, lyricsStage: sheet.lyrics ? "ready" : "pending" })
        return ok({ sheet })
      } catch (e) {
        if (!(e instanceof Retry)) throw e
        db.tx(() => retry(db, leased(), e))
        this.plan()
        return ok({ deferred: true })
      }
    }
    if (op === "finish") {
      check(!leased().acquire, "Audio required", 409)
      const files: Files = {}
      for (const [name, n] of Object.entries(p.files ?? {})) {
        check(outputs.includes(name) && typeof n === "number")
        files[name] = collect(db, group, name, "audio/flac", n)
      }
      const duration = job.repair ? song(db, job.songId).duration : p.duration
      check(Number.isFinite(duration) && duration > 0 && duration <= 1200)
      await Promise.all(
        Object.values(files).map(async (f) => {
          const head = await db.env.LIBRARY.get(f.parts[0].key, { range: { offset: 0, length: 42 } })
          check(head, "Missing upload")
          const v = new DataView(await head.arrayBuffer())
          check(
            v.byteLength === 42 &&
              v.getUint32(0) === 0x664c6143 &&
              (v.getUint8(4) & 127) === 0 &&
              v.getUint32(18) >>> 12 === 44100 &&
              ((v.getUint32(18) >>> 9) & 7) === 1 &&
              Math.abs(v.getUint32(22) / 44100 - duration) < 0.1,
            "Invalid stem",
            422,
          )
        }),
      )
      db.tx(() => this.finish(leased(), files, p, duration))
    } else if (op === "fail") db.tx(() => retry(db, leased(), undefined, "ready"))
    else if (op === "progress") {
      const j = leased()
      j.expires = Date.now() + leaseTime
      db.put("jobs", key, j)
      db.put("worker", worker, { at: Date.now() })
      if (p.stage) {
        check(Number.isFinite(p.progress) && p.progress >= 0 && p.progress <= 99)
        const info: Doc = { stage: text(p.stage, 80), progress: Math.floor(p.progress) }
        if (j.repair) {
          if (["prepare", "parts", "lyrics", "audio", "verify"].includes(p.step)) info.repairStep = p.step
          if (Number.isFinite(p.percent)) info.stepProgress = Math.min(99, Math.max(0, Math.floor(p.percent)))
        } else if (j.acquire) {
          check(Number.isInteger(p.downloadProgress) && p.downloadProgress >= 0 && p.downloadProgress <= 100)
          info.downloadProgress = p.downloadProgress
        } else if (p.progress >= 8) info.hasDecoded = true
        progress(db, j, info)
      }
      return ok()
    } else throw new Problem(404, "Unknown operation")
    this.plan()
    return ok()
  }
  finish(j: Doc, files: Files, p: Doc, duration: number) {
    const db = this.db,
      s = song(db, j.songId),
      sheet = db.get("sheet", s.id)
    const r = j.repair ? db.get("repair", j.id) : undefined
    const prev = r ? version(db, s, r.original) : undefined
    const audio = Object.keys(files).length > 0
    check(
      r
        ? !audio || (Object.keys(files).length === 3 && files.lead && files.backing && files.instrumental)
        : files.original &&
            files.lead &&
            files.backing &&
            files.instrumental &&
            !!files.harmony === !!files.doubles,
    )
    const v: Version = {
      ...prev,
      id: id(),
      songId: s.id,
      files: { ...prev?.files, ...files },
      lyrics: prev?.lyrics ?? [],
    }
    if (audio && prev) {
      delete v.opusOnly
      delete v.files.doubles
      delete v.files.harmony
      // Only the source recording survives an audio repair unchanged.
      v.protectedAudio = true
      v.compact = prev.compact?.original ? { original: prev.compact.original } : undefined
      if (prev.recovery) v.recovery = {
        v: 1, source: prev.recovery.source,
        files: prev.recovery.files.original ? { original: prev.recovery.files.original } : {},
      }
    }
    if (p.singers) {
      const { count, segments } = p.singers
      check(
        Number.isInteger(count) &&
          count >= 1 &&
          count <= 32 &&
          Array.isArray(segments) &&
          segments.length < 10000,
      )
      check(
        segments.every(
          (x: Doc) =>
            Number.isInteger(x.singer) &&
            x.singer >= 1 &&
            x.singer <= count &&
            Number.isFinite(x.start) &&
            x.start >= 0 &&
            Number.isFinite(x.end) &&
            x.end > x.start &&
            x.end <= duration + 1,
        ),
      )
      v.singers = { count, segments }
    }
    const original = sheet?.lyrics
      ?.filter((l: Doc) => l.start < duration)
      .map((l: Doc) => ({ ...l, end: Math.min(duration, l.end) }))
    if (p.lyrics?.length) {
      if (r?.targetLanguage) {
        check(prev && !prev.lyricsEdited && (prev.lyricsDraft || !prev.lyrics.length) &&
          p.transcribedLanguage === r.targetLanguage && !p.catalogVerified, "Invalid language repair")
        v.lyricsDraft = true
      }
      v.lyrics = lines(p.lyrics, duration)
      if (prev?.lyricsEdited || (!prev && original?.length)) {
        const reference = prev?.lyricsEdited ? prev.lyrics : original
        check(
          v.lyrics.map((l) => l.text).join(" ") === reference.map((l: Doc) => l.text).join(" "),
          "Protected lyrics changed",
        )
      }
    }
    if (!prev) {
      // The decoded callback is skipped for pre-timed uploads and known durations.
      applyTags(s, p.tags)
      if (typeof p.instrumental === "boolean") v.instrumental = p.instrumental && eligibleForDetection(sheet)
      if (original?.length) {
        v.catalogLyrics = original
        v.credit = sheet!.credit
        v.lyricsEdited = sheet!.lyricsEdited
        if (!v.lyrics.length) v.lyrics = original
        else v.alignmentModel = text(p.model)
      } else if (v.lyrics.length) {
        v.lyricsDraft = true
        v.transcriptionModel = text(p.model)
      }
      Object.assign(s, {
        duration,
        status: "ready",
        stage: "Ready to sing",
        progress: 100,
        completedAt: Date.now(),
        mixStage: "done",
      })
      publishVersion(db, s, v)
      // Older agents can still complete an in-flight separation during rollout.
      if (p.instrumental === undefined && eligibleForDetection(v) && eligibleForDetection(sheet))
        db.put("instrumentalScan", s.id, { songId: s.id, version: v.id })
      queueMusic(db, s)
      settleRequest(db, j.id, true)
      const old = db.get("speed", j.worker)?.ratio,
        newRate = Math.max(0.01, Math.min(10, (Date.now() - j.started) / 1000 / duration))
      db.put("speed", j.worker, { worker: j.worker, ratio: old ? 0.7 * old + 0.3 * newRate : newRate })
    } else {
      const verified = !!(
        p.catalogVerified &&
        original?.length &&
        JSON.stringify(original) === JSON.stringify(v.lyrics)
      )
      if (verified) {
        v.lyricsDraft = false
        v.catalogLyrics = original
        v.credit = sheet!.credit
      }
      if (p.repairCredit) v.repairCredit = text(p.repairCredit, 300)
      const changed =
        audio ||
        JSON.stringify(prev.lyrics) !== JSON.stringify(v.lyrics) ||
        JSON.stringify(prev.singers) !== JSON.stringify(v.singers)
      const applied = changed && s.version === prev.id
      if (applied) {
        publishVersion(db, s, v)
        if (!audio) reuseOpus(db, prev.id, v.id)
      }
      progress(db, j, {
        status: applied ? "applied" : "unchanged",
        fixed: applied ? v.id : undefined,
        summary: text(p.summary, 900),
        progress: 100,
        completedAt: Date.now(),
        stage: "Complete",
        previewAudio: !!audio,
        previewLyrics: !!p.lyrics,
        previewParts: !!p.singers,
      })
      if (applied && verified && !prev.lyrics.length) {
        const reports = db
          .all("reports")
          .filter((i) => i.job === j.id && i.reason === "missing_lyrics" && i.status === "pending")
        for (const issue of reports)
          if (db.get("reports", issue.id)?.status === "pending") decision(db, issue, true)
      }
    }
    db.del("jobs", j.id)
    db.del("parts:" + j.attempt)
  }
}
