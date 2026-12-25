// Migrate before importing any module that reads preferences at startup.
import './migrateStorage'
import { prepareOpus } from './opusDecoder'
import {
  initLanguage,
  languages,
  plural,
  setLanguagePreference,
  t,
  tIfKnown,
  useLanguage,
  useLanguageSettings,
  type MessageKey,
} from './i18n.ts'
import { account, bootstrap, metered, price, refreshBalance } from './account'
import { AccountButton } from './AccountButton'
import { readyToPlay } from './creditPlay'
import { createRoot } from 'react-dom/client'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import '@fontsource-variable/manrope'
import pjevoLogo from '/brand-assets/pjevo-logo-on-dark.svg?inline'
import './app.css'
import {
  AudioLines,
  BookmarkPlus,
  BookmarkCheck,
  Library,
  Disc3,
  Users,
  Heart,
  House,
  Plus,
  Search,
  MicVocal,
  ListMusic,
  CircleCheck,
  FolderUp,
  Wrench,
  History,
  ChevronRight,
  ChevronLeft,
  Compass,
  Inbox,
  X,
  Play,
  Ellipsis,
  Shuffle,
  ArrowUpDown,
  ListPlus,
  Music2,
  HardDrive,
  Clock3,
  ArrowRight,
  LoaderCircle,
  SquarePlay,
  Menu,
  Languages,
} from 'lucide-react'
import Player, { type PlayerLayout } from './Player'
import Requests, {
  RequestActions,
  RequestAttribution,
  requestLists,
  type RequestHistory,
} from './Requests'
import { LibraryCredits, MusicContext, MusicPage, MusicResults } from './MusicLibrary'
import { musicIndex } from './musicIndex'
import { invalidateSongDetails } from './songDetails'
import { fetchLibrary, forgetPeerPoll, idleRefreshMs, repairing, type LibrarySnapshot } from './libraryPoll'
import { artists, pageRoute, playlistRoute, resolveModal, urlFor } from './navigation'
import { PlaylistContext, usePlaylistStore } from './usePlaylists'
import { PlaylistDialog, PlaylistLinks, PlaylistPage } from './PlaylistLibrary'
import { readPlayback } from './playbackResume'
import { useNavigation } from './useNavigation'
import type { PlayerSetup } from './players'
import { useCoverTheme } from './CoverTheme'
import { Preparation, estimate, queueStatus } from './Preparation'
import {
  api,
  send,
  runtime,
  getStore,
  saveStore,
  match,
  matchesVideo,
  canRetrySource,
  asSong,
  type Page,
  type Modal,
} from './api'
import type { Song, SearchResult } from './types'
import { Byline, rememberPopularity, searchOrder, SearchSort } from './Popularity'
import Dialogs from './Dialogs'
import {
  acceptsLink,
  canAcquire,
  catalogImageCors,
  catalogSearch,
  configureProvider,
  looksLikeLink,
  providerFromHealth,
  supportsCatalog,
  type Provider,
} from './provider'
import Queue from './Queue'
import { useUpNext, type Action } from './useUpNext'
import { useParty } from './useParty'
import PartyControls from './PartyControls'
import { TvApproval } from './TvPairing'
import { reasonLabels, repairTitles, type Repair } from './Feedback'
import { Exit, pop } from './motion'
// Keep the motion layer last so it can refine every component's rules.
import './motion.css'

const tabs = [
  ['Home', House],
  ['Explore', Compass],
  ['Requests', Inbox],
  ['Songs', Library],
  ['Artists', Users],
  ['Albums', Disc3],
  ['Liked songs', Heart],
  ['Recently played', History],
] as const
type ImportPreset = Pick<Song, 'artist' | 'title'> & { album?: string }

function LanguagePicker() {
  const { language, preference } = useLanguageSettings()
  return (
    <label className="navBtn languagePicker">
      <Languages aria-hidden="true" />
      <span>
        {t('App language')}
        {preference === 'auto' && <span aria-hidden="true"> · {language.toUpperCase()}</span>}
      </span>
      <select value={preference} onChange={(e) => setLanguagePreference(e.target.value)}>
        <option value="auto" title={t('Use browser language')}>
          {t('Automatic')}
        </option>
        {Object.entries(languages).map(([code, name]) => (
          <option key={code} value={code} lang={code}>{name}</option>
        ))}
      </select>
    </label>
  )
}

export function Cover({ item }: { item: { title: string; cover: string | null } }) {
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [item.cover])
  return item.cover && !failed ? (
    <img
      className="art"
      src={item.cover}
      loading="lazy"
      crossOrigin={catalogImageCors(item.cover)}
      alt=""
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  ) : (
    <span className="art fallback">
      <Music2 size={26} />
    </span>
  )
}
function Shelf({
  title,
  action,
  children,
}: {
  title: string
  action: () => void
  children: ReactNode
}) {
  const row = useRef<HTMLDivElement>(null)
  const move = (d: number) => {
    const a = row.current!
    const max = a.scrollWidth - a.clientWidth
    a.scrollTo({
      left:
        d === 1
          ? a.scrollLeft >= max - 2
            ? 0
            : a.scrollLeft + a.clientWidth * 0.8
          : a.scrollLeft < 2
            ? max
            : a.scrollLeft - a.clientWidth * 0.8,
      behavior: 'smooth',
    })
  }
  return (
    <section className="shelf">
      <div className="between">
        <button className="titleLink" onClick={action}>
          {title}
          <ChevronRight />
        </button>
        <div className="flex">
          <button
            aria-label={t('Scroll {title} left', { title })}
            className="circle"
            onClick={() => move(-1)}
          >
            <ChevronLeft />
          </button>
          <button
            aria-label={t('Scroll {title} right', { title })}
            className="circle"
            onClick={() => move(1)}
          >
            <ChevronRight />
          </button>
        </div>
      </div>
      <div className="shelfRow" ref={row}>
        {children}
      </div>
    </section>
  )
}
function Empty({
  icon: Icon = Music2,
  title,
  children,
}: {
  icon?: typeof Music2
  title: string
  children?: ReactNode
}) {
  return (
    <div className="empty">
      <Icon size={34} />
      <h3>{title}</h3>
      {children}
    </div>
  )
}
// Alternative layouts can mount individual controls with the same library actions.
export type LibraryLayout = (parts: {
  route: ReturnType<typeof useNavigation>['route']
  content: () => ReactNode
  search: ReactNode
  spotlight: () => ReactNode
  dialog: ReactNode
  toast: string
  playToken: number
  player: (layout?: PlayerLayout) => ReactNode
  local: Song[]
  songs: Song[]
  row: (song: Song, job?: Repair) => ReactNode
  requestRow: (song: Song) => ReactNode
  repairs: Repair[]
  play: (song: Song) => void
}) => ReactNode

