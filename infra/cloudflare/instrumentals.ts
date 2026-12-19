import { type DB, type Doc, id } from "./state.ts"
import { version } from "./library.ts"

export const scanInputs = ["original", "lead", "backing"]

export function eligibleForDetection(sheet?: Doc) {
  return !sheet?.lyricsEdited && !sheet?.lyrics?.length && !sheet?.context
}

// Older versions have stems but no detection result. An idle, capable
// processor can inspect them once without reserving credits or replacing audio.
export function claimScan(db: DB, worker: string, now: number, leaseTime: number) {
  if (!db.get("migrations", "instrumentals")) {
    for (const s of db.all("song")) {
      if (s.status === "ready" && s.hasStems && !s.hasLyrics && s.instrumental === undefined)
        db.put("instrumentalScan", s.id, { songId: s.id, version: s.version })
    }
    db.put("migrations", "instrumentals", true)
  }
  const scans = db.all("instrumentalScan")
  if (scans.some((j) => j.worker === worker && j.expires > now)) return
  for (const j of scans) {
    if (j.expires > now) continue
    const s = db.get("song", j.songId)
    if (!s || s.version !== j.version || s.status !== "ready" || j.attempts >= 3) {
      db.del("instrumentalScan", j.songId)
      continue
    }
    const v = version(db, s)
    if (
      !eligibleForDetection(v) || !eligibleForDetection(db.get("sheet", s.id)) ||
      v.catalogLyrics?.length || v.singers?.segments?.length ||
      !scanInputs.every((k) => v.files[k])
    ) {
      db.del("instrumentalScan", s.id)
      continue
    }
    const attempt = id()
    db.put("instrumentalScan", s.id, {
      ...j, attempt, worker, checkInstrumental: true, phase: "leased",
      expires: now + leaseTime, attempts: (j.attempts ?? 0) + 1,
    })
    return {
      id: s.id, attempt, checkInstrumental: true,
      inputs: Object.fromEntries(scanInputs.map((k) => [k, v.files[k].size])),
    }
  }
}
