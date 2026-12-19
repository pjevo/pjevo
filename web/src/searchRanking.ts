import type { Popularity } from './types'
import { t } from './i18n.ts'

export type Track = Popularity & { externalId?: string | null; listenedMs?: number }
export type SavedCount = Popularity & { id: string; at: number; viewCount: number }
type Counts = ReadonlyMap<string, SavedCount>

function valid(n?: number): n is number {
  return n != null && Number.isSafeInteger(n) && n >= 0
}

// Older builds kept only a formatted English label. Use its approximate
// value until we get a fresh number for that recording.
export function readCount(
  item: Partial<SavedCount> & { label?: string },
): SavedCount | undefined {
  if (!item?.id || !valid(item.at)) return
  const { id, at } = item
  if (valid(item.viewCount))
    return { id, at, viewCount: item.viewCount, countKind: item.countKind }
  const m = /^(\d+(?:\.\d+)?)([KMBT]?) (view|play)s?$/.exec(item.label ?? '')
  if (!m) return
  const viewCount = Math.round(Number(m[1]) * 1000 ** ' KMBT'.indexOf(m[2]))
  if (valid(viewCount))
    return { id, at, viewCount, countKind: m[3] === 'view' ? 'views' : 'plays' }
}

export function publicCount(track: Track, cache: Counts, now = Date.now()) {
  if (valid(track.viewCount)) return track
  const last = track.externalId && cache.get(track.externalId)
  if (last && last.at <= now && now - last.at < 86_400_000) return last
}

// Public plays and milliseconds aren't comparable. Keep them in separate
// groups, and preserve the source order for ties or missing signals.
export function rankResults<T extends Track>(
  rows: T[],
  library: Track[],
  cache: Counts,
  now = Date.now(),
): T[] {
  const local = new Map<string, number>()
  for (const song of library) {
    if (song.externalId && valid(song.listenedMs)) local.set(song.externalId, song.listenedMs)
  }
  return rows
    .map((row) => {
      const count = publicCount(row, cache, now)?.viewCount
      const time = row.listenedMs ?? (row.externalId ? local.get(row.externalId) : undefined)
      return { row, count, time: valid(time) ? time : 0 }
    })
    .sort((a, b) =>
      a.count == null && b.count == null ? b.time - a.time : (b.count ?? -1) - (a.count ?? -1),
    )
    .map(({ row }) => row)
}

export function localTime(ms?: number) {
  if (!valid(ms) || !ms) return
  const sec = Math.floor(ms / 1000)
  const min = Math.floor(sec / 60)
  if (min >= 60)
    return t('{hours}h {minutes}m locally', { hours: Math.floor(min / 60), minutes: min % 60 })
  if (min) return t('{minutes}m {seconds}s locally', { minutes: min, seconds: sec % 60 })
  return t('{seconds}s locally', { seconds: sec || '<1' })
}
