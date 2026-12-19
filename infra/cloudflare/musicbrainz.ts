// The hosted library owns one outbound request clock across automatic and
// manual matches. Never reuse an incoming request, its headers or its URL.
import { type Actor, type Doc, DB, Problem, admin, bounded, check, id, ok, song, text } from "./state.ts"
import { live } from "./accounts.ts"
import { match } from "./musicCatalog.ts"

const unavailable = "MusicBrainz is temporarily unavailable. Try again later."
const conflict = "Song details changed. Reopen the song and try again."
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
const eligible = (s: Doc) => s.status === "ready" && s.duration > 0 && s.title && s.artist &&
  s.title !== "Untitled" && s.artist !== "Unknown artist"
const signature = (s: Doc) => JSON.stringify([s.id, s.title, s.artist, s.album, s.externalId, s.duration])

function project(s: Doc, row: Doc, tracks?: Doc[]) {
  const m = row.data
  const result = { ...s, musicRevision: row.revision, musicStatus: row.status }
  if (!m) return result
  const artists = m.artists?.map((a: Doc) => a.name)
  return {
    ...result,
    title: m.manual ? m.title : s.title,
    artist: m.manual && m.artist ? m.artist : s.artist,
    artists: m.manual || artists?.length ? artists : s.artists,
    album: m.album ?? s.album,
    music: tracks ? { ...m, tracks } : m,
  }
}

export function withMusic(db: DB, s: Doc): Doc {
  const row = db.get("music", s.id)
  const release = row?.data?.releaseId
  return row ? project(s, row, release ? db.get("tracks", release)?.tracks : undefined) : s
}

// Project onto copies only. Never persist an override into a processing job.
export function musicList(db: DB, songs: Doc[]) {
  const rows = new Map(db.all("music").map(row => [row.id, row]))
  const tracks = new Map(db.all("tracks").map(row => [row.release, row.tracks]))
  return songs.map(s => {
    const row = rows.get(s.id)
    if (!row) return s
    const release = row.data?.releaseId
    const item = project(s, row, tracks.get(release))
    tracks.delete(release)
    return item
  })
}

export function clearMusic(db: DB, key: string) {
  const release = db.get("music", key)?.data?.releaseId
  db.del("music", key)
  db.sql.exec("DELETE FROM music_queue WHERE song=?", key)
  if (release && !db.sql.exec(
    "SELECT 1 FROM records WHERE scope='music' AND json_extract(value,'$.data.releaseId')=? LIMIT 1", release,
  ).toArray().length) db.del("tracks", release)
}

export function queueMusic(db: DB, s: Doc) {
  if (!eligible(s)) return
  db.sql.exec("INSERT OR IGNORE INTO music_queue VALUES(?,0)", s.id)
  if (db.env.PJEVO_MUSICBRAINZ === "1") db.wake()
}

function merge(s: Doc, m: Doc, manual = false) {
  const album = m.album || s.album || ""
  const tags = same(album, s.album || "") ? s.music : undefined
  const artists: Doc[] = [...m.artists ?? []]
  if (!manual || !artists.length) {
    for (const name of s.artists ?? []) {
      if (artists.length >= 16) break
      if (!artists.some(a => [a.name, ...a.aliases ?? []].some(n => same(n, name)))) artists.push({ name })
    }
  }
  return { ...tags, ...m, album, artists, manual }
}

