// Keep the Worker and tools/musicbrainz/catalog.py in sync. The caller owns
// transport, caching and throttling. Only project recognized MusicBrainz fields.
import type { Doc } from "./state.ts"

type Fetcher = (resource: string, params: Record<string, string>) => Promise<Doc>
type Credit = { id: string; name: string; type?: string; aliases?: string[] }
type Recording = { recordingId: string; title: string; artist: string; artists: Credit[]; duration?: number }
type Album = { album: string; releaseId: string; releaseGroupId?: string; albumArtist?: string; year?: number }
type Choice = { recording: Recording; album?: Album }
type Query = { title: string; artist: string; album: string; duration: number }

const variant = /\b(live|koncert|uzivo|remix|mix|demo|edit|instrumental|karaoke|acoustic|unplugged|cover)\b/
const privateLabel = /@|:\/\/|www\.|^[/~]|\\|\.(?:wav|flac|mp3|m4a|ogg|mp4|aac|webm)\b|\b[0-9a-f]{20,}\b|^(?:track|voice memo|recording|audio) ?\d+$/i
const printable = (s: unknown): s is string => typeof s === "string" && !/[\p{C}\p{Z}]/u.test(s.replaceAll(" ", ""))
const text = (s: unknown) => printable(s) && [...s].length <= 200 ? s.trim() : ""
const mbid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(s)
const position = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 9999
const rows = (items: unknown): Doc[] => Array.isArray(items) ? items : []
const quote = (s: string) => '"' + s.replace(/["\\]/g, "\\$&") + '"'
const key = (s: string) => s.toLowerCase().replaceAll("đ", "d").replaceAll("ß", "ss").replaceAll("ς", "σ")
  .normalize("NFKD").replace(/\p{M}/gu, "").match(/[\p{L}\p{N}]+/gu)?.join(" ") ?? ""

function aliases(credit: Credit, values: string[]) {
  const names = [...new Set(values.filter(s => s && s !== credit.name))].slice(0, 8)
  if (names.length) credit.aliases = names
}

function credits(entity: Doc) {
  const parts: string[] = []
  const artists: Credit[] = []
  const raw = rows(entity["artist-credit"])
  if (!raw.length || raw.length > 16) return
  for (const item of raw) {
    const person = item?.artist
    const canonical = text(person?.name)
    const name = text(item?.name) || canonical
    // A partial credit could be mistaken for a solo recording. Never split
    // names on commas or infer band membership from an uploader.
    if (!name || !mbid(person?.id)) return
    const credit: Credit = { name, id: person.id }
    if (text(person.type)) credit.type = text(person.type)
    aliases(credit, [canonical, ...rows(person.aliases).map(a => text(a?.name))])
    artists.push(credit)
    parts.push(name)
    if (artists.length < raw.length) parts.push(printable(item.joinphrase) ? item.joinphrase : ", ")
  }
  const artist = text(parts.join(""))
  if (artist) return { artist, artists }
}

function recording(row: Doc): Recording | undefined {
  const title = text(row?.title)
  if (!title || !mbid(row.id)) return
  const billed = credits(row)
  if (!billed) return
  const data: Recording = { recordingId: row.id, title, ...billed }
  if (Number.isInteger(row.length) && row.length > 0 && row.length < 86400000) data.duration = row.length / 1000
  return data
}

function album(row: Doc): Album | undefined {
  const title = text(row?.title)
  if (!title || !mbid(row.id)) return
  const data: Album = { album: title, releaseId: row.id }
  const group = row["release-group"]
  if (mbid(group?.id)) data.releaseGroupId = group.id
  const performer = credits(row)?.artist
  if (performer) data.albumArtist = performer
  const date = text(row.date) || text(group?.["first-release-date"])
  if (/^[1-9]\d{3}(?:-|$)/.test(date)) data.year = Number(date.slice(0, 4))
  return data
}

function sameIds(a: Credit[], b: Credit[]) {
  return a.length === b.length && a.every((credit, i) => credit.id === b[i].id)
}

function sameCredit(data: Recording, artist: string) {
  return artist === key(data.artist) || artist === key(data.artists.map(a => a.name).join(" "))
}

function enrich(target: Credit[], source: Credit[]) {
  for (const credit of target) {
    const other = source.find(a => a.id === credit.id)
    if (!other) continue
    if (other.type) credit.type ??= other.type
    aliases(credit, [...credit.aliases ?? [], ...other.aliases ?? []])
  }
}

function secondary(row: Doc): unknown[] {
  return rows(row["release-group"]?.["secondary-types"])
}

function edition(row: Doc, recordingId: string, fallback: Recording | null): Doc | null {
  const info = album(row)
  if (fallback && ((row.status !== undefined && row.status !== "Official") ||
      secondary(row).some(t => ["Live", "Remix", "Demo", "Compilation"].includes(String(t))))) return null
  const tracks = new Map<string, Doc>()
  const selected: { rec: Doc; disc: number; track: number }[] = []
  const media = rows(row.media)
  let complete = media.length > 0
  for (const medium of media) {
    const disc = medium?.position
    const items = rows(medium?.tracks)
    if (!position(disc) || !items.length || items.length !== (medium["track-count"] ?? items.length)) complete = false
    for (const item of items) {
      const track = item?.position
      const rec = item?.recording ?? {}
      if (!mbid(rec.id)) complete = false
      if (fallback && rec.id === recordingId) {
        if (rec.video || variant.test(key(text(rec.disambiguation)))) return null
        if (rec.title && key(text(rec.title)) !== key(fallback.title)) return null
        if (Number.isInteger(rec.length) && Math.abs(rec.length / 1000 - fallback.duration!) > 2) return null
        if (rec["artist-credit"]?.length && !sameIds(credits(rec)?.artists ?? [], fallback.artists)) return null
      }
      const title = text(item?.title) || text(rec.title)
      if (!position(disc) || !position(track) || !title || tracks.has(disc + "/" + track)) {
        complete = false
        continue
      }
      const entry: Doc = { disc, track, title }
      const artist = credits(item)?.artist || credits(rec)?.artist
      if (artist) entry.artist = artist
      if (mbid(rec.id)) entry.recordingId = rec.id
      tracks.set(disc + "/" + track, entry)
      if (rec.id === recordingId) selected.push({ rec, disc, track })
    }
  }
  // An incomplete release can leave a confident recording intact. A complete
  // tracklist contradicting the match invalidates it, as does a mismatched ID.
  if (!selected.length) return complete ? null : fallback
  const { rec, disc, track } = selected[0]
  const data = recording(rec)
  if (!info || !data || (fallback && !data.duration)) return fallback
  const result: Doc = { ...data, ...info }
  if (selected.length === 1) Object.assign(result, { disc, track })
  if (complete && tracks.size <= 200) {
    result.tracks = [...tracks.values()].sort((a, b) => a.disc - b.disc || a.track - b.track)
  }
  return result
}

function releases(raw: Doc, wanted: string) {
  return rows(raw.releases).flatMap(row => {
    const info = album(row)
    if (!info) return []
    const kind = ["Album", "EP", "Single"].indexOf(text(row["release-group"]?.["primary-type"]))
    const types = secondary(row)
    const wrongAlbum = !!wanted && key(info.album) !== wanted
    const unofficial = row.status !== "Official"
    const live = types.some(t => t === "Live" || t === "Remix" || t === "Demo")
    const compilation = types.includes("Compilation")
    const safe = !(wrongAlbum || unofficial || live || compilation || kind < 0)
    return [{
      info, wrongAlbum, unofficial, live, compilation, safe,
      group: info.releaseGroupId || info.releaseId, kind: kind < 0 ? 3 : kind, date: text(row.date) || "9999",
    }]
  }).sort((a, b) => Number(a.wrongAlbum) - Number(b.wrongAlbum) || Number(a.unofficial) - Number(b.unofficial)
    || Number(a.live) - Number(b.live) || Number(a.compilation) - Number(b.compilation)
    || a.kind - b.kind || a.date.localeCompare(b.date))
}

function searchRows(recordings: Doc[], q: Query) {
  const choices: { option: Doc; same: boolean; wrongAlbum: boolean; order: number; exact: boolean; delta: number }[] = []
  const matches = new Map<string, Choice>()
  for (const raw of recordings) {
    const rec = recording(raw)
    if (!rec) continue
    const same = q.title === key(rec.title) && (!q.artist || sameCredit(rec, q.artist))
    const note = printable(raw.disambiguation) ? raw.disambiguation.trim() : ""
    const option = note ? { ...rec, disambiguation: [...note].slice(0, 160).join("") } : rec
    const delta = q.duration && rec.duration ? Math.abs(q.duration - rec.duration) : Infinity
    const exact = same && delta <= 2 && !raw.video && !variant.test(key(note))
    const albums = releases(raw, q.album)
    const seen = new Set<string>()
    for (const { group, wrongAlbum, info } of albums) {
      if (seen.has(group)) continue
      choices.push({ option: { ...option, ...info }, same, wrongAlbum, order: seen.size, exact, delta })
      seen.add(group)
    }
    if (!seen.size) choices.push({ option, same, wrongAlbum: !!q.album, order: 0, exact, delta })
    if (!exact || (albums.length && albums.every(a => a.live))) continue

    // Prefer original albums to singles, but never guess between distinct
    // equally ranked groups. Reissues of the same album share a group ID.
    const safe = albums.filter(a => a.safe)
    const best = safe[0]
    const unique = best && !safe.some(a => a.kind === best.kind && a.group !== best.group)
    matches.set(rec.recordingId, { recording: rec, album: unique ? best.info : undefined })
  }
  choices.sort((a, b) => Number(b.same) - Number(a.same) || Number(a.wrongAlbum) - Number(b.wrongAlbum)
    || a.order - b.order || Number(b.exact) - Number(a.exact) || a.delta - b.delta)
  const distinct = new Map<string, Doc>()
  for (const { option } of choices) {
    const id = option.recordingId + "/" + (option.releaseId || "")
    if (!distinct.has(id)) distinct.set(id, option)
    if (distinct.size === 12) break
  }
  return { candidates: [...distinct.values()], selected: matches.size === 1 ? matches.values().next().value : undefined }
}

function sharedArtists(recordings: Doc[], q: Query): Doc | null {
  const versions = new Set<string>()
  let artists: Credit[] = []
  for (const row of recordings) {
    if (key(text(row?.title)) !== q.title) continue
    const rec = recording(row)
    if (!rec) return null
    if (!sameCredit(rec, q.artist)) continue
    if (rows(row["artist-credit"]).some(part => !text(part?.artist?.name))) return null
    if (!artists.length) artists = rec.artists
    else if (!sameIds(artists, rec.artists)) return null
    else enrich(artists, rec.artists)
    versions.add(rec.recordingId)
  }
  if (versions.size < 2) return null
  return { artists: [...new Map(artists.map(a => [a.id, a])).values()] }
}

export async function match(request: Doc, fetcher: Fetcher): Promise<{ match?: Doc | null; candidates?: Doc[] }> {
  const { recordingId, releaseId, search = false, duration } = request
  if (typeof search !== "boolean" || (recordingId != null && !mbid(recordingId)) ||
      (releaseId != null && (!recordingId || !mbid(releaseId)))) throw new TypeError("Invalid metadata request")

  async function loadRelease(id: string, rid: string, fallback: Recording | null = null) {
    const row = await fetcher("release/" + id, { inc: "recordings artist-credits release-groups" })
    if (!Object.keys(row).length) return fallback
    return row.id === id ? edition(row, rid, fallback) : null
  }
  if (recordingId && releaseId) return { match: await loadRelease(releaseId, recordingId) }
  if (recordingId) {
    const row = await fetcher("recording/" + recordingId, { inc: "artist-credits" })
    return { match: row.id === recordingId ? recording(row) ?? null : null }
  }
  if (duration != null && !(Number.isFinite(duration) && duration >= 0 && duration < 86400)) {
    throw new TypeError("Invalid metadata duration")
  }
  const title = text(request.title)
  let artist = text(request.artist)
  if (["unknown", "unknown artist", "various artists", "local artist"].includes(key(artist))) artist = ""
  const q = { title: key(title), artist: key(artist), album: key(text(request.album)), duration: duration ?? 0 }
  if (!q.title || ["unknown title", "untitled"].includes(q.title)) return search ? { candidates: [] } : { match: null }
  if (!search && (!q.artist || !duration || (request.album && !q.album) ||
      privateLabel.test(title) || privateLabel.test(artist))) return { match: null }

  const query = "recording:" + quote(title) + (artist ? " AND artist:" + quote(artist) : "")
  let result = await fetcher("recording", { query, limit: "20" })
  const truncated = Number.isInteger(result.count) && result.count > 20
  if (!search && truncated) {
    const ms = Math.round(duration * 1000)
    const range = " AND dur:[" + Math.max(0, ms - 2000) + " TO " + (ms + 2000) + "]"
    result = await fetcher("recording", { query: query + range, limit: "20" })
  }
  const recordings = rows(result.recordings)
  const { candidates, selected } = searchRows(recordings, q)
  if (search) return { candidates }
  if (result.count !== recordings.length) return { match: null }
  let data: Doc | null = selected?.recording ?? null
  if (!selected && !truncated) data = sharedArtists(recordings, q)
  if (selected?.album) {
    const rec = selected.recording
    data = await loadRelease(selected.album.releaseId, rec.recordingId, rec)
    if (!data || key(data.title) !== q.title || !sameCredit(data as Recording, q.artist)
        || !data.duration || Math.abs(q.duration - data.duration) > 2
        || (q.album && data.album && q.album !== key(data.album))) return { match: null }
    enrich(data.artists, rec.artists)
  }
  // Preserve the local spelling as a searchable alias, never a second artist.
  if (data?.artists?.length === 1) {
    const credit = data.artists[0]
    if (q.artist === key(credit.name) && artist.toLowerCase() !== credit.name.toLowerCase()) {
      aliases(credit, [artist, ...credit.aliases ?? []])
    }
  }
  return { match: data }
}
