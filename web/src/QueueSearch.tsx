import { t } from './i18n.ts'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Search, LoaderCircle, X } from 'lucide-react'
import { match, matchesVideo } from './api'
import { acceptsLink, catalogSearch, looksLikeLink, supportsCatalog } from './provider'
import type { Song, SearchResult } from './types'
import type { QueueView } from './navigation'
import { rememberPopularity, searchOrder, SearchSort } from './Popularity'
import './queueSearch.css'

type Item = Omit<SearchResult, 'externalId'> & {
  id?: string
  externalId?: string
  source: 'library' | 'catalog'
}
type Props = {
  view: QueueView
  changeView: (view: QueueView) => void
  library: Song[]
  localOnly: boolean
  renderItem: (item: Item) => ReactNode
}
export default function QueueSearch({
  view,
  changeView,
  library,
  localOnly,
  renderItem,
}: Props) {
  const box = useRef<HTMLInputElement>(null)
  const { text, local: offline } = view
  const [lookup, setLookup] = useState<{ term: string; rows: SearchResult[] }>()
  const [status, setStatus] = useState('')
  const [attempt, setAttempt] = useState(0)
  const term = text.trim()
  const results = lookup?.term === term ? lookup.rows : []
  const link = looksLikeLink(term)
  const links = supportsCatalog('resolve')
  const valid = !link || acceptsLink(term)
  const videoSearch = !supportsCatalog('search', 'music') && supportsCatalog('search', 'video')
  const video = videoSearch || (!!results.length && results.every(r => r.catalogSource === 'video'))
  const local = offline || localOnly
  // Keep the result order stable as requests become library items.
  const [initial, setInitial] = useState(() => new Set(library.map((s) => s.id)))
  const remote = !local && term.length >= 2 && (link ? valid : supportsCatalog('search'))
  const matches = library.filter(
    (s) =>
      (!term
        ? s.status === 'ready'
        : (initial.has(s.id) || local) && (link ? matchesVideo(s, results[0]?.externalId) : match(s, term))) &&
      (s.status === 'ready' || s.status === 'processing' || (!!s.externalId && !local)),
  )
  const hits = term && !link ? searchOrder(matches, view.order) : matches
  const known = new Set(hits.flatMap((s) => [s.externalId, s.requestedExternalId]).filter(Boolean))
  const online = results.filter((s) => !known.has(s.externalId))
  function query(value: string) {
    setInitial(new Set(library.map((s) => s.id)))
    changeView({ ...view, text: value })
    const pane = box.current?.closest('.sq-search-pane')
    if (pane) pane.scrollTop = 0
  }
  useEffect(() => {
    if (window.matchMedia('(pointer: fine)').matches)
      box.current?.focus({ preventScroll: true })
  }, [])
  useEffect(() => {
    setLookup(undefined)
    setStatus(remote ? 'loading' : '')
    if (!remote) return
    const c = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: term })
        if (videoSearch && !link) params.set('source', 'video')
        const list = await catalogSearch(params, c.signal)
        if (!c.signal.aborted) {
          rememberPopularity(list)
          setLookup({ term, rows: list })
          setStatus('done')
        }
      } catch {
        if (!c.signal.aborted) setStatus('error')
      }
    }, 320)
    return () => {
      clearTimeout(timer)
      c.abort()
    }
  }, [term, remote, attempt, videoSearch, link])
  return (
    <div className="sq-find">
      <div className="sq-search-head">
        <div className="sq-input">
          <Search size={16} />
          <input
            ref={box}
            aria-label={t('Search songs for queue')}
            placeholder={t(local ? 'Search your library' : links ? 'Song, artist, album or link' : 'Song, artist or album')}
            maxLength={1024}
            value={text}
            onChange={(e) => query(e.target.value)}
          />
          {!!text && (
            <button
              type="button"
              aria-label={t('Clear queue search')}
              onClick={() => {
                query('')
                box.current?.focus()
              }}
            >
              <X size={15} />
            </button>
          )}
        </div>
        {!localOnly && (
          <button
            type="button"
            className="sq-library-filter"
            aria-pressed={offline}
            aria-label={t('Search library only')}
            onClick={() => {
              setInitial(new Set(library.map((s) => s.id)))
              changeView({ ...view, local: !offline })
            }}
          >
            {t('Library only')}
          </button>
        )}
        {term && !link && (
          <SearchSort
            queue
            order={view.order}
            change={(order) => {
              changeView({ ...view, order })
              const pane = box.current?.closest('.sq-search-pane')
              if (pane) pane.scrollTop = 0
            }}
          />
        )}
      </div>
      {!!hits.length && (
        <>
          <div className="sq-caption">{t('In your library')}</div>
          {hits.map((s) =>
            renderItem({
              source: 'library',
              id: s.id,
              externalId: s.externalId || undefined,
              catalogSource: s.catalogSource,
              title: s.title,
              artist: s.artist,
              cover: s.cover,
              duration: s.duration,
            }),
          )}
        </>
      )}
      {(local || !links) && link ? (
        <p className="sq-hint">{t('Search by title, artist or album.')}</p>
      ) : !valid ? (
        <p className="sq-hint">{t('Paste an HTTPS link from a connected catalog.')}</p>
      ) : remote && status === 'loading' ? (
        <p className="sq-hint" role="status">
          <LoaderCircle size={15} className="spin" />
          {link ? t('Looking up this recording…') : t('Searching the catalog…')}
        </p>
      ) : remote && status === 'error' ? (
        <p className="sq-hint" role="alert">
          {link ? t('Couldn’t load that recording.') : t('Catalog search failed.')}{' '}
          <button onClick={() => setAttempt((a) => a + 1)}>{t('Try again')}</button>
        </p>
      ) : remote && online.length ? (
        <>
          <div className="sq-caption">{t(video ? 'Videos' : 'Music catalog')}</div>
          {searchOrder(online, view.order, library).map((s) =>
            renderItem({ ...s, source: 'catalog' }),
          )}
        </>
      ) : (
        !hits.length && (
          <p className="sq-hint">
            {!term
              ? t('Search for a song to add to your queue.')
              : link && remote
                ? t('Couldn’t find that recording.')
                : !local && term.length < 2
                  ? t('Type at least two characters to search the music catalog.')
                  : t('No matching songs.')}
          </p>
        )
      )}
    </div>
  )
}
