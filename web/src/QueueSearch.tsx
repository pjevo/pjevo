import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Search, LoaderCircle, X } from 'lucide-react'
import { match, matchesVideo, linkId, catalogSource } from './api'
import { catalogSearch } from './provider'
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
  const [results, setResults] = useState<SearchResult[]>([])
  const [status, setStatus] = useState('')
  const [attempt, setAttempt] = useState(0)
  const term = text.trim()
  const link = /^https?:\/\//i.test(term)
  const vid = link ? linkId(term) : ''
  const source = vid ? catalogSource(term) : undefined
  const provider = source === 'video' ? 'Videos' : 'Music catalog'
  const recording = source === 'video' ? 'video' : 'song'
  const valid = !link || /^[a-zA-Z0-9_-]{11}$/.test(vid)
  const local = offline || localOnly
  // Keep the result order stable as requests become library items.
  const [initial, setInitial] = useState(() => new Set(library.map((s) => s.id)))
  const stored = !!vid && library.some((s) => matchesVideo(s, vid) && initial.has(s.id))
  const remote = !local && term.length >= 2 && valid && !stored
  const matches = library.filter(
    (s) =>
      (!term
        ? s.status === 'ready'
        : (initial.has(s.id) || local) && (link ? matchesVideo(s, vid) : match(s, term))) &&
      (s.status === 'ready' || s.status === 'processing' || (!!s.externalId && !local)),
  )
  const hits = term && !link ? searchOrder(matches, view.order) : matches
  const known = new Set(hits.flatMap((s) => [s.externalId, s.requestedExternalId]).filter(Boolean))
  const online = results.filter((s) => !known.has(s.externalId) && (!vid || s.externalId === vid))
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
    setResults([])
    setStatus(remote ? 'loading' : '')
    if (!remote) return
    const c = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const list = await catalogSearch(new URLSearchParams({ q: term }), c.signal)
        if (!c.signal.aborted) {
          rememberPopularity(list)
          setResults(list)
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
  }, [term, remote, attempt])
  return (
    <div className="sq-find">
      <div className="sq-search-head">
        <div className="sq-input">
          <Search size={16} />
          <input
            ref={box}
            aria-label="Search songs for queue"
            placeholder={local ? 'Search your library' : 'Song, artist or link'}
            maxLength={1024}
            value={text}
            onChange={(e) => query(e.target.value)}
          />
          {!!text && (
            <button
              type="button"
              aria-label="Clear queue search"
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
            aria-label="Search library only"
            onClick={() => {
              setInitial(new Set(library.map((s) => s.id)))
              changeView({ ...view, local: !offline })
            }}
          >
            Library only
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
          <div className="sq-caption">In your library</div>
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
      {!valid ? (
        <p className="sq-hint">Paste a link to a song or video.</p>
      ) : remote && status === 'loading' ? (
        <p className="sq-hint" role="status">
          <LoaderCircle size={15} className="spin" />
          {link ? 'Looking up this ' + recording + '…' : 'Searching the music catalog…'}
        </p>
      ) : remote && status === 'error' ? (
        <p className="sq-hint" role="alert">
          {link ? 'Couldn’t load that ' + recording + '.' : 'Music catalog search failed.'}{' '}
          <button onClick={() => setAttempt((a) => a + 1)}>Try again</button>
        </p>
      ) : remote && online.length ? (
        <>
          <div className="sq-caption">{provider}</div>
          {searchOrder(online, view.order, library).map((s) =>
            renderItem({ ...s, source: 'catalog', catalogSource: s.catalogSource ?? source }),
          )}
        </>
      ) : (
        !hits.length && (
          <p className="sq-hint">
            {!term
              ? 'Search for a song to add to your queue.'
              : link && remote
                ? 'Couldn’t find that ' + recording + '.'
                : !local && term.length < 2
                  ? 'Type at least two characters to search the music catalog.'
                  : 'No matching songs.'}
          </p>
        )
      )}
    </div>
  )
}
