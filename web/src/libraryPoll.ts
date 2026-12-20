import { account } from './account.ts'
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
  reviewer?: boolean
  checkedAt: number
  items: Song[]
  health: Health
  overview: RequestHistory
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