function manual(s: Doc, p: Doc): Doc {
  const title = text(p.title, 250), album = text(p.album, 250)
  check(title, "Enter a song title.")
  check(!p.artists || (Array.isArray(p.artists) && p.artists.length <= 16), "Use up to 16 artists.")
  let names: string[] = (p.artists ?? []).map((n: unknown) => text(n, 250)).filter(Boolean)
  const artist = text(p.artist, 250) || names.join(", ") || "Unknown artist"
  if (!names.length && artist !== "Unknown artist") names = [artist]
  const before = JSON.stringify(s.artists?.length ? s.artists : [s.artist])
  if (artist !== s.artist && JSON.stringify(names) === before && artist !== "Unknown artist") names = [artist]
  const number = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v > 0 && v <= 9999 ? v : undefined
  const data = {
    manual: true, title, artist, album,
    artists: names.map(name => s.music?.artists?.find((a: Doc) => a.name === name) ?? { name }),
    albumArtist: (album && text(p.albumArtist, 250)) || undefined,
    year: number(p.year), disc: album ? number(p.disc) : undefined, track: album ? number(p.track) : undefined,
  }
  if (title !== s.title || artist !== s.artist || JSON.stringify(names) !== before) return data
  const m = s.music ?? {}
  if (album !== s.album || data.albumArtist !== m.albumArtist || data.year !== m.year ||
      data.disc !== m.disc || data.track !== m.track)
    return { ...data, recordingId: m.recordingId, duration: m.duration }
  return { ...m, ...data }
}

