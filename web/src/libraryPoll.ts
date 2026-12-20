import { account, disableSnapshots, snapshotsEnabled, type Account } from './account.ts'
import { api } from './api.ts'
import type { Repair } from './Feedback'
import type { Provider } from './provider'
import type { RequestHistory } from './Requests'
import type { Song } from './types'

export const idleRefreshMs = 12_000

type Health = {
  offline: boolean
  hosted?: boolean
  provider?: Provider
  astra?: boolean
  queuePriority?: boolean
  playlists?: boolean
  musicBrainz?: boolean
}

export type LibrarySnapshot = {
  owner?: string
  session?: string
  revision?: string
  reviewer?: boolean
  checkedAt: number
  items: Song[]
  health: Health
  overview: RequestHistory
}

type LibraryUpdate = Partial<Pick<LibrarySnapshot, 'items' | 'health' | 'overview'>> & {
  revision: string
  changes?: Song[]
  order?: string[]
}

function merge(before: Song[], { items, changes, order }: LibraryUpdate) {
  if (items) return items
  if (!changes && !order) return before
  const byId = new Map(before.map((song) => [song.id, song]))
  for (const song of changes ?? []) byId.set(song.id, song)
  return (order ?? before.map((song) => song.id)).map((id) => {
    const song = byId.get(id)
    if (!song) throw new Error('Incomplete library update')
    return song
  })
}

// Only a tab with the same authenticated session AND the same server revision
// can use a peer's recent poll. Never share full lists, history, grants or
// account data. Each tab revalidates directly at the health interval.
type Shared = { base: string; at: number; update: LibraryUpdate }
let channel: BroadcastChannel | undefined
let recent: Shared | undefined
function peers(user: Account) {
  const name = ['pjevo.library.1', user.id, user.session, user.reviewer].join('.')
  if (channel?.name === name) return channel
  channel?.close()
  channel = undefined
  recent = undefined
  if (!user.session || !window.BroadcastChannel) return
  try {
    channel = new window.BroadcastChannel(name)
    channel.onmessage = ({ data }: MessageEvent<Shared>) => { recent = data }
    return channel
  } catch {
    // Storage partitioning or browser settings may disable cross-tab reuse.
  }
}

export function forgetPeerPoll() {
  recent = undefined
}

async function hosted(user: Account, previous?: LibrarySnapshot): Promise<LibrarySnapshot> {
  const now = performance.now()
  const before = previous?.owner === user.id && previous.session === user.session &&
    previous.reviewer === user.reviewer ? previous : undefined
  const base = before?.revision
  const healthDue = !before || now - before.checkedAt >= idleRefreshMs
  const peer = peers(user)
  const shared = base && recent?.base === base && !healthDue &&
    Date.now() >= recent.at && Date.now() - recent.at < 350 ? recent.update : undefined
  forgetPeerPoll()
  const update = shared ?? await api<LibraryUpdate>(base && healthDue ? 'library?health' : 'library', {
    headers: base ? { 'X-Pjevo-Library': base } : {},
    cache: 'no-store',
  })
  const current = account()
  const health = update.health ?? before?.health
  const overview = update.overview ?? before?.overview
  if (!update.revision || !health || !overview || (!before && !update.items) ||
    current?.id !== user.id || current.session !== user.session || current.reviewer !== user.reviewer)
    throw new Error('Library unavailable')
  const items = merge(before?.items ?? [], update)
  if (peer && !shared && base && !update.items && !update.overview && !update.health) {
    peer.postMessage({ base, at: Date.now(), update })
  }
  return {
    owner: user.id, session: user.session, reviewer: user.reviewer, revision: update.revision,
    items, health, overview, checkedAt: update.health ? now : before!.checkedAt,
  }
}

export function repairing(repairs: Repair[]) {
  return repairs.some((job) => job.status === 'queued' || job.status === 'processing')
}

// Progress and ETA live on the song. Membership, ownership and completion
// changes also need fresh history, including reviewer attribution.
function requestsChanged(before: Song[], items: Song[]) {
  return (
    before.length !== items.length ||
    items.some((song, i) =>
      song.id !== before[i].id || song.status !== before[i].status ||
      song.requestedByMe !== before[i].requestedByMe || song.canCancel !== before[i].canCancel,
    )
  )
}

// Only periodic polls pass a previous result. Mutations and reconnects
// always read a fresh snapshot, as do the existing desktop servers.
export async function fetchLibrary(previous?: LibrarySnapshot): Promise<LibrarySnapshot> {
  const user = account()
  if (user && snapshotsEnabled()) {
    try {
      return await hosted(user, previous)
    } catch (error) {
      if ((error as { status?: number }).status !== 404) throw error
      disableSnapshots()
    }
  }
  const now = performance.now()
  const reuse =
    user && previous?.health.hosted && previous.owner === user.id &&
    previous.reviewer === user.reviewer && now - previous.checkedAt < idleRefreshMs
  const library = api<Song[]>('songs')
  async function history(): Promise<RequestHistory> {
    if (!user) {
      // Only single-user desktop mode uses the entire library as its history.
      const [songs, jobs] = await Promise.all([library, api<Repair[]>('repairs').catch(() => [])])
      return { songs: songs.map((s) => s.id), repairs: Array.isArray(jobs) ? jobs : [] }
    }
    if (reuse && !repairing(previous.overview.repairs) &&
      !requestsChanged(previous.items, await library)) return previous.overview
    return api<RequestHistory>('requests')
  }
  const [items, health, overview] = await Promise.all([
    library,
    reuse ? previous.health : api<Health>('health'),
    history(),
  ])
  return {
    owner: user?.id,
    reviewer: user?.reviewer,
    checkedAt: reuse ? previous.checkedAt : now,
    items,
    health,
    overview,
  }
}
