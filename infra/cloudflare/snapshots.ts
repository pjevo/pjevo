import { type Actor, type DB, id } from "./state.ts"
import { listing } from "./jobs.ts"
import { requests } from "./library.ts"

type Snapshot = {
  revision: string
  reviewer: boolean
  owner: string
  rows: Map<string, string>
  overview: string
  chars: number
  until: number
  queued: boolean
  songsDirty: boolean
  historyDirty: boolean
  // Keep the previous transition as IDs only. A second tab polling the same
  // revision can receive the same patch without another full response.
  patch?: { base: string; changed: string[]; reorder: boolean; history: boolean }
}

const maxChars = 4 * 1024 * 1024

// One cache per Library object. Authentication and account lookup happen
// before every call. A revision is a hint, never a capability or a cache key.
export class Snapshots {
  private sessions = new Map<string, Snapshot>()
  constructor(private db: DB) {
    db.onLibraryChange = (scope) => {
      if (scope === "reset") return this.sessions.clear()
      for (const entry of this.sessions.values()) {
        const personal = scope === "personal:" + entry.owner || (entry.reviewer && scope.startsWith("personal:"))
        if (personal || scope === "reports" || scope === "repair" || (entry.reviewer && scope === "users"))
          entry.historyDirty = true
        if (personal || scope === "song" || scope === "music" || scope === "tracks" || scope === "jobs" ||
          (entry.queued && (scope === "worker" || scope === "speed" || scope === "queue")))
          entry.songsDirty = true
      }
    }
  }

  private project(actor: Actor, old?: Snapshot): Snapshot {
    if (old && !old.songsDirty && !old.historyDirty && Date.now() < old.until) return old
    const validity = { until: old?.until ?? Infinity, queued: old?.queued ?? false }
    let rows = old?.rows
    let chars = old ? old.chars - old.overview.length : 0
    const changed: string[] = []
    let reorder = false
    if (!rows || old?.songsDirty || Date.now() >= validity.until) {
      validity.until = Infinity
      // Queue rankings and the number of online processors can change even
      // when no record has been written since the last poll.
      const songs = listing(this.db, actor.user.id, actor.reviewer, validity)
      const before = rows && [...rows.keys()]
      rows = new Map()
      chars = 0
      for (const s of songs) {
        const row = JSON.stringify(s)
        if (before?.[rows.size] !== s.id) reorder = true
        if (row !== old?.rows.get(s.id)) changed.push(s.id)
        rows.set(s.id, row)
        chars += row.length + s.id.length
      }
      if (rows.size !== before?.length) reorder = true
    }
    const overview = !old || old.historyDirty || (actor.reviewer && reorder)
      ? JSON.stringify(requests(this.db, actor)) : old.overview
    const history = overview !== old?.overview
    const update = !old || changed.length || reorder || history
    return {
      owner: actor.user.id, reviewer: actor.reviewer, rows, overview, ...validity,
      chars: chars + overview.length, songsDirty: false, historyDirty: false,
      revision: update ? id() : old.revision,
      patch: update && old ? { base: old.revision, changed, reorder, history } : old?.patch,
    }
  }

  read(actor: Actor, since: string | null) {
    const key = actor.user.id + ":" + actor.session.id + ":" + actor.reviewer
    const entry = this.project(actor, this.sessions.get(key))
    this.sessions.delete(key)
    if (entry.chars <= maxChars) {
      this.sessions.set(key, entry)
      let total = 0
      for (const snapshot of this.sessions.values()) total += snapshot.chars
      for (const [first, snapshot] of this.sessions) {
        if (this.sessions.size <= 8 && total <= maxChars) break
        total -= snapshot.chars
        this.sessions.delete(first)
      }
    }
    const { revision, rows, overview, patch } = entry
    if (since === revision) return { revision }
    if (patch && since === patch.base) return {
      revision,
      changes: patch.changed.length ? patch.changed.map(key => JSON.parse(rows.get(key)!)) : undefined,
      order: patch.reorder ? [...rows.keys()] : undefined,
      overview: patch.history ? JSON.parse(overview) : undefined,
    }
    return { revision, items: Array.from(rows.values(), row => JSON.parse(row)), overview: JSON.parse(overview) }
  }
}