function App({layout}: {layout?: LibraryLayout}) {
  const language = useLanguage()
  const [catalog, setCatalog] = useState<Provider>({ mode: 'disabled' })
  const [hosted, setHosted] = useState(false)
  const [musicBrainz, setMusicBrainz] = useState(false)
  const localOnly = catalog.mode === 'disabled'
  const music = supportsCatalog('search', 'music')
  const videos = supportsCatalog('search', 'video')
  const charts = supportsCatalog('charts', 'music')
  const links = supportsCatalog('resolve')
  const explore = music || videos || charts
  const chartKey = JSON.stringify(catalog, (key, value) => key === 'recordings' ? undefined : value)
  const [playlistSupport, setPlaylistSupport] = useState(false)
  const library = usePlaylistStore(playlistSupport)
  const [songs, setSongs] = useState<Song[]>([]),
    [loaded, setLoaded] = useState(false),
    [offline, setOffline] = useState(false)
  const { route, navigate } = useNavigation()
  const { page, q, genre, scope, sort } = route
  const modal = useMemo(() => resolveModal(route, songs), [route, songs])
  const [importPreset, setImportPreset] = useState<ImportPreset>()
  const [drawer, setDrawer] = useState(false)
  const [token, setToken] = useState(0),
    [playing, setPlaying] = useState(false)
  const [assignments, setAssignments] = useState<PlayerSetup>()
  const [resume] = useState(readPlayback)
  const localQueue = useUpNext(songs, refresh)
  const [current, setCurrent] = useState<string>(() => resume?.id ?? getStore('current', '')),
    [history, setHistory] = useState<string[] | null>(() => getStore('history', null)),
    [historyIndex, setHistoryIndex] = useState<number | null>(() => getStore('historyIndex', null))
  const started = useRef<string | null | undefined>(undefined)
  if (started.current === undefined)
    started.current = resume?.played ? resume.id : getStore('started', null)
  const [astra, setAstra] = useState(false)
  const [notification, setNotification] = useState<MessageKey | (() => string)>()
  const toast = typeof notification === 'function' ? notification() : notification ? t(notification) : ''
  const [hero, setHero] = useState(0)
  const [requestHistory, setRequestHistory] = useState<RequestHistory>({ songs: [], repairs: [] })
  const { repairs, requesters } = requestHistory
  const requestedBy = (song: Song) => requesters && (requesters[song.id] ?? [])
  const [repairPlay, setRepairPlay] = useState(0)
  const [elapsed, setElapsed] = useState(0)
  const [lookup, setLookup] = useState<{
    query: string
    videoSearch: boolean
    catalog: Provider
    rows: SearchResult[]
  }>()
  const [searchState, setSearchState] = useState(''),
    [suggested, setSuggested] = useState<SearchResult[]>([])
  const [narrow, setNarrow] = useState(window.innerWidth < 641)
  useEffect(() => {
    const onSize = () => setNarrow(window.innerWidth < 641)
    window.addEventListener('resize', onSize)
    return () => window.removeEventListener('resize', onSize)
  }, [])
  const [finding, setFinding] = useState(true)
  const [prioritizing, setPrioritizing] = useState('')
  const [reload, setReload] = useState(0),
    [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set())
  const pending = useRef(new Set<string>())
  const requestTail = useRef(Promise.resolve())
  const input = useRef<HTMLInputElement>(null),
    notice = useRef<number>(0),
    fetchNo = useRef(0)
  // Keep the source message until the toast expires so a live language change
  // can also update a pending notification.
  const notify = (message: MessageKey | (() => string)) => {
    clearTimeout(notice.current)
    setNotification(() => message)
    notice.current = window.setTimeout(() => setNotification(undefined), 3600)
  }
  const party = useParty(localQueue.snapshot, (song) => showSong(song, true), notify)
  const { room, tvStage } = party
  const sponsored = room?.isHost === false && !!account()
  const queue = room?.queue ?? localQueue.queue
  const snapshot = () => room?.queue ?? localQueue.snapshot()
  const lastLibrary = useRef<LibrarySnapshot | undefined>(undefined)
  const receivedAt = useRef(0)
  const refreshing = useRef(false)
  // Keep the server revision intact. Personal replies that arrive during an
  // older poll override only that poll's display, until the next live read.
  const duringPoll = useRef(new Map<string, Partial<Song>>())
  function personal(id: string, patch: Partial<Song>) {
    if (!lastLibrary.current?.items.some((item) => item.id === id)) return refresh()
    forgetPeerPoll()
    invalidateSongDetails(id)
    if (refreshing.current) {
      const updates = duringPoll.current
      updates.set(id, { ...updates.get(id), ...patch })
    }
    setSongs((items) => items.map((item) => item.id === id ? { ...item, ...patch } : item))
  }
  function refresh() {
    return refreshLibrary()
  }
  async function refreshLibrary(previous?: LibrarySnapshot) {
    const i = ++fetchNo.current
    duringPoll.current.clear()
    const before = localQueue.snapshot()
    refreshing.current = true
    try {
      const result = await fetchLibrary(previous)
      if (i === fetchNo.current) {
        const { items, health, overview } = result
        localQueue.restore(before, items, health.queuePriority === true)
        if (health !== previous?.health) {
          setPlaylistSupport(health.playlists === true)
          setHosted(health.hosted === true)
          setMusicBrainz(health.musicBrainz === true)
          setCatalog(configureProvider(providerFromHealth(health)))
          setAstra(!health.offline && health.astra !== false)
        }
        lastLibrary.current = result
        receivedAt.current = performance.now()
        const updates = duringPoll.current
        setSongs(updates.size ? items.map((s) => updates.has(s.id) ? { ...s, ...updates.get(s.id) } : s) : items)
        setRequestHistory(overview)
        setOffline(false)
        setLoaded(true)
      }
    } catch {
      if (i === fetchNo.current) {
        lastLibrary.current = undefined
        localQueue.disconnect()
        setOffline(true)
      }
    } finally {
      if (i === fetchNo.current) refreshing.current = false
    }
  }
  useEffect(() => {
    function update(event: Event) {
      const { id, listenedMs } = (event as CustomEvent<{ id: string; listenedMs: number }>).detail
      setSongs((items) =>
        items.map((s) =>
          s.id === id && listenedMs > (s.listenedMs ?? 0) ? { ...s, listenedMs } : s,
        ),
      )
    }
    window.addEventListener('pjevo:listening', update)
    return () => window.removeEventListener('pjevo:listening', update)
  }, [])
  const ready = songs.filter((s) => s.status === 'ready'),
    requests = songs.filter((s) => s.status !== 'ready')
  const linked = route.sing ? ready.find((s) => s.id === route.sing) : undefined
  const active = party.restoring ? null : room
    ? ready.find((s) => s.id === room.track.song) ?? null
    : linked ?? ready.find((s) => s.id === current) ?? ready[0] ?? null
  const presenting = tvStage.presenting && !layout
  const expanded = presenting || (!!route.sing && !!active && (!!room || !!linked))
  useEffect(() => {
    if (!room) return
    if ((room.track.song && !active) || queue.some((id) => !songs.some((s) => s.id === id)))
      void refresh()
  }, [room?.code, room?.track.generation, room?.queueRevision])
  useEffect(() => {
    if (presenting && active && (route.sing !== active.id || route.dialog || route.queue))
      navigate({ ...route, sing: active.id, dialog: undefined, queue: undefined }, 'replace')
    else if (room && active && route.sing && route.sing !== active.id)
      navigate({ ...route, sing: active.id }, 'replace')
  }, [room?.code, route, active?.id, presenting, navigate])
  const panel = route.panel ?? (window.innerWidth > 875 ? 'mixer' : 'closed')
  const dock =
    !route.queue && panel !== 'closed' && (expanded || route.panel === 'devices') ? panel : null
  useEffect(() => {
    if (!room && active && current !== active.id) setCurrent(active.id)
  }, [active?.id, current, room?.code])
  useEffect(() => {
    if (!loaded || party.restoring) return
    if ((route.sing && !linked && !room) || (route.dialog && !modal)) {
      // The cancellation confirmation can still be closing when its song disappears.
      if (route.dialog?.type !== 'cancel') notify('This song is unavailable in your library')
      navigate(
        { ...route, sing: undefined, panel: undefined, dialog: undefined, queue: undefined },
        'replace',
      )
    }
  }, [route, linked, loaded, modal, navigate, party.restoring])
  const playlistName = library.playlists.find((p) => p.id === route.playlist)?.name
  const index = useMemo(() => musicIndex(songs, language), [songs, language])
  const collectionName = index.collection(page, route.collection)?.name
  useEffect(() => {
    setDrawer(false)
  }, [route])
  useEffect(() => {
    const title = linked?.title || (q ? t('Search') : (playlistName ?? collectionName ?? t(page)))
    document.title = (route.queue ? t('Queue') + ' · ' : '') + title + ' · Pjevo'
  }, [route, linked?.title, playlistName, collectionName, language])
  const byId = (id: string) => ready.find((s) => s.id === id)
  const queuedSongs = queue
    .map((id) => songs.find((s) => s.id === id))
    .filter((s): s is Song => !!s && s.status !== 'requested')
  const upcoming = queuedSongs.map((s) => s.id)
  const activeSong = useRef(active)
  activeSong.current = active
  function updateQueue(ids: string[], action: Action, id?: string) {
    if (room) party.change(ids, action, id)
    else localQueue.change(ids, action, id, activeSong.current?.id)
  }
  const playable = queuedSongs.find((s) => s.status === 'ready')
  const playWindow = (song: Song) => {
    const place = upcoming.indexOf(song.id)
    if (!playing || !active || place < 0) return undefined
    return (
      Math.max(0, active.duration - elapsed) +
      remainingHistoryTime +
      queuedSongs
        .slice(0, place)
        .reduce((total, prior) => total + (prior.status === 'ready' ? prior.duration : 0), 0)
    )
  }
  const preparing = new Set(requests.filter((s) => s.status === 'processing').map((s) => s.id))
  const previousPreparations = useRef(new Set<string>())
  useEffect(() => {
    const finished = ready.find((s) => previousPreparations.current.has(s.id))
    if (finished) notify(() => t('{title} is ready to sing', { title: finished.title }))
    // Show refunds as soon as the failure appears, once per batch of failed songs.
    if (
      metered() &&
      requests.some((s) => s.status === 'failed' && previousPreparations.current.has(s.id))
    )
      void refreshBalance()
    previousPreparations.current = preparing
  }, [songs])
  function queueRequest(s: Song) {
    if (s.status !== 'processing' || !s.externalId) return
    const ids = snapshot()
    if (!ids.includes(s.id)) updateQueue([...ids, s.id], 'request', s.id)
  }
  const lists = useMemo(() => requestLists(songs, requestHistory), [songs, requestHistory])
  const pendingCount = lists.active.length
  const processing = requests.some((s) => s.status === 'processing') || repairing(repairs)
  const showTransfer =
    (page === 'Requests' || /^https?:/.test(q)) &&
    requests.some((s) => s.status === 'processing' && !s.retry && s.stage === 'Retrieving audio')
  const [hidden, setHidden] = useState(document.hidden)
  useEffect(() => {
    const changed = () => setHidden(document.hidden)
    document.addEventListener('visibilitychange', changed)
    return () => document.removeEventListener('visibilitychange', changed)
  }, [])
  // Keep the play queue current for background audio and parties. Other
  // hidden tabs only need to detect completion and refunds, then can sleep.
  const background = hosted && !!account() && hidden && !playing && !room
  const refreshMs = background ? (processing ? idleRefreshMs : 0)
    : showTransfer ? 450 : processing ? 1200 : idleRefreshMs
  useEffect(() => {
    if (!refreshMs) return
    // Don't let a slower response get overtaken by an endless stream of polls.
    let stopped = false
    let timer: number
    async function poll() {
      if (!refreshing.current) await refreshLibrary(lastLibrary.current)
      if (!stopped) timer = window.setTimeout(poll, refreshMs)
    }
    // A speed change normally follows a successful poll. Avoid immediately
    // fetching the same library again. Resume promptly on foregrounding.
    if (lastLibrary.current?.health.hosted && lastLibrary.current.owner)
      timer = window.setTimeout(poll, Math.max(0, receivedAt.current + refreshMs - performance.now()))
    else void poll()
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [refreshMs])
  useEffect(() => {
    if (loaded && !room && !party.restoring) saveStore('current', active?.id)
  }, [active?.id, loaded, room?.code, party.restoring])
  const term = q.trim(),
    isLink = looksLikeLink(term),
    searching = !!term && !isLink
  // TVs without native image lazy loading otherwise request every cover
  // behind the pairing dialog, competing with the QR code and stage audio.
  const deferHome = !layout && page === 'Home' && !term &&
    (party.tvLaunch || party.takingStage || presenting)
  const validLink = isLink && acceptsLink(term)
  const videoSearch = videos && (!music || (searching && scope === 'Videos'))
  const searchLibrary = (!music && !videos) || scope === 'Library'
  const query =
    validLink || (searching && !searchLibrary)
      ? term
      : !term && page === 'Explore' && (music || videos)
        ? genre
        : ''
  const results =
    lookup?.query === query && lookup.videoSearch === videoSearch && lookup.catalog === catalog
      ? lookup.rows
      : []
  const resolved = validLink ? results[0] : undefined
  const knownLink = resolved && songs.find((s) => matchesVideo(s, resolved.externalId))
  const recent = ready.filter((s) => s.playedAt).sort((a, b) => b.playedAt! - a.playedAt!)
  // On first use, recover the last known play of each song. From here on
  // preserve every turn in this browser, including repeat performances.
  // Render the initial history immediately so the queue can scroll to the current song.
  const playedIds =
    history ??
    recent
      .filter((s) => s.id !== active?.id)
      .reverse()
      .map((s) => s.id)
  useEffect(() => {
    if (!loaded || room || party.restoring || history !== null) return
    setHistory(playedIds)
    if (active?.playedAt) {
      started.current = active.id
      saveStore('started', active.id)
    }
  }, [loaded, history, songs, room?.code, party.restoring])
  useEffect(() => {
    if (history) saveStore('history', history)
  }, [history])
  const readyById = new Map(ready.map((s) => [s.id, s]))
  const past = (room ? party.past : playedIds).map((id) => readyById.get(id)).filter((s): s is Song => !!s)
  // Identify a performance by its position, since one recording can appear
  // many times. A deleted recording must not shift the saved selection.
  const pastIndex =
    !room && historyIndex !== null && active && playedIds[historyIndex] === active.id
      ? playedIds.slice(0, historyIndex).filter((id) => readyById.has(id)).length
      : undefined
  const remainingHistoryTime =
    pastIndex === undefined
      ? 0
      : past.slice(pastIndex + 1).reduce((total, song) => total + song.duration, 0)
  useEffect(() => {
    if (!loaded || room || party.restoring) return
    if (pastIndex === undefined && historyIndex !== null) setHistoryIndex(null)
    saveStore('historyIndex', pastIndex === undefined ? null : historyIndex)
  }, [loaded, pastIndex, historyIndex, room?.code, party.restoring])
  const heroList = ready.slice(0, 4)
  const feature = heroList[hero % heroList.length]
  const filtered = searching
    ? searchOrder(
        ready.filter((s) => match(s, term)),
        route.order,
      )
    : []
  useEffect(() => {
    setLookup(undefined)
    setSearchState('')
    if (!query) return
    const c = new AbortController()
    setSearchState('Searching…')
    const id = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: query })
        if (videoSearch && !isLink) params.set('source', 'video')
        const r = await catalogSearch(params, c.signal)
        if (!c.signal.aborted) {
          rememberPopularity(r)
          setLookup({ query, videoSearch, catalog, rows: r })
          setSearchState(
            r.length
              ? ''
              : videoSearch
                ? 'No matching videos'
                : 'No matching songs',
          )
        }
      } catch (e) {
        if (!c.signal.aborted)
          setSearchState(
            isLink ? (e as Error).message : 'Search is unavailable. Try again later.',
          )
      }
    }, 380)
    return () => {
      clearTimeout(id)
      c.abort()
    }
  }, [query, videoSearch, reload, catalog])
  useEffect(() => {
    setSuggested([])
    setFinding(false)
  }, [catalog])
  useEffect(() => {
    if (deferHome || !charts || suggested.length || (page !== 'Home' && page !== 'Explore') || term || genre)
      return
    const c = new AbortController()
    const cached = getStore<{ key: string; list: SearchResult[]; at: number } | null>('chart-v4', null)
    if (cached?.key === chartKey && cached.list?.length && Date.now() - cached.at < 86400000) {
      setSuggested(cached.list)
      return
    }
    setFinding(true)
    catalogSearch(new URLSearchParams({ q: '__pjevo_global_top__' }), c.signal)
      .then((list) => {
        if (!list.length || c.signal.aborted) return
        rememberPopularity(list)
        setFinding(false)
        setSuggested(list)
        saveStore('chart-v4', { key: chartKey, list, at: Date.now() })
      })
      .catch(() => {})
      .finally(() => {
        if (!c.signal.aborted) setFinding(false)
      })
    return () => c.abort()
  }, [deferHome, page, term, genre, reload, charts, chartKey, suggested.length])
  function go(dest: Page) {
    setDrawer(false)
    navigate({ ...pageRoute(dest), sort }, 'push', true)
  }
  function search(value: string) {
    navigate(
      {
        ...route,
        q: value,
        scope: value ? scope : 'All',
        order: value ? route.order : undefined,
      },
      value ? (q ? 'replace' : 'push') : 'close',
      true,
    )
  }
  function open(m: Modal, preset?: ImportPreset) {
    setImportPreset(preset)
    setDrawer(false)
    if (m.type === 'queue') {
      navigate({ ...route, dialog: undefined, queue: { tab: 'up', text: '', local: false } })
    } else {
      navigate({
        ...route,
        queue: undefined,
        dialog: { type: m.type, id: 'song' in m ? m.song?.id : undefined },
      })
    }
  }
  function close() {
    navigate({ ...route, dialog: undefined, queue: undefined }, 'close')
  }
  function expand(show: boolean) {
    if (!active) return
    navigate(
      {
        ...route,
        sing: show ? active.id : undefined,
        panel: undefined,
        queue: undefined,
        dialog: undefined,
      },
      show ? 'push' : 'close',
    )
  }
  function showSong(id: string, show: boolean) {
    if (!show && !expanded) return
    navigate(
      {
        ...route,
        sing: show ? id : undefined,
        dialog: undefined,
        panel: route.panel === 'editor' ? 'mixer' : route.panel,
      },
      expanded || route.dialog ? 'replace' : 'push',
    )
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (modal || expanded) return
      if (e.key === 'Escape') {
        setDrawer(false)
        if (q) search('')
        input.current?.blur()
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        input.current?.focus()
        input.current?.select()
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [route, modal, expanded])
  function startSong(s: Song, show: boolean, ids: string[], turn: number | null) {
    if (party.restoring) return
    if (room) {
      party.change(ids, 'play', s.id)
      showSong(s.id, show)
      return
    }
    setHistoryIndex(turn)
    started.current = null
    saveStore('started', null)
    updateQueue(ids, 'play', s.id)
    setCurrent(s.id)
    setToken((v) => v + 1)
    showSong(s.id, show)
    setNotification(undefined)
  }
  function play(s: Song, show = true, replay = false, order = snapshot()) {
    // The party server checks the starter's balance, even for a guest TV
    // with an empty wallet or an independent performance on another device.
    if (!room && !readyToPlay()) return
    if (
      !room &&
      pastIndex === undefined &&
      active &&
      (replay || active.id !== s.id) &&
      started.current === active.id
    )
      setHistory((h) => [...(h ?? []), active.id])
    startSong(s, show, replay ? order : order.filter((id) => id !== s.id), null)
  }
  function playPast(s: Song, turn: number) {
    if (!room && !readyToPlay()) return
    if (past[turn]?.id !== s.id) return
    if (room) return startSong(s, expanded, snapshot(), null)
    // Keep the entire sequence in place. Only the first jump needs to
    // remember the performance we were on at the end of the list.
    const ids = past.map((song) => song.id)
    if (pastIndex === undefined && active && started.current === active.id) ids.push(active.id)
    setHistory(ids)
    startSong(s, expanded, snapshot(), turn)
  }
  function tryFix(song: Song) {
    // Explicitly starting a repaired song must also pick up replaced audio
    // if this is the same song that's already playing from memory.
    setRepairPlay((n) => n + 1)
    play(song, true, true)
  }
  function next() {
    if (!ready.length) return
    if (!room && pastIndex !== undefined && pastIndex + 1 < past.length)
      return playPast(past[pastIndex + 1], pastIndex + 1)
    const song = playable ?? ready[(ready.indexOf(active!) + 1) % ready.length]
    play(song, expanded)
  }
  function prev() {
    if (!room && !readyToPlay()) return
    if (!active) return
    if (!room && pastIndex !== undefined) {
      const turn = Math.max(0, pastIndex - 1)
      return playPast(past[turn], turn)
    }
    const s = past.at(-1) ?? ready[(ready.indexOf(active) - 1 + ready.length) % ready.length]
    if (!room) setHistory(past.slice(0, -1).map((song) => song.id))
    startSong(s, expanded, [active.id, ...snapshot().filter((i) => i !== active.id)], null)
  }
  function enqueue(s: Song) {
    const ids = snapshot()
    if (ids.includes(s.id)) {
      notify('Already in the queue')
      return
    }
    updateQueue([...ids, s.id], 'add', s.id)
    notify(() => t('{title} added to queue', { title: s.title }))
  }
  function appendPlaylist(ids: string[]) {
    const current = snapshot()
    const extra = ids.filter((id) => !current.includes(id))
    if (!extra.length) return
    if (current.length + extra.length > 1000)
      return notify('Make room in Up next before adding more songs.')
    updateQueue([...current, ...extra], 'add', extra.at(-1))
    notify(() => plural(extra.length, 'Added {count} song to the queue', 'Added {count} songs to the queue'))
  }
  async function like(s: Song) {
    try {
      const session = account()?.session
      const result = await send<Song>('songs/' + s.id, { liked: !s.liked }, 'PATCH')
      if (session !== account()?.session) return
      if (result.id === s.id && typeof result.liked === 'boolean') personal(s.id, { liked: result.liked })
      else await refresh()
    } catch (e) {
      notify(() => tIfKnown((e as Error).message))
    }
  }
  function played(id: string) {
    if (room && room.main !== party.self) return
    if (!room) {
      started.current = id
      saveStore('started', id)
    }
    const session = account()?.session
    send<Song>('songs/' + id + '/played')
      .then((result) => {
        if (session !== account()?.session) return
        if (result.id !== id || !Number.isSafeInteger(result.plays) || result.playedAt === undefined)
          return refresh()
        personal(id, { plays: result.plays, playedAt: result.playedAt })
      })
      .catch(() => {})
  }
  async function request(r: SearchResult, acquire = true, fromQueue = false, audio?: File) {
    const id = r.externalId
    if (pending.current.has(id)) return
    const existing = songs.find((s) => matchesVideo(s, id))
    if (existing?.status === 'ready') {
      fromQueue ? enqueue(existing) : play(existing)
      return
    }
    if (existing?.status === 'processing') {
      enqueue(existing)
      return
    }
    if (sponsored) {
      const message = 'Ask the host to prepare new songs for the party.'
      if (fromQueue) return message
      return notify(message)
    }
    // A discovery provider supplies metadata only. Selecting or cancelling a
    // file creates no pending row and consumes no credits until import succeeds.
    let upload: FormData | undefined
    const retrySource = canRetrySource(existing)
    const target = existing ?? r
    const retrieve = canAcquire(target.externalId, target.catalogSource)
    if ((!retrieve || audio) && !retrySource) {
      if (!audio) {
        const picker = document.createElement('input')
        picker.type = 'file'
        picker.accept = 'audio/*,.webm,.m4a,.mp4'
        picker.onchange = () => {
          const selected = picker.files?.[0]
          if (selected) void request(r, false, fromQueue, selected)
        }
        picker.click()
        return
      }
      if (!audio.size || audio.size > 150 * 1024 * 1024) {
        notify('Choose an audio file up to 150 MB')
        return
      }
      upload = new FormData()
      upload.set('file', audio)
      if (existing) upload.set('requestId', existing.id)
      else {
        upload.set('catalogId', id)
        if (r.catalogSource) upload.set('catalogSource', r.catalogSource)
      }
      upload.set('title', r.title)
      upload.set('artist', r.artist)
      if (r.album) upload.set('album', r.album)
      if (r.artists?.length) upload.set('artists', JSON.stringify(r.artists))
    }
    pending.current.add(id)
    setBusy(new Set(pending.current))
    // Submit immediately, even when another request is in flight. Only the
    // short local queue updates must wait for preceding responses.
    const response = upload
      ? api<Song>('import', { method: 'POST', body: upload })
      : existing
        ? send<Song>('songs/' + existing.id + '/retry', { acquire: retrieve && !retrySource })
        : send<Song>('requests', { ...asSong(r), acquire })
    const commit = Promise.allSettled([requestTail.current, response]).then(([, result]) => {
      if (result.status === 'rejected') throw result.reason
      const saved = result.value
      setSongs((list) => {
        if (!list.some((s) => s.id === saved.id)) return [saved, ...list]
        return list.map((s) =>
          s.id === saved.id && (s.status === 'requested' || s.status === 'failed') ? saved : s,
        )
      })
      if (saved.status === 'ready') enqueue(saved)
      else if (saved.status === 'processing') {
        queueRequest(saved)
        notify(() => t('{title} added to the play queue', { title: saved.title }))
      } else
        notify(
          saved.status === 'requested'
            ? 'Saved for later'
            : () => t('Could not prepare {title}', { title: saved.title }),
        )
      void refresh()
    })
    requestTail.current = commit
    try {
      await commit
    } catch (e) {
      const problem = e instanceof Error ? e.message : 'Could not request this song.'
      notify(() => tIfKnown(problem))
      if (fromQueue) return problem
    } finally {
      pending.current.delete(id)
      setBusy(new Set(pending.current))
    }
  }
  function isPlaying(song?: Song) {
    return playing && !!song && song.id === active?.id
  }
  function songTitle(title: string, on: boolean) {
    return (
      <strong>
        {on && <AudioLines aria-hidden="true" size={16} />}
        {title}
      </strong>
    )
  }
  function art(s: Song) {
    const on = isPlaying(s)
    return (
      <div className="record" key={s.id} aria-current={on || undefined}>
        <button className="music-play" onClick={() => play(s)} aria-label={t('Sing {title}', { title: s.title })}>
          <div className="tileArt">
            <Cover item={s} />
            <div className="tilePlay">
              <Play fill="currentColor" />
            </div>
            <span className="duration">{runtime(s.duration)}</span>
          </div>
          {songTitle(s.title, on)}
        </button>
        <Byline track={s} credits={<LibraryCredits song={s} artistsOnly />} />
      </div>
    )
  }
  function row(s: Song, job?: Repair) {
    const on = isPlaying(s)
    const canPlay = s.status === 'ready'
    const canSave = canPlay || s.status === 'processing'
    const details = () => open({ type: 'details', song: s })
    return (
      <div
        className={'songRow' + (job ? ' repairEntry' : '')}
        key={s.id}
        aria-current={on || undefined}
      >
        <div className="grow rowTitle music-playable">
          <div className="thumb">
            <Cover item={s} />
            {canPlay && <Play className="hov" fill="white" />}
          </div>
          <div className="info">
            <button className="music-play" onClick={() => (canPlay ? play(s) : details())}>
              {songTitle(s.title, on)}
            </button>
            <Byline
              track={s}
              credits={<LibraryCredits song={s} artistsOnly={page === 'Albums' && !!route.collection && !searching} />}
              status={canPlay ? undefined : queueStatus(s)}
              listenedMs={searching ? s.listenedMs : undefined}
            />
            {page === 'Requests' && <RequestAttribution people={requestedBy(s)} repair={job} />}
          </div>
        </div>
        {job ? (
          <div className="repairInfo">
            <b className={'repairState ' + job.status}>
              <Wrench size={14} />
              {job.status === 'processing' ? t('Repair in progress') : t(repairTitles[job.status])}
            </b>
            <small>{job.reasons.map((key) => reasonLabels[key] ? t(reasonLabels[key]) : key).join(' · ')}</small>
          </div>
        ) : canPlay && !s.instrumental && (!s.hasLyrics || s.lyricsDraft) ? (
          <span className="songMeta quiet">{s.hasLyrics ? t('Draft lyrics') : t('No lyrics')}</span>
        ) : null}
        {job?.status === 'applied' ? (
          <button
            className="btn compact primary repairAction"
            aria-label={t('Try fixed song {title}', { title: s.title })}
            onClick={() => tryFix(s)}
          >
            <Play fill="currentColor" />
            {t('Try fix')}
          </button>
        ) : (
          job && (
            <button className="btn compact repairAction" onClick={details}>
              {t('View')}
            </button>
          )
        )}
        {playlistSupport && canSave && !job && (
          <button
            className="icon"
            title={t('Save to playlist')}
            aria-label={t('Save to playlist · {title}', { title: s.title })}
            onClick={() => open({ type: 'playlists', song: s })}
          >
            {library.savedIds.has(s.id) ? <BookmarkCheck /> : <BookmarkPlus />}
          </button>
        )}
        <button
          aria-label={s.liked ? t('Unlike {title}', { title: s.title }) : t('Like {title}', { title: s.title })}
          className={'icon heart ' + (s.liked ? 'lime' : '')}
          onClick={(event) => {
            pop(event)
            void like(s)
          }}
        >
          <Heart fill={s.liked ? 'currentColor' : 'none'} />
        </button>
        <button
          className="icon"
          title={t('Add to queue')}
          aria-label={t('Queue {title}', { title: s.title })}
          disabled={!canSave}
          onClick={(event) => {
            pop(event)
            enqueue(s)
          }}
        >
          <ListPlus />
        </button>
        <span className="time">{runtime(s.duration)}</span>
        {(!job || job.status === 'applied') && (
          <button aria-label={t('More for {title}', { title: s.title })} className="icon" onClick={details}>
            <Ellipsis />
          </button>
        )}
      </div>
    )
  }
  function online(r: SearchResult) {
    const found = songs.find((s) => matchesVideo(s, r.externalId))
    const on = isPlaying(found)
    const submitting = busy.has(r.externalId)
    const target = found ?? r
    const attach = !canAcquire(target.externalId, target.catalogSource) &&
      !canRetrySource(found) &&
      found?.status !== 'ready' && found?.status !== 'processing'
    const canJoin = found?.status === 'processing' && !upcoming.includes(found.id)
    return (
      <div
        className="songRow"
        data-video-id={r.externalId}
        key={r.externalId}
        aria-current={on || undefined}
      >
        <div className="rowTitle grow">
          <div className="thumb">
            <Cover item={r} />
          </div>
          <div className="info">
            {songTitle(r.title, on)}
            <Byline
              track={r}
              instrumental={found?.instrumental}
              credits={<LibraryCredits song={found?.status === 'ready' ? found : r} />}
              listenedMs={searching ? found?.listenedMs : undefined}
              status={found?.status === 'processing' ? estimate(found) : undefined}
            />
          </div>
        </div>
        <span className="time">{runtime(r.duration)}</span>
        <button
          className={'btn compact' + (isLink && !found ? ' primary' : '')}
          title={
            attach ? t('Choose audio you own or can process') : found
              ? found.retry
                ? estimate(found)
                : undefined
              : r.catalogSource === 'video'
                ? t('Download audio only and prepare this recording locally')
                : t('Download and prepare this recording locally')
          }
          disabled={submitting || !loaded || (!canJoin && found?.status === 'processing')}
          aria-busy={submitting}
          onClick={() => request(r)}
        >
          {submitting ? (
            <LoaderCircle className="spin" />
          ) : attach ? (
            <FolderUp />
          ) : canJoin ? (
            <ListPlus />
          ) : found?.retry ? (
            <Clock3 />
          ) : found && found.status !== 'failed' ? (
            <CircleCheck />
          ) : (
            <Plus />
          )}
          <span aria-live="polite">
            {submitting
              ? attach ? t('Uploading…') : t('Requesting…')
              : found?.status === 'ready'
                ? t('Sing')
                : canJoin
                  ? t('Add to queue')
                  : found?.status === 'processing'
                    ? found.retry
                      ? t('Waiting')
                      : t('Processing')
                    : attach
                      ? t('Attach audio')
                      : found?.status === 'failed'
                        ? t('Retry')
                        : found
                          ? t('Retrieve')
                          : t('Request')}
            {!submitting &&
              !canJoin &&
              found?.status !== 'processing' &&
              found?.status !== 'ready' &&
              !sponsored && price('')}
          </span>
        </button>
      </div>
    )
  }
  function resultsList(list: SearchResult[]) {
    if (!query && finding && !list.length)
      return (
        <div className="empty">
          <LoaderCircle className="spin" />
          {t('Loading the global chart…')}
        </div>
      )
    return list.length ? (
      <div className="results">{list.map(online)}</div>
    ) : (
      <div className="empty">
        {searchState === 'Searching…' ? <LoaderCircle className="spin" /> : <SquarePlay />}
        <p>{searchState ? tIfKnown(searchState) : t('No suggestions available. Search by song or artist.')}</p>
        {searchState !== 'Searching…' && (
          <button className="btn" onClick={() => setReload((i) => i + 1)}>
            {t('Try again')}
          </button>
        )}
      </div>
    )
  }
  const local =
    page === 'Liked songs'
      ? ready.filter((s) => s.liked)
      : page === 'Recently played'
        ? recent
        : [...ready]
  if (sort === 'Title' && page !== 'Recently played')
    local.sort((a, b) => a.title.localeCompare(b.title, language))
  if (sort === 'Artist' && page !== 'Recently played')
    local.sort((a, b) => a.artist.localeCompare(b.artist, language))
  async function processNext(s: Song) {
    if (s.retry || !s.canPrioritize || prioritizing) return
    setPrioritizing(s.id)
    try {
      await send('songs/' + encodeURIComponent(s.id) + '/prioritize')
      notify(() => t('{title} is next for processing', { title: s.title }))
    } catch (error) {
      notify(
        error instanceof Error && 'status' in error
          ? () => tIfKnown(error.message)
          : 'Could not change processing order. Please try again.',
      )
    } finally {
      await refresh()
      setPrioritizing('')
    }
  }
  function requestRow(s: Song) {
    const showProgress = s.status === 'processing' || s.status === 'ready'
    const cancel = s.canCancel && (
      <button
        type="button"
        className={showProgress ? 'cancelRequest' : 'btn compact'}
        aria-label={t('Cancel request · {title}', { title: s.title })}
        onClick={() => open({ type: 'cancel', song: s })}
      >
        <X size={15} />
        {t('Cancel request')}
      </button>
    )
    return (
      <div key={s.id} className={'requestEntry' + (showProgress ? ' preparing' : '')}>
        <div className="between">
          <button className="rowTitle grow" onClick={() => open({ type: 'details', song: s })}>
            <div className="thumb">
              <Cover item={s} />
            </div>
            <div className="info">
              <strong>{s.title}</strong>
              <Byline track={s} />
              {s.requestedExternalId && <small>{t('Alternate recording')}</small>}
              <RequestAttribution people={requestedBy(s)} />
            </div>
          </button>
          <button
            className="icon"
            onClick={() => open({ type: 'details', song: s })}
            aria-label={t('Request details')}
          >
            <Ellipsis />
          </button>
        </div>
        {showProgress ? (
          <Preparation
            song={s}
            position={upcoming.indexOf(s.id) + 1}
            until={playWindow(s)}
            addToQueue={() => enqueue(s)}
            openQueue={() => open({ type: 'queue' })}
            prioritize={() => void processNext(s)}
            prioritizing={prioritizing}
            cancel={cancel}
          />
        ) : (
          <RequestActions song={s} cancel={cancel} open={open} />
        )}
        {showProgress && s.error && <p className="err">{tIfKnown(s.error)}</p>}
      </div>
    )
  }
  function spotlight() {
    return (
      <>
        {feature ? (
          <section className="spot">
            <div className="spotContent" key={feature.id}>
              <div className="eyebrow">
                <MicVocal size={17} />
                {t('Song spotlight')}
              </div>
              <h1>{feature.title}</h1>
              <div className="artist">
                <span className="truncate"><LibraryCredits song={feature} artistsOnly /></span>
                <i /> {runtime(feature.duration)}
              </div>
              <div className="flex actions">
                <button className="btn primary" onClick={() => play(feature)}>
                  <Play size={19} fill="currentColor" />
                  {t('Sing now')}
                </button>
                <button
                  className="btn glass"
                  aria-label={t('Add to queue')}
                  onClick={(event) => {
                    pop(event)
                    enqueue(feature)
                  }}
                >
                  <ListPlus />
                  {t('Add to queue')}
                </button>
              </div>
            </div>
            <div className="dots">
              {heroList.map((s, i) => (
                <button
                  key={s.id}
                  onClick={() => setHero(i)}
                  aria-label={t('Spotlight {title}', { title: s.title })}
                  className={s.id === feature.id ? 'shown' : ''}
                />
              ))}
            </div>
          </section>
        ) : (
          <Empty icon={MicVocal} title={t('Bring your first song')}>
            <p>{t('Import an audio file to create a karaoke mix on this device.')}</p>
            <button className="btn primary" onClick={() => open({ type: 'import' })}>
              {t('Import music')}
            </button>
          </Empty>
        )}
        {!!ready.length && (
          <Shelf title={t('Ready to sing')} action={() => go('Songs')}>
            {ready.map(art)}
          </Shelf>
        )}
      </>
    )
  }
  function content() {
    if (isLink) {
      if (knownLink)
        return (
          <>
            <h1>{knownLink.status === 'ready' ? t('In your library') : t('Your request')}</h1>
            {knownLink.status === 'ready' ? (
              <div className="linkResult">
                {online({
                  externalId: resolved.externalId,
                  catalogSource: resolved.catalogSource,
                  cover: knownLink.cover,
                  title: knownLink.title,
                  artist: knownLink.artist,
                  duration: knownLink.duration,
                })}
              </div>
            ) : (
              requestRow(knownLink)
            )}
          </>
        )
      if (!links)
        return (
          <Empty title={t('Search the library or import audio')} icon={HardDrive}>
            <button className="btn" onClick={() => open({ type: 'import' })}>
              <FolderUp /> {t('Import audio')}
            </button>
          </Empty>
        )
      if (!validLink)
        return (
          <Empty title={t('Paste a song or video link')} icon={SquarePlay}>
            <p>{t('Use an HTTPS link from a connected catalog.')}</p>
          </Empty>
        )
      return (
        <>
          <h1>{resolved?.catalogSource === 'video' ? t('Video audio') : t('Song from the catalog')}</h1>
          {resolved ? (
            <>
              <div className="linkResult">{online(resolved)}</div>
              {canAcquire(resolved.externalId, resolved.catalogSource) && (
                <>
                  <button
                    className="btn compact"
                    disabled={busy.has(resolved.externalId)}
                    onClick={() => request(resolved, false)}
                  >
                    {t('Save request only')}
                  </button>
                  {metered() && <p>{t('If this recording is queued or processing, your request costs 10 credits.')}</p>}
                </>
              )}
            </>
          ) : (
            resultsList([])
          )}
        </>
      )
    }
    if (searching)
      return (
        <>
          <h1>{t('Search results')}</h1>
          <div className="pills searchFilters">
            {(music || videos) &&
              (['All', 'Library', 'Music catalog', 'Videos'] as const).filter((a) =>
                (a !== 'Videos' || videos) && (a !== 'Music catalog' || music),
              ).map((a) => (
                <button
                  key={a}
                  aria-pressed={a === scope}
                  className={a === scope ? 'chosen' : ''}
                  onClick={() => navigate({ ...route, scope: a })}
                >
                  {t(a)}
                </button>
              ))}
            <SearchSort
              order={route.order}
              change={(order) => navigate({ ...route, order }, 'push', true)}
            />
          </div>
          {(searchLibrary || scope === 'All') && (
            <>
              <h2>{t('In your library')}</h2>
              <MusicResults index={index} term={term} />
              {filtered.length ? (
                filtered.map((song) => row(song))
              ) : (
                <p className="quiet">{t('No local matches.')}</p>
              )}
            </>
          )}
          {!searchLibrary && (
            <>
              <h2 className="sectionTitle">
                {videoSearch || (results.length > 0 && results.every(r => r.catalogSource === 'video'))
                  ? t('Video audio') : t('Music catalog')}
              </h2>
              {resultsList(searchOrder(results, route.order, ready))}
            </>
          )}
        </>
      )
    if (page === 'Artists' || page === 'Albums')
      return (
        <MusicPage
          page={page}
          selected={route.collection}
          index={index}
          activeId={active?.id}
          upcoming={upcoming}
          row={row}
          play={(first, order) => order.length > 1001
            ? notify('Make room in Up next before adding more songs.')
            : play(first, true, false, order)}
          append={appendPlaylist}
          search={music || videos ? search : undefined}
          importAudio={(track) => open({ type: 'import' }, track)}
        />
      )
    if (page === 'Playlist')
      return (
        <PlaylistPage
          id={route.playlist!}
          songs={songs}
          activeId={active?.id}
          upcoming={upcoming}
          row={row}
          play={(first, order) => play(first, true, false, order)}
          append={appendPlaylist}
          library={() => go('Songs')}
          deleted={() => navigate(pageRoute('Songs'), 'replace', true)}
        />
      )
    if (page === 'Home')
      return (
        <>
          {spotlight()}
          {!!recent.length && (
            <section>
              <button className="titleLink" onClick={() => go('Recently played')}>
                {t('Recently played')}
                <ChevronRight />
              </button>
              {recent.slice(0, 3).map((song) => row(song))}
            </section>
          )}
          {explore && (
            <section>
              <button className="titleLink" onClick={() => go('Explore')}>
                {t('Discover music')}
                <ChevronRight />
              </button>
              <div className="discover">{suggested.slice(0, 6).map(online)}</div>
              {!suggested.length && (
                <button className="btn" onClick={() => go('Explore')}>
                  {t('Explore the catalog')}
                  <ArrowRight />
                </button>
              )}
            </section>
          )}
        </>
      )
    if (!explore && page === 'Explore')
      return (
        <Empty icon={HardDrive} title={hosted || musicBrainz ? t('Catalog unavailable') : t('Offline mode')}>
          <button className="btn" onClick={() => go('Songs')}>
            {t('View songs')}
          </button>
        </Empty>
      )
    if (page === 'Explore')
      return (
        <>
          <h1>{t('Explore')}</h1>
          <div className="pills">
            {['Suggestions', ...(music || videos ? artists : [])].map((p, i) => (
              <button
                className={genre === (i ? p : '') ? 'chosen' : ''}
                key={p}
                onClick={() => navigate({ ...route, genre: i ? p : '' })}
              >
                {i ? p : t('Suggestions')}
              </button>
            ))}
          </div>
          <h2>{genre || (charts ? t('Global chart') : t('Search by artist'))}</h2>
          {genre || charts
            ? resultsList(genre ? results : suggested)
            : <p className="quiet">{t('Choose an artist above or search for a song.')}</p>}
        </>
      )
    if (page === 'Requests')
      return (
        <Requests
          route={route}
          select={(next) => navigate(next, 'push', true)}
          lists={lists}
          importSong={() => open({ type: 'import' })}
          requestRow={requestRow}
          songRow={row}
          empty={
            <Empty title={t('No open requests')} icon={Inbox}>
              <button className="btn" onClick={() => input.current?.focus()}>
                <Search /> {t('Find a song')}
              </button>
            </Empty>
          }
        />
      )
    return (
      <>
        <h1>{t(page)}</h1>
        <div className="between listActions">
          <span className="quiet">
            {plural(local.length, '{count} song', '{count} songs')}
          </span>
          <div className="flex">
            {page !== 'Recently played' && (
              <label className="sort">
                <ArrowUpDown size={15} />
                <select
                  aria-label={t('Sort songs')}
                  value={sort}
                  onChange={(e) =>
                    navigate({
                      ...route,
                      sort:
                        e.target.value === 'Artist'
                          ? 'Artist'
                          : e.target.value === 'Title'
                            ? 'Title'
                            : 'Newest',
                    })
                  }
                >
                  {(['Newest', 'Title', 'Artist'] as const).map((o) => (
                    <option key={o} value={o}>{t(o)}</option>
                  ))}
                </select>
              </label>
            )}
            {local.length > 0 && (
              <button
                className="btn compact primary"
                onClick={() => {
                  const l = local.slice()
                  for (let i = l.length - 1; i > 0; i--) {
                    const j = Math.floor(Math.random() * (i + 1))
                    ;[l[i], l[j]] = [l[j], l[i]]
                  }
                  play(
                    l[0],
                    true,
                    false,
                    l.map((s) => s.id),
                  )
                }}
              >
                <Shuffle />
                {t('Shuffle')}
              </button>
            )}
          </div>
        </div>
        {local.length ? (
          local.map((song) => row(song))
        ) : (
          <Empty
            title={
              page === 'Liked songs'
                ? t('Like a song to save it here')
                : page === 'Recently played'
                  ? t('Your listening history will appear here')
                  : t('Your library is empty')
            }
          >
            <button className="btn" onClick={() => go('Home')}>
              {t('Go home')}
            </button>
          </Empty>
        )}
      </>
    )
  }
  const theme = useCoverTheme(active?.cover)
  // Each destination enters once. Filters and search text update it in place.
  const view = isLink
    ? 'link'
    : searching
      ? 'search'
      : [page, route.collection, route.playlist].join('/')
  const dockQueue = expanded && modal?.type === 'queue'
  const toggleQueue = () => (modal?.type === 'queue' ? close() : open({ type: 'queue' }))
  const dialog =
    modal?.type === 'queue' ? (
      <Queue
        key={chartKey}
        sponsored={sponsored}
        localOnly={localOnly || sponsored}
        view={route.queue!}
        changeView={(view) => navigate({ ...route, queue: view }, 'replace')}
        active={active}
        assignments={assignments}
        queue={queuedSongs}
        past={past}
        pastIndex={pastIndex}
        library={songs}
        embedded={expanded}
        playing={playing}
        busy={busy}
        close={close}
        notice={toast}
        onQueue={updateQueue}
        onPlay={(s) => play(s, expanded)}
        onReplay={playPast}
        onAdd={enqueue}
        onRequest={(r) => request(r, true, true)}
      />
    ) : modal?.type === 'new-playlist' || modal?.type === 'playlists' ? (
      <PlaylistDialog
        key={modal.type}
        close={close}
        song={modal.type === 'playlists' ? modal.song : undefined}
        created={(id) => navigate(playlistRoute(id), 'replace', true)}
      />
    ) : (
      modal && (
        <Dialogs
          sponsored={sponsored}
          requesters={modal.type === 'details' ? requestedBy(modal.song) : undefined}
          musicBrainz={musicBrainz}
          astra={astra}
          repair={
            modal.type === 'details' ? repairs.find((r) => r.songId === modal.song.id) : undefined
          }
          tryFix={tryFix}
          key={modal.type + (route.dialog?.id ?? '')}
          localOnly={localOnly}
          catalog={catalog}
          importPreset={importPreset}
          hosted={hosted}
          modal={modal}
          open={open}
          close={close}
          go={go}
          refresh={refresh}
          notify={notify}
          queueRequest={queueRequest}
          play={(s) => play(s)}
          remove={(s) => {
            localQueue.change(localQueue.snapshot().filter((i) => i !== s.id))
            if (room) party.change(room.queue.filter((i) => i !== s.id), 'remove', s.id)
            void library.refresh()
            if (active?.id === s.id) {
              setToken(0)
              setCurrent('')
            }
          }}
        />
      )
    )
  const searchLabel = !links
    ? t(index.Albums.length ? 'Search songs, artists and albums' : 'Search songs and artists')
    : t('Search songs, artists, albums or paste a link')
  const searchField = (
    <label className="search">
      <Search />
      <input
        placeholder={links && narrow ? t('Search or paste a song link') : searchLabel}
        ref={input}
        value={q}
        aria-label={searchLabel}
        maxLength={1024}
        onChange={(e) => search(e.target.value)}
      />
      {q ? (
        <button aria-label={t('Clear search')} onClick={() => search('')}>
          <X />
        </button>
      ) : (
        <kbd>⌘ K</kbd>
      )}
    </label>
  )
  const player = (layout?: PlayerLayout) => (
    <Player
      layout={layout}
      party={party}
      theme={theme}
      astra={astra}
      repair={repairs.find((r) => r.songId === active?.id)}
      repairPlay={repairPlay}
      onTryFix={tryFix}
      queueCount={upcoming.length}
      queueVisible={modal?.type === 'queue'}
      song={active}
      expanded={expanded}
      dock={dock}
      onDockChange={(next) => {
        if (!expanded)
          navigate(
            { ...route, panel: next === 'devices' ? 'devices' : undefined },
            next ? 'push' : 'close',
          )
        else if (route.queue && !next) close()
        else
          navigate(
            { ...route, panel: next ?? 'closed', queue: undefined },
            next && !route.panel && !route.queue ? 'push' : 'replace',
          )
      }}
      onExpand={expand}
      onNext={next}
      onPrev={prev}
      hasNext={!!playable || ready.length > 1}
      hasPrev={ready.length > 1}
      onLike={like}
      onPlayed={played}
      onAssignments={setAssignments}
      onQueue={toggleQueue}
      queuePanel={dockQueue ? dialog : undefined}
      onCloseQueue={close}
      onFeedbackUpdated={() => void refresh()}
      playToken={token}
      onStatusChange={setPlaying}
      onTimeChange={setElapsed}
      onLyricsSaved={() => void refresh()}
    />
  )
  const withLibrary = (children: ReactNode) => (
    <PlaylistContext value={library}>
      <MusicContext value={{ index, open: (next) => navigate(next, 'push', true) }}>
        {children}
      </MusicContext>
    </PlaylistContext>
  )
  if (layout) return withLibrary(
    <div style={theme.style}>
      {loaded && layout({
        route, content, search: searchField, spotlight, dialog, toast, playToken: token,
        player, local, songs, row, requestRow, repairs, play,
      })}
    </div>
  )
  const app = (
    <div className={'app ' + (active ? 'hasPlayer' : '')} style={theme.style}>
      <Exit ms={240}>
        {drawer && !presenting && (
          <button className="shade" aria-label={t('Close menu')} onClick={() => setDrawer(false)} />
        )}
      </Exit>
      <aside className={drawer && !presenting ? 'sidebar drawer' : 'sidebar'} inert={presenting}>
        <button className="brand" onClick={() => go('Home')}>
          <img src={pjevoLogo} width="112" height="35" alt="Pjevo" />
        </button>
        <nav>
          {tabs.map(([dest, Icon]) =>
            !explore && dest === 'Explore' ? null : (
              <div key={dest}>
                {dest === 'Songs' && <div className="navLabel">{t('Your library')}</div>}
                <a
                  href={urlFor({ ...pageRoute(dest), sort })}
                  onClick={(event) => {
                    if (
                      event.metaKey ||
                      event.ctrlKey ||
                      event.altKey ||
                      event.shiftKey ||
                      event.button
                    )
                      return
                    event.preventDefault()
                    go(dest)
                  }}
                  aria-current={page === dest && !term ? 'page' : undefined}
                >
                  <Icon />
                  {t(dest)}
                  {dest === 'Requests' && !!pendingCount && <span key={pendingCount}>{pendingCount}</span>}
                </a>
              </div>
            ),
          )}
          {playlistSupport && (
            <>
              <div className="navLabel between">
                {t('Playlists')}
                <button
                  className="icon pl-create"
                  aria-label={t('Create playlist')}
                  title={t('Create playlist')}
                  onClick={() => open({ type: 'new-playlist' })}
                >
                  <Plus />
                </button>
              </div>
              <PlaylistLinks
                selected={!term ? route.playlist : undefined}
                choose={(id) => navigate(playlistRoute(id), 'push', true)}
              />
            </>
          )}
        </nav>
        <div className="sideEnd">
          <button className="navBtn" onClick={() => open({ type: 'import' })}>
            <FolderUp />
            {t('Import music')}
          </button>
          <LanguagePicker />
          <button className="local" onClick={() => open({ type: 'about' })}>
            <HardDrive size={19} />
            <span>{hosted ? t('Hosted library') : localOnly && loaded && !musicBrainz ? t('Offline mode') : t('Local library')}</span>
            <i className={offline ? 'red' : ''} />
          </button>
        </div>
      </aside>
      <div className="page" inert={presenting}>
        <div className="top">
          <button className="icon burger" aria-label={t('Open menu')} onClick={() => setDrawer(true)}>
            <Menu />
          </button>
          {searchField}
          {!expanded && loaded && <PartyControls party={party} />}
          {!expanded && <AccountButton />}
        </div>
        <main>
          {offline && <div className="err">{t('Local server disconnected. Reconnecting…')}</div>}
          {loaded ? (
            <div className="view" key={view}>
              {!deferHome && content()}
            </div>
          ) : (
            <div className="empty">
              <LoaderCircle className="spin" />
              {t('Opening local library…')}
            </div>
          )}
        </main>
      </div>
      {!active && loaded && !presenting && (
        <button
          className="icon queueBtn"
          aria-label={t('Play queue')}
          aria-expanded={modal?.type === 'queue'}
          onClick={toggleQueue}
        >
          <ListMusic />
          {upcoming.length > 0 && <b key={upcoming.length}>{upcoming.length}</b>}
        </button>
      )}
      {player()}
      {party.pairing && <TvApproval key={party.pairing.pairId} party={party} />}
      {/* The stage takes over at once. Nothing lingers above or below it. */}
      <Exit ms={expanded ? 0 : 180}>{loaded && !presenting && !dockQueue && dialog}</Exit>
      <Exit ms={180}>
        {toast && !expanded && modal?.type !== 'queue' && (
          <div role="status" className="toast">
            {toast}
          </div>
        )}
      </Exit>
    </div>
  )
  return withLibrary(app)
}
function StartupError({ error }: { error: unknown }) {
  useLanguage()
  return (
    <main className="empty">
      <p role="alert">{error instanceof Error ? tIfKnown(error.message) : t('Could not open Pjevo')}</p>
      <button className="btn" onClick={() => location.reload()}>
        {t('Retry')}
      </button>
      <LanguagePicker />
    </main>
  )
}

export function mount(layout?: LibraryLayout) {
  if (!layout) initLanguage()
  const root = createRoot(document.getElementById('root')!)
  if (!layout) void prepareOpus()
  bootstrap()
    .then(() => root.render(<App layout={layout} />))
    .catch((error) => root.render(<StartupError error={error} />))
}