export class MusicBrainz {
  private cache = new Map<string, { bytes: Uint8Array; expires: number }>()
  private active?: Promise<unknown>
  private started = false
  constructor(private db: DB) {
    db.sql.exec("CREATE TABLE IF NOT EXISTS music_queue(song TEXT PRIMARY KEY,due INTEGER NOT NULL)")
    db.sql.exec("CREATE INDEX IF NOT EXISTS music_due ON music_queue(due)")
  }
  get enabled() {
    return this.db.env.PJEVO_MUSICBRAINZ === "1"
  }
  start() {
    if (!this.enabled || this.started) return
    const db = this.db
    if (!db.get("clock", "musicImported")) db.tx(() => {
      db.sql.exec(`INSERT OR IGNORE INTO music_queue
        SELECT key,0 FROM records s WHERE scope='song' AND json_extract(value,'$.status')='ready'
        AND NOT EXISTS(SELECT 1 FROM records m WHERE m.scope='music' AND m.key=s.key)`)
      db.put("clock", "musicImported", true)
    })
    this.plan()
    this.started = true
  }
  private next() {
    return this.db.sql.exec("SELECT song,due FROM music_queue ORDER BY due LIMIT 1").toArray()[0]
  }
  private resume() {
    return this.db.get<number>("clock", "musicRequest") ?? 0
  }
  private plan() {
    const row = this.next()
    if (row) this.db.wake(Math.max(Number(row.due), this.resume(), Date.now() + 500))
  }
  private async get(resource: string, params: Record<string, string>) {
    const url = "https://musicbrainz.org/ws/2/" + resource + "?" + new URLSearchParams({ fmt: "json", ...params })
    const cached = this.cache.get(url)
    if (cached && cached.expires > Date.now()) return JSON.parse(new TextDecoder().decode(cached.bytes))
    const delay = this.resume() - Date.now()
    check(delay <= 1100, unavailable, 503)
    if (delay > 0) await wait(delay)
    const db = this.db
    db.put("clock", "musicRequest", Date.now() + 1050)
    try {
      const response = await fetch(url, {
        headers: { Accept: "application/json", "User-Agent": "Pjevo/1.0 ( https://github.com/pjevo/pjevo )" },
        redirect: "manual", signal: AbortSignal.timeout(5000),
      })
      if (response.status === 404 && resource !== "recording") return {}
      if (response.status !== 200) {
        const retry = response.headers.get("Retry-After") || ""
        const ms = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now()
        db.put("clock", "musicRequest", Date.now() + Math.min(86400000, Math.max(1050, ms || 60000)))
        throw new Problem(503, unavailable)
      }
      const bytes = await bounded(response, 2_000_000)
      const row = JSON.parse(new TextDecoder().decode(bytes))
      if (!row || typeof row !== "object" || Array.isArray(row) || row.error ||
          (resource === "recording" && !Array.isArray(row.recordings))) throw new Error()
      if (this.cache.size >= 8) this.cache.delete(this.cache.keys().next().value!)
      this.cache.set(url, { bytes, expires: Date.now() + 86400000 })
      return row
    } catch (e) {
      if (!(e instanceof Problem && e.status === 503)) db.put("clock", "musicRequest", Date.now() + 30000)
      throw new Problem(503, unavailable)
    }
  }
  private async lookup(q: Doc) {
    check(this.enabled, "MusicBrainz lookup is disabled.", 503)
    while (this.active) await this.active.catch(() => {})
    const task = match(q, (resource, params) => this.get(resource, params))
    this.active = task
    try {
      return await task
    } finally {
      this.active = undefined
    }
  }
  private save(s: Doc, status: string, data?: Doc) {
    const db = this.db
    db.tx(() => {
      const source = song(db, s.id)
      check(source.status === "ready" && signature(source) === signature(s) &&
        db.get("music", s.id)?.revision === s.musicRevision, conflict, 409)
      clearMusic(db, s.id)
      if (status === "reset") return queueMusic(db, source)
      if (data?.tracks?.length && data.releaseId) {
        db.put("tracks", data.releaseId, { release: data.releaseId, tracks: data.tracks })
        delete data.tracks
      }
      db.put("music", s.id, { id: s.id, revision: id(), status, data })
      if (status === "retry") db.sql.exec("INSERT INTO music_queue VALUES(?,?)", s.id, Date.now() + 300000)
    })
  }
  async alarm() {
    if (!this.enabled) return
    const row = this.next()
    if (!row) return
    const db = this.db
    try {
      if (Number(row.due) > Date.now() || this.resume() > Date.now() || this.active) return
      const key = String(row.song)
      const s = db.get("song", key)
      if (!s || !eligible(s)) {
        db.sql.exec("DELETE FROM music_queue WHERE song=?", key)
        return
      }
      s.musicRevision = db.get("music", key)?.revision
      let result
      try {
        result = await this.lookup({ title: s.title, artist: s.artist, album: s.album, duration: s.duration })
      } catch {
        this.save(s, "retry")
        return
      }
      if (result.match) this.save(s, "matched", merge(s, result.match))
      else this.save(s, "unmatched")
    } catch (e) {
      // An administrator corrected or removed this song during the lookup.
      if (!(e instanceof Problem && [404, 409].includes(e.status))) throw e
    } finally {
      this.plan()
    }
  }
  async edit(a: Actor, key: string, p: Doc) {
    admin(a)
    const db = this.db, source = song(db, key), s = withMusic(db, source)
    check(source.status === "ready", "This song is not ready yet")
    const original = { ...source, musicRevision: s.musicRevision }
    if (p.action !== "search") check((p.revision ?? undefined) === s.musicRevision, conflict, 409)
    if (p.action === "search" || p.action === "match") {
      db.throttle("metadata:" + a.user.id, 30)
      if (p.action === "search") {
        const title = text(p.title, 250)
        check(title, "Enter a song title.")
        return ok(await this.lookup({ title, artist: text(p.artist), album: text(p.album), duration: s.duration, search: true }))
      }
      const valid = (v: unknown) => typeof v === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(v)
      check(valid(p.recordingId) && (p.releaseId == null || valid(p.releaseId)), "Choose a recording.")
      const { match: data } = await this.lookup({ recordingId: p.recordingId, releaseId: p.releaseId })
      live(db, a)
      admin(a)
      check(data?.recordingId === p.recordingId && data?.releaseId === (p.releaseId ?? undefined),
        "This match is no longer available.")
      this.save(original, "manual", merge(source, data!, true))
    } else if (p.action === "save") this.save(original, "manual", manual(s, p))
    else if (p.action === "detach") this.save(original, "manual")
    else if (p.action === "reset") this.save(original, "reset")
    else throw new Problem(400, "Unknown metadata action")
    return ok({ ok: true })
  }
}
