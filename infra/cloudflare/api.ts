import {
  type Doc,
  type Actor,
  DB,
  admin,
  check,
  id,
  valid,
  lines,
  ok,
  body,
  song,
  Problem,
  hash,
  text,
} from "./state.ts"
import { account, identify, live, session, sessionKey } from "./accounts.ts"
import { Snapshots } from "./snapshots.ts"
import { Parties } from "./party.ts"
import { playback, releaseRequest } from "./wallet.ts"
import { Catalog, external } from "./catalog.ts"
import {
  details,
  summary,
  version,
  publishVersion,
  decision,
  feedback,
  playlist,
  event,
  remove,
  media,
  joinProcessing,
  schedule,
  request,
  sharedRequest,
  migrateRequests,
  requests,
  visibleRepairs,
  visibleSong,
  suggestions,
} from "./library.ts"
import { MusicBrainz, clearMusic, queueMusic, withMusic } from "./musicbrainz.ts"
import { Scheduler, waitingForProcessing, listing } from "./jobs.ts"
import { MAX, MB, upload, collect } from "./objects.ts"
import { reuseOpus } from "./opus.ts"
import { recordingStatus } from "./recordings.ts"

export class API {
  private parties: Parties
  private snapshots: Snapshots
  catalog: Catalog
  scheduler: Scheduler
  music: MusicBrainz
  constructor(
    public db: DB,
    ctx: DurableObjectState,
  ) {
    migrateRequests(db)
    this.snapshots = new Snapshots(db)
    this.parties = new Parties(db)
    this.music = new MusicBrainz(db)
    this.catalog = new Catalog(db, ctx)
    this.scheduler = new Scheduler(db, this.catalog, ctx)
  }
  private async health() {
    const db = this.db
    return {
      ok: true,
      name: "Pjevo",
      website: "https://pjevo.com",
      accounts: true,
      hosted: true,
      snapshotVersion: 1,
      revision: db.env.PJEVO_REVISION,
      playlists: true,
      provider: await this.catalog.health(),
      offline: false,
      musicBrainz: this.music.enabled,
      astra: false,
      queuePriority: true,
      resumableUpdates: true,
      chunkedImports: true,
      languageReports: true,
      transcribe: true,
      importLyrics: !!db.env.PJEVO_IMPORT_LYRICS,
      modelWorkers: {
        mode: "remote",
        online: db.all("worker").filter((w) => w.at > Date.now() - 90000).length,
      },
    }
  }
  async handle(req: Request) {
    const db = this.db,
      url = new URL(req.url),
      q = url.searchParams,
      path = url.pathname,
      method = req.method
    if (path.startsWith("/processor/v2/"))
      return this.scheduler.processor(req, req.headers.get("X-Worker-ID")!, path.slice(14))
    const get = method === "GET",
      post = method === "POST"
    if (get && path === "/api/health") return ok(await this.health())
    if (post && path === "/api/account/session") return session(db, req)
    const library = get && path === "/api/library"
    const since = req.headers.get("X-Pjevo-Library")
    const health = library && (!since || q.has("health")) ? await this.health() : undefined
    const a = identify(db, req, await sessionKey(req))
    check(a, "Sign in", 401)
    this.music.start()
    if (library) return ok({ ...this.snapshots.read(a, since), health })
    const [, root, section, key = "", action = "", sub = "", ...extra] = path.split("/")
    if (root === "media" && (get || method === "HEAD") && valid(section) && !action)
      return media(db, a, req, visibleSong(db, a, section), key, this.parties)
    check(root === "api" && !extra.length, "Unknown route", 404)
    if (section === "import" && method === "PUT") {
      check(valid(key) && ["file", "cover"].includes(action) && /^\d+$/.test(sub))
      const validate = () => {
        live(db, a)
        this.importOwner(a, key)
      }
      validate()
      return upload(db, req, "import:" + key, action, Number(sub), action === "file" ? MAX : 4 * MB, validate)
    }
    const p = get ? {} : await body(req, path === "/api/party" ? 64 * 1024 : undefined)
    if (!get) {
      // An async body read may have overlapped a concurrent account update.
      live(db, a)
      a.user = db.get("users", a.user.id)!
    }
    if (post && path === "/api/party") return this.parties.handle(a, p, req)
    if (section === "account") {
      if (key !== "review") {
        const response = await account(db, req, a, [key, action].filter(Boolean).join("/"), p)
        // Session replacement, logout and revocation also retire open watches.
        if (response.headers.has("Set-Cookie"))
          this.parties.disconnect(a.user.id, key === "security" && p.action === "delete" ? undefined : a.session.id)
        if (post && key === "security" && p.action === "revoke")
          this.parties.disconnect(a.user.id, p.id)
        return response
      }
      admin(a)
      const issue = db.get("reports", get ? action : p.id)
      check(issue && issue.user !== a.user.id && issue.status === "pending", "Report unavailable", 403)
      if (post) {
        check(typeof p.approve === "boolean")
        db.tx(() => decision(db, issue, p.approve))
        return ok()
      }
      check(get)
      const job = db.get("repair", issue.job),
        s = song(db, issue.songId)
      check(job, "Repair unavailable", 404)
      return ok({
        status: job.status,
        recordingStatus: recordingStatus(db, s.id),
        duration: s.duration,
        original: details(db, s, a, job.original, true),
        fixed: job.fixed ? details(db, s, a, job.fixed, true) : null,
      })
    }
    if (section === "import" && post) {
      if (!key) {
        db.throttle("upload:" + a.user.id, 20)
        const token = id()
        db.put("imports", token, { user: a.user.id, expires: Date.now() + 3600000 })
        db.wake(Date.now() + 3600000)
        return ok({ token })
      }
      check(valid(key) && action === "finish")
      this.importOwner(a, key)
      // The shared browser encodes this one multipart field as a JSON list.
      if (typeof p.artists === "string") {
        check(p.artists.length <= 32768)
        try {
          p.artists = JSON.parse(p.artists)
        } catch {
          throw new Problem(400, "Invalid request")
        }
      }
      if (p.catalogLink) {
        const [row] = await this.catalog.search(text(p.catalogLink, 2048))
        check(row, "Recording unavailable")
        p.catalogId = row.externalId
        p.catalogSource = row.catalogSource
        if (!text(p.title)) p.title = row.title
        if (!text(p.artist)) p.artist = row.artist
        if (!p.artists && p.artist === row.artist) p.artists = row.artists
        if (!text(p.album)) p.album = row.album
      }
      const group = "import:" + key
      const source = collect(db, group, "file", "application/octet-stream", p.size)
      const cover = p.coverSize ? collect(db, group, "cover", p.coverType, p.coverSize) : undefined
      if (cover) check(["image/jpeg", "image/png", "image/webp", "image/avif"].includes(cover.type))
      const digest = await hash(source.parts.map((c) => c.digest).join(":"))
      live(db, a)
      const item = db.tx(() => {
        this.importOwner(a, key)
        const result = request(
          db,
          a,
          {
            title: p.title,
            artist: p.artist,
            artists: p.artists,
            album: p.album,
            requestId: p.requestId,
            catalogId: p.catalogId,
            catalogSource: p.catalogSource,
            lyrics: p.lyrics,
          },
          source,
          cover,
          digest,
        )
        db.del(group)
        db.del("imports", key)
        return result
      })
      this.scheduler.plan()
      return ok(item)
    }
    if (section === "search" && get)
      return ok(await this.catalog.search(q.get("q")?.trim() || "", q.get("source") === "video"))
    if (section === "artwork" && get) return this.catalog.artwork(key)
    if (section === "suggestions" && get) return suggestions(db, a, this.catalog, q)
    if (section === "requests" && get && !key) return ok(requests(db, a))
    if (section === "requests" && post) {
      check(typeof p.externalId === "string" && external.test(p.externalId))
      if (p.acquire)
        check((await this.catalog.eligible("audio", p)).length, "Attach audio for this recording", 409)
      live(db, a)
      const result = db.tx(() =>
        request(db, a, {
          externalId: p.externalId,
          catalogSource: p.catalogSource,
          title: p.title,
          artist: p.artist,
          artists: p.artists,
          album: p.album,
          duration: p.duration,
          acquire: p.acquire === true,
        }),
      )
      this.scheduler.plan()
      return ok(result)
    }
    if (section === "songs" && action === "retry" && post) {
      const target = visibleSong(db, a, key)
      if (!target.hasSource && p.acquire)
        check((await this.catalog.eligible("audio", target)).length, "Attach audio for this recording", 409)
      live(db, a)
    }
    if (section === "repairs" && get) return ok(visibleRepairs(db, a))
    if (section === "songs" && valid(key) && action === "metadata" && post && !sub)
      return this.music.edit(a, key, p)
    if (section === "songs" && !key && get) return ok(listing(db, a.user.id, a.reviewer))
    const route = () => {
      if (section === "playlists")
        return playlist(db, a, method, key, method === "DELETE" ? { revision: Number(q.get("revision")) } : p)
      if (section === "queue" && key === "events" && post) return event(db, a, p)
      if (section === "playback" && post) return ok(playback(db, a, p, this.parties))
      check(section === "songs" && valid(key), "Unknown route", 404)
      const s = visibleSong(db, a, key)
      if (!action && get) return ok(details(db, s, a))
      const personal = "personal:" + a.user.id
      const history = db.get(personal, key) ?? { id: key, liked: false, playedAt: null, plays: 0 }
      if (action === "cancel" && post && !sub) {
        const job = db.all("jobs").find((j) => j.songId === key && !j.repair)
        const error = "This request can no longer be canceled."
        check(waitingForProcessing(s, job), error, 409)
        // A replayed withdrawal by a reviewer must never cancel the remaining person's request.
        const shared = sharedRequest(db, key)
        if (p.review === true) {
          check(a.reviewer && !history.requestedByMe, error, 403)
          check(!shared, error, 409)
        } else check(history.requestedByMe, error, 403)
        if (shared) {
          db.put(personal, key, { ...history, requestedByMe: false })
          if (job) releaseRequest(db, job.id, a.user.id)
        } else remove(db, s)
        return ok()
      }
      if (action === "feedback") return feedback(db, a, s, method, sub, p)
      // Personal plays count only once the listening threshold settles the hold.
      if (action === "played" && post) return ok(summary(withMusic(db, s), history))
      if (action === "listening" && post) {
        check(
          typeof p.session === "string" &&
            /^[a-f0-9-]{32,36}$/.test(p.session) &&
            Number.isSafeInteger(p.elapsedMs) &&
            p.elapsedMs >= 0,
        )
        const scope = "listen:" + a.user.id,
          k = p.session + ":" + key
        const past = db.get<number>(scope, k) ?? 0
        if (p.elapsedMs > past) {
          s.listenedMs = (s.listenedMs || 0) + Math.min(p.elapsedMs - past, 1200000)
          db.put(scope, k, p.elapsedMs)
          db.put("song", key, s)
        }
        return ok({ listenedMs: s.listenedMs ?? 0 })
      }
      if (action === "retry" && post) {
        // Two people can both choose to retrieve the same saved recording.
        if (s.status === "processing") {
          if (history.requestedByMe) joinProcessing(db, a, s)
        } else if (s.status !== "ready") {
          check(s.hasSource || (s.externalId && p.acquire === true), "Attach audio first")
          schedule(db, a, s)
        }
        return ok(summary(withMusic(db, s), history))
      }
      if (!action && method === "PATCH" && typeof p.liked === "boolean" && Object.keys(p).length === 1) {
        db.put(personal, key, { ...history, liked: p.liked })
        return ok(details(db, s, a))
      }
      admin(a)
      if (action === "prioritize" && post) {
        const j = db.all("jobs").find((j) => j.songId === key && !j.repair && j.phase !== "leased")
        check(j, "Already processing", 409)
        db.put("jobs", j.id, { ...j, priority: Date.now() })
        return ok()
      }
      if (!action && method === "PATCH") {
        const before = [s.title, s.artist]
        if (p.title !== undefined) {
          check(text(p.title))
          s.title = text(p.title)
        }
        if (p.artist !== undefined) s.artist = text(p.artist)
        if (before[1] !== s.artist) delete s.artists
        if (before[0] !== s.title || before[1] !== s.artist) {
          clearMusic(db, s.id)
          queueMusic(db, s)
        }
        if (p.lyrics !== undefined) {
          const v = version(db, s)
          publishVersion(db, s, {
            ...v,
            id: id(),
            lyrics: lines(p.lyrics, s.duration),
            lyricsEdited: true,
            lyricsDraft: false,
            credit: "Edited lyrics",
            catalogLyrics: undefined,
            alignmentModel: undefined,
          })
          reuseOpus(db, v.id, s.version)
        }
        db.put("song", s.id, s)
        return ok(details(db, s, a))
      }
      if (!action && method === "DELETE") {
        remove(db, s)
        return ok()
      }
      if (action === "review" && post) throw new Problem(503, "Online text review is disabled")
      throw new Problem(404, "Unknown route")
    }
    // A read-only miss (for example a removed song) must not roll back a
    // transaction and discard the warm Library for every other session.
    const result = get ? route() : db.tx(route)
    if (!get && ["feedback", "retry", "prioritize", "cancel"].includes(action)) this.scheduler.plan()
    return result
  }
  importOwner(a: Actor, key: string) {
    const record = this.db.get("imports", key)
    check(record?.user === a.user.id && record.expires > Date.now(), "Upload expired", 403)
  }
}
