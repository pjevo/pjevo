import { getLanguage, plural, t } from './i18n.ts'
import type { ReactNode } from 'react'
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

const compact = new Map<string, Intl.NumberFormat>()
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
  const views = count.countKind === 'views'
  if (count.viewCount < 1000)
    return views
      ? plural(count.viewCount, '{count} view', '{count} views')
      : plural(count.viewCount, '{count} play', '{count} plays')
  // Abbreviated magnitudes like "1 tis." always take the genitive plural.
  const language = getLanguage()
  let formatter = compact.get(language)
  if (!formatter) {
    formatter = new Intl.NumberFormat(language, { notation: 'compact', maximumFractionDigits: 1 })
    compact.set(language, formatter)
  }
  return t(views ? '{total} views' : '{total} plays', { total: formatter.format(count.viewCount) })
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
    <label
      className="searchSort"
      title={t(order === 'Popularity' ? 'Sort by popularity' : 'Sort by relevance')}
    >
      <ArrowDownWideNarrow size={16} aria-hidden="true" />
      <span aria-hidden="true">{t(order)}</span>
      <ChevronDown size={14} aria-hidden="true" />
      <select
        aria-label={t(queue ? 'Sort queue search results' : 'Sort search results')}
        value={order}
        onChange={(e) => change(e.target.value === 'Relevance' ? 'Relevance' : 'Popularity')}
      >
        <option value="Popularity">{t('Popularity')}</option>
        <option value="Relevance">{t('Relevance')}</option>
      </select>
    </label>
  )
}

export function Byline({
  track,
  instrumental = track.instrumental,
  credits,
  status,
  listenedMs,
}: {
  track: Track & { artist: string; instrumental?: boolean }
  instrumental?: boolean
  credits?: ReactNode
  status?: string
  listenedMs?: number
}) {
  const count = label(track) ?? localTime(listenedMs)
  const suffix = instrumental ? t('Instrumental') : count
  return (
    <small className="songByline" title={status}>
      <span>
        {status ? status.replace(/^About /, '') : credits ?? track.artist}
        {instrumental && count && <> · {count}</>}
      </span>
      {suffix && <span> · {suffix}</span>}
    </small>
  )
}
