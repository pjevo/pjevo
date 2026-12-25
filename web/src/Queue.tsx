import { t, tIfKnown, type MessageKey } from './i18n.ts'
import { metered, price } from './account'
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CurrentPlayers, UpcomingPlayers } from './QueuePlayers'
import { loadRoster, type PlayerSetup } from './players'
import { Byline } from './Popularity'
import type { QueueView } from './navigation'
import QueueSearch from './QueueSearch'
import { useQueueDrag } from './useQueueDrag'
import { useArrivals } from './motion'
import {
  AudioLines,
  ChevronDown,
  Check,
  Clock3,
  RefreshCw,
  Repeat,
  RotateCcw,
  Search,
  Sparkles,
  GripVertical,
  History,
  FolderUp,
  ListMusic,
  LoaderCircle,
  Music2,
  Plus,
  Play,
  X,
  ListX,
} from 'lucide-react'
import { canRetrySource, matchesVideo, runtime } from './api'
import { canAcquire, catalogImageCors } from './provider'
import type { Action } from './useUpNext'
import { useSuggestions, type Suggestion as QueueSuggestion } from './useSuggestions'
import { queueStatus, stageLabel } from './Preparation'
import type { Song, SearchResult } from './types'
import './queue.css'
type Suggestion = QueueSuggestion & Pick<SearchResult, 'catalogSource'>
const captions = {
  local: 'Often queued next',
  catalog: 'From the music catalog',
  library: 'Suggested next',
} as const
function queued(action: string, title: string, position: number) {
  return t('{action} {title}, queue position {position}', { action, title, position })
}
type Props = {
  view: QueueView
  changeView: (view: QueueView) => void
  active: Song | null
  assignments?: PlayerSetup
  past: Song[]
  pastIndex?: number
  queue: Song[]
  library: Song[]
  embedded: boolean
  sponsored: boolean
  localOnly: boolean
  playing: boolean
  busy: ReadonlySet<string>
  notice: string
  close: () => void
  onQueue: (ids: string[], action: Action, id?: string) => void
  onPlay: (s: Song) => void
  onReplay: (s: Song, turn: number) => void
  onAdd: (s: Song) => void
  onRequest: (s: SearchResult) => Promise<string | void>
}
function Artwork({ cover }: { cover: string | null }) {
  const [unavailable, setUnavailable] = useState<string>()
  return (
    <span className="sq-art">
      {cover && cover !== unavailable ? (
        <img
          alt=""
          loading="lazy"
          src={cover}
          crossOrigin={catalogImageCors(cover)}
          referrerPolicy="no-referrer"
          draggable={false}
          onError={() => setUnavailable(cover)}
        />
      ) : (
        <Music2 size={16} />
      )}
    </span>
  )
}
export default function Queue({
  view,
  changeView,
  active,
  assignments,
  past,
  pastIndex,
  queue,
  library,
  embedded,
  sponsored,
  localOnly,
  playing,
  busy,
  notice,
  close,
  onQueue,
  onPlay,
  onReplay,
  onAdd,
  onRequest,
}: Props) {
  const { tab } = view
  const showCost = !sponsored && metered()
  const [roster] = useState(() => loadRoster(active?.id))
  const byPlayer = assignments?.enabled ?? roster.enabled
  const [searched, setSearched] = useState(tab === 'search')
  const [failures, setFailures] = useState<Record<string, string>>({})
  const list = useRef<HTMLDivElement>(null)
  const recommendations = useRef<HTMLDivElement>(null)
  const searchPane = useRef<HTMLDivElement>(null)
  const positions = useRef({ up: 0, suggestions: 0, search: 0 })
  const previousTab = useRef(tab)
  const lineup = useRef<HTMLDivElement>(null)
  const focusedSong = useRef<string | undefined>(undefined)
  const openingOffset = useRef<{ target: number; actual: number } | null>(null)
  const [pastLimit, setPastLimit] = useState(50)
  const cursor =
    pastIndex != null && active && past[pastIndex]?.id === active.id ? pastIndex : undefined
  const playedCount = past.length - Number(cursor != null)
  // A restored performance can be older than the default page of history.
  const firstTurn = Math.max(0, Math.min(past.length - pastLimit, (cursor ?? past.length) - 1))
  const revealed = useRef<number | null>(null)
  const anchor = useRef<number | null>(null)
  function switchTab(next: typeof tab) {
    // WebKit can reset scrollTop when the pane is hidden. Snapshot it first.
    if (tab === 'search' && searchPane.current) {
      positions.current.search = searchPane.current.scrollTop
    }
    if (next === 'search') setSearched(true)
    changeView({ ...view, tab: next })
  }
  // Up next and Suggestions share one batch. Keep each tab's scroll position.
  // When adding from below the queue, compensate for new rows above the button.
  function rememberPosition() {
    if (tab === 'search' || !list.current || !recommendations.current) return
    const panel = list.current
    positions.current[tab] = panel.scrollTop
    if (tab === 'up') {
      const y = recommendations.current.offsetTop - panel.scrollTop
      anchor.current = y < panel.clientHeight - 45 ? y : null
    }
  }
  useLayoutEffect(() => {
    const switched = previousTab.current !== tab
    previousTab.current = tab
    if (tab === 'search') {
      if (switched && searchPane.current)
        searchPane.current.scrollTop = positions.current.search
      return
    }
    if (!list.current || !recommendations.current) return
    const panel = list.current
    const occurrence = active?.id + ':' + (cursor ?? 'current')
    if (tab === 'up' && active && focusedSong.current !== occurrence && lineup.current) {
      // Open on the current song, with the most recent turn visible above it.
      const current = panel.querySelector<HTMLElement>('.sq-now') ?? lineup.current
      const prior =
        cursor != null
          ? current.previousElementSibling
          : panel.querySelector<HTMLElement>('.sq-past:last-child')
      const target = prior instanceof HTMLElement && panel.clientHeight > 170 ? prior : current
      const visible =
        cursor != null &&
        focusedSong.current &&
        !switched &&
        current.offsetTop >= panel.scrollTop &&
        current.offsetTop + current.offsetHeight <= panel.scrollTop + panel.clientHeight
      const top = visible ? panel.scrollTop : Math.max(0, target.offsetTop - 8)
      focusedSong.current = occurrence
      panel.scrollTop = top
      // Short queues may have too little space below the song until suggestions load.
      openingOffset.current =
        panel.scrollTop + 1 < top ? { target: top, actual: panel.scrollTop } : null
    } else if (tab === 'up' && revealed.current != null && lineup.current) {
      panel.scrollTop += lineup.current.offsetTop - revealed.current
      revealed.current = null
    } else {
      panel.scrollTop =
        !switched && tab === 'up' && anchor.current != null
          ? recommendations.current.offsetTop - anchor.current
          : positions.current[tab]
    }
    rememberPosition()
  }, [tab, queue.length, active?.id, past.length, pastLimit, cursor])

  const closeRef = useRef(close)
  closeRef.current = close
  const ids = queue.map((s) => s.id)
  const drag = useQueueDrag(list, tab === 'up' ? ids.join(',') : '', reorder)
  const seed = queue.filter((s) => s.status !== 'failed').at(-1) ?? active
  const exclude = Array.from(new Set([active?.id, ...ids].filter(Boolean))).join(',')
  const query =
    'after=' +
    encodeURIComponent(seed?.id ?? '') +
    '&exclude=' +
    encodeURIComponent(exclude) +
    '&limit=8'
  const title = seed?.title
  const { results, end, more, refresh, refreshing, loadingMore, error } = useSuggestions(
    query,
    title,
    exclude,
    list,
    tab !== 'search',
  )
  const loadError = error === 'first'
  useLayoutEffect(() => {
    if (!results?.batch) return
    positions.current.suggestions = 0
    const panel = list.current
    if (panel?.dataset.tab === 'suggestions') panel.scrollTop = 0
    if (panel?.dataset.tab === 'up' && recommendations.current) {
      const initial = openingOffset.current
      panel.scrollTop =
        initial && Math.abs(panel.scrollTop - initial.actual) < 1
          ? initial.target
          : Math.min(panel.scrollTop, recommendations.current.offsetTop)
      rememberPosition()
    }
    openingOffset.current = null
  }, [results?.batch])
  // Measure after restoring each tab's position. Observe the content as well as
  // the viewport so loading another page or filtering search updates both edges.
  const hasPast = past.length > 0
  useLayoutEffect(() => {
    const pane = tab === 'search' ? searchPane.current : list.current
    if (!pane) return
    const head = pane.querySelector<HTMLElement>('.sq-search-head')
    const measure = () => {
      const { scrollTop, scrollHeight, clientHeight } = pane
      // Keep the sticky search field outside the fade. On short screens the
      // field scrolls with the results instead.
      const inset =
        head && getComputedStyle(head).position === 'sticky'
          ? Math.round(head.getBoundingClientRect().bottom - pane.getBoundingClientRect().top)
          : 0
      const limit = Math.max(0, Math.min(24, (clientHeight - inset) * 0.18))
      const fade = (distance: number) =>
        distance > 1 ? Math.round(Math.min(distance, limit)) : 0
      const top = fade(scrollTop)
      const bottom = fade(scrollHeight - clientHeight - scrollTop)
      pane.style.setProperty('--sq-inset', inset + 'px')
      pane.style.setProperty('--sq-top', top + 'px')
      pane.style.setProperty('--sq-bottom', bottom + 'px')
      pane.toggleAttribute('data-fade', top + bottom > 0)
    }
    const resize = new ResizeObserver(measure)
    resize.observe(pane)
    for (const child of pane.children) resize.observe(child)
    pane.addEventListener('scroll', measure, { passive: true })
    measure()
    return () => {
      resize.disconnect()
      pane.removeEventListener('scroll', measure)
    }
  }, [tab, hasPast])
  useEffect(() => {
    if (embedded) return
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeRef.current()
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [embedded])
  function reorder(i: number, j: number) {
    if (i === j || i < 0 || j < 0 || i >= ids.length || j >= ids.length) return
    const next = ids.slice()
    const [moved] = next.splice(i, 1)
    next.splice(j, 0, moved)
    onQueue(next, 'move', moved)
  }
  async function request(s: Suggestion) {
    const id = s.externalId
    if (!id || busy.has(id)) return
    setFailures((prev) => ({ ...prev, [id]: '' }))
    try {
      const problem = await onRequest({ ...s, externalId: id })
      if (problem) setFailures((prev) => ({ ...prev, [id]: problem }))
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Could not request this song.'
      setFailures((prev) => ({ ...prev, [id]: reason }))
    }
  }
  const recommendation = (s: Suggestion, search = false) => {
    const local = library.find(
      (l) => s.id === l.id || (!!s.externalId && matchesVideo(l, s.externalId)),
    )
    if (!local && !s.externalId) return null
    if (local?.status === 'ready') s = { ...s, title: local.title, artist: local.artist }
    const externalId = s.externalId || local?.externalId
    const position = local ? ids.indexOf(local.id) + 1 : 0
    const isCurrent = !!local && local.id === active?.id
    const pending = !!externalId && busy.has(externalId)
    const processing = local?.status === 'processing'
    const failed = local?.status === 'failed'
    const requestError = externalId && failures[externalId]
    const issue = !pending && !processing && local?.status !== 'ready'
      ? tIfKnown(requestError || (failed ? local.error || 'Preparation failed' : ''))
      : ''
    function buttonState(): { label: MessageKey; Icon: typeof Plus; locked: boolean } {
      const target = local ?? s
      const attach = !canAcquire(target.externalId, target.catalogSource) && !canRetrySource(local)
      if (pending) return { label: attach ? 'Uploading…' : 'Requesting…', Icon: LoaderCircle, locked: true }
      if (attach && externalId && local?.status !== 'ready' && !processing)
        return { label: 'Attach audio', Icon: FolderUp, locked: false }
      if (isCurrent)
        return { label: playing ? 'Playing' : 'Selected', Icon: AudioLines, locked: true }
      if (processing && position) return { label: 'Requested', Icon: Clock3, locked: true }
      if (issue)
        return { label: externalId ? 'Retry' : 'Failed', Icon: RotateCcw, locked: !externalId }
      if (position) return { label: 'Up next', Icon: Check, locked: true }
      return {
        label: local?.status === 'ready' || processing ? 'Add' : 'Request',
        Icon: Plus,
        locked: false,
      }
    }
    const { label: key, Icon, locked } = buttonState()
    const label = t(key)
    const queuedCount = !processing && s.source === 'local' && s.count
    const hint =
      issue ||
      (local ? queueStatus(local) : s.artist) +
        (queuedCount ? ' · ' + t('{count}× queued next', { count: queuedCount }) : '')
    const action = key === 'Add' ? t('Add to queue') : label
    const announcement = position ? queued(action, s.title, position) : action + ' ' + s.title
    const playable = local?.status === 'ready'
    const Title = playable ? 'button' : 'div'
    return (
      <div
        key={s.id || s.externalId}
        className="sq-row"
        aria-current={(isCurrent && playing) || undefined}
      >
        <Title
          className="sq-song"
          onClick={playable ? () => onPlay(local) : undefined}
          aria-label={playable ? t('Play now {title}', { title: s.title }) : undefined}
          title={playable ? t('Play now') : undefined}
        >
          <Artwork cover={s.cover} />
          <span>
            <b>{s.title}</b>
            {issue || processing || s.source === 'local' ? (
              <small className={issue ? 'sq-problem' : undefined} title={hint}>
                {hint}
              </small>
            ) : (
              <Byline
                track={s}
                instrumental={local?.instrumental}
                listenedMs={search ? local?.listenedMs : undefined}
              />
            )}
          </span>
        </Title>
        <button
          type="button"
          disabled={locked}
          className={
            'sq-add' +
            (local ? '' : ' remote') +
            (locked ? ' sq-state' : '') +
            (processing ? ' sq-pending' : '') +
            (issue ? ' sq-retry' : '')
          }
          aria-label={announcement}
          title={issue || announcement}
          onClick={() =>
            local?.status === 'ready' || local?.status === 'processing'
              ? onAdd(local)
              : void request({
                  ...s,
                  externalId: externalId || undefined,
                  catalogSource: s.catalogSource ?? local?.catalogSource,
                })
          }
        >
          <Icon className={pending ? 'spin' : undefined} size={15} />
          <span aria-live="polite">
            {!sponsored && (key === 'Request' || key === 'Retry' || key === 'Attach audio')
              ? price(label)
              : label}
          </span>
          {!!position && !failed && <span className="sq-order">#{position}</span>}
        </button>
      </div>
    )
  }
  // Songs added while the queue is open announce themselves once.
  const arrived = useArrivals(queue.map((s) => s.id))
  const now = active && (
    <div key="now" className="sq-row sq-now">
      <AudioLines size={17} />
      <Artwork cover={active.cover} />
      <span className="sq-label">
        <b>{active.title}</b>
        <small>{queueStatus(active)}</small>
      </span>
      <CurrentPlayers setup={assignments} />
      <em>{t(playing ? 'Playing' : 'Selected')}</em>
    </div>
  )
  return (
    <section
      className={'songQueue ' + (embedded ? 'sq-stage' : 'sq-bottom')}
      aria-label={t('Play queue')}
    >
      <span className="sq-announcement" role="status">
        {drag.announcement}
      </span>
      <header>
        <div className="sq-tabs">
          <button aria-pressed={tab === 'up'} onClick={() => switchTab('up')}>
            <ListMusic size={19} />
            {t('Up next')}{' '}
            <span title={showCost ? t('One credit per song played') : undefined}>
              {showCost ? '◈ ' : ''}
              {queue.length}
            </span>
          </button>
          <button
            className="sq-other"
            aria-pressed={tab === 'suggestions'}
            onClick={() => switchTab('suggestions')}
          >
            <Sparkles size={16} />
            {t('Suggestions')}
          </button>
          <button aria-pressed={tab === 'search'} onClick={() => switchTab('search')}>
            <Search size={16} />
            {t('Search')}
          </button>
        </div>
        {notice && (
          <span className="sq-notice" role="status">
            {notice}
          </span>
        )}
        {queue.length > 0 && (
          <button
            className="sq-clear"
            aria-label={t('Clear queue')}
            onClick={() => onQueue([], 'clear')}
          >
            <ListX size={17} />
            <span>{t('Clear queue')}</span>
          </button>
        )}
        <button className="sq-collapse" aria-label={t('Close queue')} onClick={close}>
          <ChevronDown size={22} />
        </button>
      </header>
      <div className={'sq-grid show-' + tab}>
        <div
          className="sq-items"
          data-tab={tab}
          hidden={tab === 'search'}
          ref={list}
          onScroll={rememberPosition}
        >
          {tab === 'up' && past.length > 0 && (
            <div
              className="sq-history"
              role="group"
              aria-label={t('Played')}
              data-players={byPlayer || undefined}
            >
              <div className="sq-caption">
                <span>
                  <History size={15} /> {t('Played')} · {playedCount}
                </span>
                {firstTurn > 0 && (
                  <button
                    type="button"
                    className="sq-refresh"
                    onClick={() => {
                      revealed.current = lineup.current?.offsetTop ?? null
                      setPastLimit(past.length - firstTurn + 50)
                    }}
                  >
                    {t('Show earlier songs')}
                  </button>
                )}
              </div>
              {past.slice(firstTurn).map((s, i, shown) => {
                const position = ids.indexOf(s.id) + 1
                const turn = firstTurn + i
                if (turn === cursor) return now
                return (
                  <div key={turn + ':' + s.id} className="sq-row sq-past">
                    <button
                      className="sq-song"
                      onClick={() => onReplay(s, turn)}
                      aria-label={t('Sing again {title}', { title: s.title })}
                      title={t('Sing again {title}', { title: s.title })}
                    >
                      <RotateCcw size={15} />
                      <Artwork cover={s.cover} />
                      <span>
                        <b>{s.title}</b>
                        <small>
                          {i === shown.length - 1 && t('Played') + ' · '}
                          {queueStatus(s)}
                        </small>
                      </span>
                    </button>
                    <button
                      className={'sq-add' + (position ? ' sq-state' : '')}
                      aria-label={
                        position
                          ? queued(t('Up next'), s.title, position)
                          : t('Repeat {title} at end of queue', { title: s.title })
                      }
                      onClick={() => onAdd(s)}
                      disabled={!!position}
                    >
                      {position ? (
                        <>
                          <Check size={15} /> {t('Up next')} #{position}
                        </>
                      ) : (
                        <>
                          <Repeat size={15} /> {t('Repeat')}
                        </>
                      )}
                    </button>
                  </div>
                )
              })}
            </div>
          )}
          {tab === 'up' && (
            <div className="sq-lineup" data-players={byPlayer || undefined} ref={lineup}>
              {cursor == null && now}
              {queue.map((s, i) => (
                <div
                  key={s.id}
                  className={'sq-row sq-up' + drag.rowClass(i)}
                  data-arrived={arrived(s.id) || undefined}
                >
                  <button
                    className="sq-grip"
                    type="button"
                    aria-label={t('Reorder {title}, position {position} of {total}', {
                      title: s.title, position: i + 1, total: queue.length,
                    })}
                    aria-keyshortcuts="ArrowUp ArrowDown"
                    title={t('Drag to reorder or use the up and down arrow keys')}
                    {...drag.handle(i, queue.length)}
                  >
                    <GripVertical size={18} />
                  </button>
                  <button
                    className="sq-song"
                    onClick={() => onPlay(s)}
                    disabled={s.status !== 'ready'}
                    title={
                      s.status === 'ready' ? t('Play now') : s.retry ? queueStatus(s) : stageLabel(s.stage)
                    }
                  >
                    <Artwork cover={s.cover} />
                    <span>
                      <b>{s.title}</b>
                      <small className={s.status === 'processing' ? 'sq-wait' : ''}>
                        {queueStatus(s)}
                      </small>
                    </span>
                  </button>
                  {byPlayer && s.status === 'ready' && (
                    <UpcomingPlayers key={s.vocalVersion ?? s.id} song={s} />
                  )}
                  {s.status === 'processing' && (
                    <progress
                      aria-label={t('Processing {title}', { title: s.title })}
                      value={s.progress ?? 0}
                      max={100}
                    />
                  )}
                  <span className="sq-duration">
                    {s.retry ? (
                      <Clock3 size={15} />
                    ) : s.status === 'processing' ? (
                      <LoaderCircle className="spin" size={15} />
                    ) : (
                      runtime(s.duration)
                    )}
                  </span>
                  <button
                    className="sq-control"
                    aria-label={t('Remove {title} from queue', { title: s.title })}
                    onClick={() =>
                      onQueue(
                        ids.filter((id) => id !== s.id),
                        'remove',
                        s.id,
                      )
                    }
                  >
                    <X size={15} />
                  </button>
                </div>
              ))}
              {!queue.length && !active && (
                <div className="sq-hint">
                  <Play size={16} />
                  {t('Choose a song from your library or try Search.')}
                </div>
              )}
            </div>
          )}
          <div className="sq-recs" ref={recommendations} aria-busy={refreshing || loadingMore}>
            <div className="sq-caption">
              <div>
                {t(captions[results?.items[0]?.source ?? 'library'])}
                {(results?.batch.title ?? title) && (
                  <small>{t('After {title}', { title: results?.batch.title ?? title ?? '' })}</small>
                )}
              </div>
              {seed && (
                <button
                  className={
                    'sq-refresh' +
                    (results && results.batch.query !== query ? ' sq-new-tail' : '')
                  }
                  type="button"
                  disabled={refreshing}
                  title={t('Refresh suggestions after {title}', { title: seed.title })}
                  aria-label={t('Refresh suggestions')}
                  onClick={refresh}
                >
                  <RefreshCw className={refreshing ? 'spin' : undefined} size={14} />
                  {t(loadError || results?.catalogUnavailable ? 'Retry' : 'Refresh')}
                </button>
              )}
            </div>
            {loadError && <p role="alert">{t('Couldn’t load new suggestions. Try again.')}</p>}
            {!loadError && results?.catalogUnavailable && (
              <p role="status" className="sq-hint">
                {t('Online suggestions are unavailable. Showing library songs only.')}
              </p>
            )}
            {results
              ? results.items.length
                ? results.items.map((item, index, items) => (
                    <Fragment key={item.id || item.externalId}>
                      {index > 0 && item.source !== items[index - 1].source && (
                        <div className="sq-caption sq-source">{t(captions[item.source])}</div>
                      )}
                      {recommendation(item)}
                    </Fragment>
                  ))
                : results.nextCursor === null && (
                    <div className="sq-hint">{t('No more suggestions for this queue.')}</div>
                  )
              : !loadError &&
                (seed ? (
                  <div className="sq-hint">
                    <LoaderCircle className="spin" size={16} />
                    {t('Finding songs…')}
                  </div>
                ) : (
                  <div className="sq-hint">{t('Select a song for suggestions.')}</div>
                ))}
            {results && results.nextCursor !== null && !loadError && (
              <div ref={end} className="sq-more">
                {loadingMore ? (
                  <span role="status">
                    <LoaderCircle className="spin" size={15} /> {t('Finding more songs…')}
                  </span>
                ) : error === 'expired' ? (
                  <>
                    <span role="status">{t('These suggestions expired.')}</span>
                    <button className="sq-refresh" type="button" onClick={refresh}>
                      {t('Refresh list')}
                    </button>
                  </>
                ) : (
                  <>
                    {error === 'more' && <span role="alert">{t('Couldn’t load more songs.')}</span>}
                    <button
                      className="sq-refresh"
                      type="button"
                      onClick={more}
                      disabled={refreshing}
                    >
                      {t(error === 'more' ? 'Retry suggestions' : 'Load more suggestions')}
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
        {(searched || tab === 'search') && (
          <div ref={searchPane} className="sq-search-pane" hidden={tab !== 'search'}>
            <QueueSearch
              view={view}
              changeView={changeView}
              library={library}
              localOnly={localOnly}
              renderItem={(s) => recommendation(s, true)}
            />
          </div>
        )}
      </div>
    </section>
  )
}
