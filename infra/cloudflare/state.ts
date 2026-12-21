// The single named library owns all mutations. Keep audio out of SQLite.
export type Doc = Record<string, any>
export const id = () => crypto.randomUUID().replaceAll("-", "")
export const valid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{32}$/.test(s)
export const text = (s: unknown, n = 240) => (typeof s === "string" ? s.trim().slice(0, n) : "")
export const enc = new TextEncoder()
export const hex = (b: ArrayBuffer) =>
  Array.from(new Uint8Array(b), (v) => v.toString(16).padStart(2, "0")).join("")
export const hash = async (s: string) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)))
export class Problem extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}
export function check(value: unknown, message = "Invalid request", status = 400): asserts value {
  if (!value) throw new Problem(status, message)
}
export async function bounded(r: Request | Response, max = 768 * 1024) {
  check(Number(r.headers.get("content-length") || 0) <= max, "Too large", 413)
  const reader = r.body?.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (reader) {
    const { value, done } = await reader.read()
    if (done) break
    size += value.length
    if (size > max) {
      await reader.cancel()
      throw new Problem(413, "Too large")
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let pos = 0
  for (const chunk of chunks) {
    bytes.set(chunk, pos)
    pos += chunk.length
  }
  return bytes
}
export async function body(req: Request, max?: number): Promise<Doc> {
  if (!req.body) return {}
  const bytes = await bounded(req, max)
  if (!bytes.length) return {}
  let obj
  try {
    obj = JSON.parse(new TextDecoder().decode(bytes))
  } catch {}
  check(obj && typeof obj === "object" && !Array.isArray(obj))
  return obj
}
// Only cache scopes written through put/del. The two bulk cleanup paths
// explicitly drop affected lists. Never cache sessions or playback grants.
const cachedLists = new Set([
  "jobs", "music", "tracks", "queue", "worker", "speed", "repair", "holds", "opusJob", "instrumentalScan", "recordingJob",
])
// Only descriptors for authorized reads. Leave lyrics and singer timelines
// out of range requests, even on the first read of a lossless version.
const mediaColumns = {
  version: "json_patch(json_object('songId',json_extract(value,'$.songId'),'files',json_extract(value,'$.files')),json_object('compact',json_extract(value,'$.compact'),'opusOnly',json_extract(value,'$.opusOnly')))",
  recording: "value",
  cover: "value",
  opusIndex: "value",
  opusFiles: "value",
}
const maxMediaBytes = 1024 * 1024
const audioOwners = [
  "source", "cover", "version", "opusFiles", "retiringAudio", "retiringMp3", "retiringOpus", "retiringRecording",
]
export class DB {
  onLibraryChange?: (scope: string, key?: string) => void
  // Most UI polls read the same library. Keep an in-memory copy while the
  // object is active. SQLite remains authoritative across hibernation.
  private songs?: Map<string, Doc>
  // During an import the UI refreshes the queue and library up to twice a
  // second. Reuse these lists within the single writer, with separate keys
  // per account. Keep serialized values so callers never share mutable rows.
  private lists = new Map<string, Map<string, string>>()
  private listChars = 0
  private readonly maxListChars = 6_000_000
  private mediaCache = new Map<string, { value: string; bytes: number }>()
  private mediaBytes = 0
  // Built only for a review recording sweep. Keep just the recording chunk
  // keys. A reference anywhere else vetoes deletion, even across songs.
  private reviewOwners?: Map<string, string>
  // Only built for explicit repacking. A change can veto a candidate until
  // the next cold start, never grant ownership to a different version.
  private packOwners?: Map<string, string>
  ownsPacks(version: string, chunks: string[]) {
    if (!this.packOwners) {
      const owners = new Map<string, string>()
      for (const row of this.sql.exec("SELECT key,value FROM records WHERE scope='opusFiles'")) {
        for (const file of Object.values(JSON.parse(String(row.value)).files ?? {}) as Doc[])
          for (const part of file?.parts ?? []) owners.set(part.key, owners.has(part.key) ? "" : String(row.key))
      }
      const scopes = [...audioOwners.filter(s => s !== "opusFiles"), "recording"]
      for (const row of this.sql.exec(
        "SELECT CASE WHEN scope='version' THEN json_extract(value,'$.files','$.compact') ELSE value END AS files " +
        "FROM records WHERE scope IN (" + scopes.map(() => "?").join(",") +
        ") OR scope GLOB 'parts:*' OR scope GLOB 'import:*'", ...scopes,
      )) this.excludeShared(String(row.files), owners)
      this.packOwners = owners
    }
    return !!chunks.length && chunks.every(k => this.packOwners!.get(k) === version)
  }
  private excludeShared(data: string, owners = this.reviewOwners!) {
    // Chunks are canonical JSON produced by put(), including during imports.
    for (const match of data.matchAll(/"key":("(?:[^"\\]|\\.)*")/g))
      owners.delete(JSON.parse(match[1]))
  }
  ownsRecording(songId: string, chunks: string[]) {
    if (!this.reviewOwners) {
      const owners = new Map<string, string>()
      for (const row of this.sql.exec(
        "SELECT key,json_extract(value,'$.file.parts') AS parts FROM records WHERE scope='recording'",
      )) {
        for (const part of JSON.parse(String(row.parts ?? "[]")))
          owners.set(part.key, owners.has(part.key) ? "" : String(row.key))
      }
      this.reviewOwners = owners
      try {
        const scopes = audioOwners.map(() => "?").join(",")
        for (const row of this.sql.exec(
          "SELECT CASE WHEN scope='version' THEN json_extract(value,'$.files','$.compact') ELSE value END AS files " +
          "FROM records WHERE scope IN (" + scopes + ") OR scope GLOB 'parts:*' OR scope GLOB 'import:*'", ...audioOwners,
        )) this.excludeShared(String(row.files))
      } catch (e) {
        this.reviewOwners = undefined
        throw e
      }
    }
    return chunks.length > 0 && chunks.every(k => this.reviewOwners!.get(k) === songId)
  }
  private dropMedia(id: string) {
    this.mediaBytes -= this.mediaCache.get(id)?.bytes ?? 0
    this.mediaCache.delete(id)
  }
  private invalidateMedia(scope: string, key?: string) {
    if (!Object.hasOwn(mediaColumns, scope)) return
    if (key !== undefined) return this.dropMedia(scope + ":" + key)
    for (const id of this.mediaCache.keys()) if (id.startsWith(scope + ":")) this.dropMedia(id)
  }
  media<T>(scope: keyof typeof mediaColumns, key: string): T | undefined {
    const id = scope + ":" + key
    let entry = this.mediaCache.get(id)
    if (entry) this.mediaCache.delete(id)
    else {
      const row = this.sql.exec(
        `SELECT ${mediaColumns[scope]} AS value FROM records WHERE scope=? AND key=?`, scope, key,
      ).toArray()[0]
      if (!row) return
      const value = String(row.value)
      const bytes = enc.encode(value).length + enc.encode(id).length
      if (bytes > maxMediaBytes) return JSON.parse(value)
      entry = { value, bytes }
      this.mediaBytes += bytes
    }
    this.mediaCache.set(id, entry)
    while (this.mediaCache.size > 256 || this.mediaBytes > maxMediaBytes)
      this.dropMedia(this.mediaCache.keys().next().value!)
    return JSON.parse(entry.value)
  }
  // The reviewer view joins requesters with display names on each poll.
  // Only its input tables can change the projection, including deletions.
  readonly requesterLists = new Map<"song" | "repair", Map<string, Doc[]>>()
  private changed(scope: string) {
    if (scope === "users") this.requesterLists.clear()
    if (scope === "reports") this.requesterLists.delete("repair")
    if (scope.startsWith("personal:")) this.requesterLists.delete("song")
  }
  private dropList(scope: string) {
    const list = this.lists.get(scope)
    if (!list) return
    for (const value of list.values()) this.listChars -= value.length
    this.lists.delete(scope)
  }
  private trimLists() {
    while (this.lists.size > 20 || this.listChars > this.maxListChars)
      this.dropList(this.lists.keys().next().value!)
  }
  clearSongDependents() {
    for (const scope of this.lists.keys()) if (scope.startsWith("personal:")) this.dropList(scope)
    this.dropList("repair")
    this.requesterLists.clear()
    this.onLibraryChange?.("reset")
  }
  constructor(
    public storage: DurableObjectStorage,
    public env: Env,
  ) {
    storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS records(scope TEXT,key TEXT,value TEXT NOT NULL,PRIMARY KEY(scope,key)) WITHOUT ROWID",
    )
    storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS reports_by_user ON records(json_extract(value,'$.user'),json_extract(value,'$.songId')) WHERE scope='reports'",
    )
    storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS pending_by_song ON records(json_extract(value,'$.songId')) " +
      "WHERE scope='reports' AND json_extract(value,'$.status')='pending'",
    )
    storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS recording_expiry ON records(json_extract(value,'$.expires')) WHERE scope='recordingDue'",
    )
    storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS votes_by_song ON records(json_extract(value,'$.songId'),json_extract(value,'$.rating')) WHERE scope='votes'",
    )
    storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS requesters_by_song ON records(key) WHERE scope GLOB 'personal:*' AND json_extract(value,'$.requestedByMe')=1",
    )
    storage.sql.exec("CREATE TABLE IF NOT EXISTS limits(bucket TEXT PRIMARY KEY, until INTEGER,n INTEGER)")
    storage.sql.exec("CREATE INDEX IF NOT EXISTS expiry ON limits(until)")
    storage.sql.exec("CREATE TABLE IF NOT EXISTS garbage(key TEXT PRIMARY KEY, expires INTEGER)")
    storage.sql.exec("CREATE INDEX IF NOT EXISTS clean ON garbage(expires)")
    storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS versions_by_song ON records(json_extract(value,'$.songId')) WHERE scope='version'",
    )
    storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS compact_waiting ON records(json_extract(value,'$.expires')) WHERE scope='compactQueue'",
    )
  }
  get sql() {
    return this.storage.sql
  }
  hasPendingReport(songId: string) {
    return !!this.sql.exec(
      "SELECT 1 FROM records INDEXED BY pending_by_song WHERE scope='reports' " +
      "AND json_extract(value,'$.status')='pending' AND json_extract(value,'$.songId')=? LIMIT 1", songId,
    ).toArray().length
  }
  tx<T>(fn: () => T): T {
    try {
      return this.storage.transactionSync(fn)
    } catch (e) {
      this.songs = undefined
      this.requesterLists.clear()
      this.lists.clear()
      this.listChars = 0
      this.mediaCache.clear()
      this.mediaBytes = 0
      this.reviewOwners = undefined
      this.packOwners = undefined
      this.onLibraryChange?.("reset")
      throw e
    }
  }
  get<T = Doc>(scope: string, key: string): T | undefined {
    // A warm list is complete, including misses. A lease check or a credit
    // update may mutate its result before put, so always return a fresh copy.
    if (scope === "song" && this.songs) return structuredClone(this.songs.get(key)) as T | undefined
    const list = this.lists.get(scope)
    if (list) {
      const value = list.get(key)
      return value === undefined ? undefined : JSON.parse(value)
    }
    const row = this.sql.exec("SELECT value FROM records WHERE scope=? AND key=?", scope, key).toArray()[0]
    return row ? JSON.parse(String(row.value)) : undefined
  }
  all<T = Doc>(scope: string): T[] {
    if (scope === "song" && this.songs) return [...this.songs.values()] as T[]
    if (cachedLists.has(scope) || scope.startsWith("personal:") || scope.startsWith("lists:")) {
      let list = this.lists.get(scope)
      if (!list) {
        list = new Map()
        let chars = 0
        for (const row of this.sql.exec("SELECT key,value FROM records WHERE scope=?", scope).toArray()) {
          const value = String(row.value)
          list.set(String(row.key), value)
          chars += value.length
        }
        if (chars > this.maxListChars) return Array.from(list.values(), (value) => JSON.parse(value))
        this.listChars += chars
      } else this.lists.delete(scope)
      this.lists.set(scope, list)
      this.trimLists()
      return Array.from(list.values(), (value) => JSON.parse(value))
    }
    const rows = this.sql
      .exec("SELECT value FROM records WHERE scope=?", scope)
      .toArray()
      .map((r) => JSON.parse(String(r.value)))
    if (scope === "song") this.songs = new Map(rows.map((r) => [r.id, r]))
    return rows
  }
  put<T>(scope: string, key: string, v: T) {
    const data = JSON.stringify(v)
    check(enc.encode(data).length < 1800000, "Record too large", 413)
    // A preference save or credit change must not force another reviewer
    // join across all requests. Only compare when a projection is warm.
    const keepRequesters =
      (scope === "users" && this.requesterLists.size > 0 &&
        this.get(scope, key)?.name === (v as User).name) ||
      (scope.startsWith("personal:") && this.requesterLists.has("song") &&
        this.get(scope, key)?.requestedByMe === (v as Doc).requestedByMe)
    this.sql.exec("INSERT OR REPLACE INTO records VALUES (?,?,?)", scope, key, data)
    if (scope === "recording") this.reviewOwners = undefined
    if (this.packOwners && (scope === "recording" || audioOwners.includes(scope) ||
      scope.startsWith("parts:") || scope.startsWith("import:"))) this.excludeShared(data, this.packOwners)
    if (this.reviewOwners && (audioOwners.includes(scope) || scope.startsWith("parts:") || scope.startsWith("import:")))
      this.excludeShared(data)
    this.invalidateMedia(scope, key)
    if (!keepRequesters) this.changed(scope)
    if (scope === "song") this.songs?.set(key, JSON.parse(data))
    const list = this.lists.get(scope)
    if (list) {
      this.listChars += data.length - (list.get(key)?.length ?? 0)
      list.set(key, data)
      this.trimLists()
    }
    this.onLibraryChange?.(scope, key)
    return v
  }
  del(scope: string, key?: string) {
    this.invalidateMedia(scope, key)
    this.changed(scope)
    if (scope === "song" && this.songs) key === undefined ? this.songs.clear() : this.songs.delete(key)
    if (key === undefined) this.sql.exec("DELETE FROM records WHERE scope=?", scope)
    else this.sql.exec("DELETE FROM records WHERE scope=? AND key=?", scope, key)
    if (key === undefined) this.dropList(scope)
    else {
      const list = this.lists.get(scope)
      this.listChars -= list?.get(key)?.length ?? 0
      list?.delete(key)
    }
    this.onLibraryChange?.(scope, key)
  }
  throttle(key: string, n: number, ms = 60000) {
    const now = Date.now()
    this.sql.exec("DELETE FROM limits WHERE until<=?", now)
    const row = this.sql
      .exec(
        "INSERT INTO limits VALUES(?,?,1) ON CONFLICT(bucket) DO UPDATE SET n=n+1 RETURNING n",
        key,
        now + ms,
      )
      .one()
    check(Number(row.n) <= n, "Please try again later", 429)
  }
  wake(when = Date.now() + 1) {
    const old = this.get<number>("clock", "alarm")
    // A prolonged outage can exhaust platform alarm retries while leaving
    // the SQLite marker behind. Rearm overdue work on the next processor
    // poll, even if it reports the very same expired lease.
    const now = Date.now()
    // Let an alarm that has just fallen due run without rescheduling it.
    if (old && old <= now && now - old < 1000) return
    const next = Math.max(now + 1, Math.min(when, old ?? Infinity))
    if (old === next) return
    this.put("clock", "alarm", next)
    void this.storage.setAlarm(next)
  }
  retire(keys: string[], expires = Date.now() + 3600000) {
    for (const key of keys) this.sql.exec("INSERT OR REPLACE INTO garbage VALUES(?,?)", key, expires)
    if (keys.length) this.wake(expires)
  }
  async clean() {
    const now = Date.now()
    const housekeeping = this.get<number>("clock", "cleanup") || 0
    if (housekeeping <= now) {
      this.put("clock", "cleanup", now + 3600000)
      for (const row of this.sql
        .exec("SELECT key FROM records WHERE scope='imports' AND json_extract(value,'$.expires')<=?", now)
        .toArray()) {
        this.del("import:" + row.key)
        this.del("imports", String(row.key))
      }
      this.sql.exec(
        "DELETE FROM records WHERE scope IN ('prompts','sessions') AND json_extract(value,'$.expires')<=?",
        now,
      )
      this.sql.exec("DELETE FROM records WHERE scope='events' AND CAST(value AS INTEGER)<?", now - 86400000)
      this.sql.exec("DELETE FROM records WHERE scope='queue' AND json_extract(value,'$.at')<?", now - 86400000)
      this.dropList("queue")
      this.sql.exec("DELETE FROM records WHERE scope IN ('retiringAudio','retiringOpus','retiringMp3','retiringRecording') AND json_extract(value,'$.expires')<=?", now)
      this.onLibraryChange?.("queue")
    }
    const keys = this.sql
      .exec("SELECT key FROM garbage WHERE expires<=? LIMIT 128", Date.now())
      .toArray()
      .map((r) => String(r.key))
    if (keys.length) {
      await this.env.LIBRARY.delete(keys)
      for (const key of keys) this.sql.exec("DELETE FROM garbage WHERE key=?", key)
    }
    const next = this.sql.exec("SELECT min(expires) AS t FROM garbage").one().t
    if (next) this.wake(Number(next))
  }
}
export type User = {
  id: string
  registered: boolean
  name: string
  avatar: string
  month: string
  monthly: number
  earned: number
  rewards: number
  preferences: Record<string, string>
}
export type Session = { id: string; user: string; verified: number; expires: number; device: string }
export type Actor = { session: Session; key: string; user: User; reviewer: boolean }
export function isReviewer(db: DB, user: User) {
  return user.registered && db.env.PJEVO_REVIEWER_ID === user.id
}
export function admin(a: Actor) {
  check(a.reviewer, "Reviewer access required", 403)
}
export const ok = (v: unknown = {}) => Response.json(v)
export const song = (db: DB, key: string) => {
  const s = db.get("song", key)
  check(s, "Song not found", 404)
  return s
}
export function lines(input: unknown, duration = 1200) {
  check(Array.isArray(input) && input.length <= 2500)
  let start = -1
  for (const line of input) {
    check(
      typeof line?.text === "string" &&
        line.text.length <= 2000 &&
        Number.isFinite(line.start) &&
        line.start >= 0 &&
        line.start >= start &&
        Number.isFinite(line.end) &&
        line.end >= line.start &&
        line.end <= duration + 0.5,
      "Invalid lyric timing",
    )
    start = line.start
    if (line.words !== undefined) {
      check(Array.isArray(line.words) && line.words.length <= 512)
      for (const word of line.words)
        check(
          typeof word?.text === "string" &&
            Number.isFinite(word.start) &&
            Number.isFinite(word.end) &&
            word.start >= 0 &&
            word.end >= word.start &&
            word.end <= duration + 0.5,
        )
    }
  }
  return input
}
