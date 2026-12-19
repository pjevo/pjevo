import { ArrowDownWideNarrow, ChevronDown } from 'lucide-react'
import { getStore, saveStore } from './api'
import {
  localTime,
  publicCount,
  rankResults,
  readCount,
  type SavedCount,
  type Track,
} from './searchRanking'
import type { SearchOrder } from './navigation'

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
const key = 'catalog-counts'
const cache = new Map<string, SavedCount>()
const stored = getStore<SavedCount[]>(key, [])
if (Array.isArray(stored)) {
  for (const item of stored.slice(-500)) {
    const value = readCount(item)
    if (value) cache.set(value.id, value)
  }
}

function label(track: Track) {
  const count = publicCount(track, cache)
  if (count?.viewCount == null) return
  const unit = count.countKind === 'views' ? 'view' : 'play'
  return compact.format(count.viewCount) + ' ' + unit + (count.viewCount === 1 ? '' : 's')
}

export function rememberPopularity(tracks: Track[]) {
  const at = Date.now()
  let changed = false
  for (const { externalId: id, viewCount, countKind } of tracks) {
    const value = readCount({ id: id ?? undefined, at, viewCount, countKind })
    if (!value) continue
    cache.delete(value.id)
    cache.set(value.id, value)
    changed = true
  }
  if (!changed) return
  while (cache.size > 500) cache.delete(cache.keys().next().value!)
  saveStore(key, [...cache.values()])
}

export function searchOrder<T extends Track>(
  rows: T[],
  order?: SearchOrder,
  library: Track[] = [],
) {
  return order === 'Relevance' || rows.length < 2 ? rows : rankResults(rows, library, cache)
}

export function SearchSort({
  order = 'Popularity',
  change,
  queue,
}: {
  order?: SearchOrder
  change: (order: SearchOrder) => void
  queue?: boolean
}) {
  return (
    <label className="searchSort" title={'Sort by ' + order.toLowerCase()}>
      <ArrowDownWideNarrow size={16} aria-hidden="true" />
      <span aria-hidden="true">{order}</span>
      <ChevronDown size={14} aria-hidden="true" />
      <select
        aria-label={queue ? 'Sort queue search results' : 'Sort search results'}
        value={order}
        onChange={(e) => change(e.target.value === 'Relevance' ? 'Relevance' : 'Popularity')}
      >
        <option>Popularity</option>
        <option>Relevance</option>
      </select>
    </label>
  )
}

export function Byline({
  track,
  status,
  catalog,
  listenedMs,
}: {
  track: Track & { artist: string }
  status?: string
  catalog?: string
  listenedMs?: number
}) {
  const count = label(track) ?? localTime(listenedMs)
  return (
    <small className="songByline" title={status ?? catalog}>
      <span>{status ? status.replace(/^About /, '') : track.artist + (catalog ? ' · ' + catalog : '')}</span>
      {count && <span> · {count}</span>}
    </small>
  )
}
