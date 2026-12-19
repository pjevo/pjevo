import { useEffect, useRef, useState, type RefObject } from 'react'
import { api } from './api'

import { rememberPopularity } from './Popularity'
import type { Popularity } from './types'

export type Suggestion = Popularity & {
  id?: string
  externalId?: string
  title: string
  artist: string
  cover: string | null
  duration: number | null
  source: 'local' | 'catalog' | 'library'
  count?: number
}
type Batch = { query: string; title: string }
type Page = { items: Suggestion[]; nextCursor?: string | null }
type Feed = Page & { batch: Batch }
type Load = { batch: Batch; previous?: Feed; exclude?: string }

function pageQuery(load: Load) {
  const params = new URLSearchParams(load.batch.query)
  const { previous, exclude } = load
  if (previous) {
    const excluded = new Set(exclude?.split(','))
    if (previous.nextCursor) {
      params.set('cursor', previous.nextCursor)
    } else {
      // A server still processing songs during an upgrade can page by exclusion.
      for (const song of previous.items) {
        if (song.id) excluded.add(song.id)
        if (song.externalId) excluded.add(song.externalId)
      }
    }
    params.set('exclude', [...excluded].join(','))
  }
  return 'suggestions?' + params
}

function appendPage({ batch, previous }: Load, page: Page): Feed {
  const items = previous?.items.slice() ?? []
  const ids = new Set(items.map((s) => s.id))
  const videos = new Set(items.map((s) => s.externalId))
  for (const song of page.items) {
    // A suggested video can become a library song while a page is in flight.
    if ((song.id && ids.has(song.id)) || (song.externalId && videos.has(song.externalId)))
      continue
    ids.add(song.id)
    videos.add(song.externalId)
    items.push(song)
  }
  let { nextCursor } = page
  // Explicit null ends a cursor feed. Older servers omit the field entirely.
  if (nextCursor === undefined) {
    if (items.length === (previous?.items.length ?? 0) || items.length >= 400) nextCursor = null
  } else if (nextCursor === previous?.nextCursor) {
    nextCursor = null
  }
  return { batch, items, nextCursor }
}

// Both queue tabs share this feed. Only an explicit refresh changes its seed.
export function useSuggestions(
  query: string,
  title: string | undefined,
  exclude: string,
  list: RefObject<HTMLDivElement | null>,
  visible: boolean,
) {
  const [results, setResults] = useState<Feed>()
  const [load, setLoad] = useState<Load>()
  const [error, setError] = useState<'first' | 'more' | 'expired'>()
  const end = useRef<HTMLDivElement>(null)
  function refresh() {
    if (title == null) return
    setError(undefined)
    setLoad({ batch: { query, title } })
  }
  function more() {
    if (load || !results || results.nextCursor === null) return
    setError(undefined)
    setLoad({ batch: results.batch, previous: results, exclude })
  }
  useEffect(() => {
    if (!load && !results && !error && title != null) setLoad({ batch: { query, title } })
  }, [load, results, error, query, title])

  useEffect(() => {
    if (!load) return
    const cancel = new AbortController()
    const { signal } = cancel
    const timer = setTimeout(
      async () => {
        try {
          const page = await api<Page>(pageQuery(load), { signal })
          if (!signal.aborted) {
            rememberPopularity(page.items)
            setResults(appendPage(load, page))
          }
        } catch (e) {
          if (!signal.aborted) {
            const stale = e instanceof Error && 'status' in e && e.status === 409
            setError(!load.previous ? 'first' : stale ? 'expired' : 'more')
          }
        } finally {
          if (!signal.aborted) setLoad(undefined)
        }
      },
      load.previous ? 0 : 200,
    )
    return () => {
      cancel.abort()
      clearTimeout(timer)
    }
  }, [load])

  useEffect(() => {
    if (
      !visible ||
      !results ||
      results.nextCursor === null ||
      load ||
      error ||
      !list.current ||
      !end.current
    )
      return
    if (typeof IntersectionObserver === 'undefined') return
    // Reobserve on each new page, including short pages that don't fill the pane.
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return
        observer.disconnect()
        setLoad((current) => current ?? { batch: results.batch, previous: results, exclude })
      },
      { root: list.current, rootMargin: '0px 0px 112px 0px' },
    )
    observer.observe(end.current)
    return () => observer.disconnect()
  }, [results, load, error, visible, exclude, list])

  return {
    results,
    end,
    refresh,
    more,
    error,
    refreshing: !!load && !load.previous,
    loadingMore: !!load?.previous,
  }
}
