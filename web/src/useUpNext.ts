import { useEffect, useRef, useState } from 'react'
import { api, getStore, saveStore } from './api'
import type { Song } from './types'

export type Action = 'add' | 'move' | 'clear' | 'remove' | 'request' | 'play'
const same = (a: string[], b: string[]) =>
  a.length === b.length && a.every((id, i) => b[i] === id)

let shared = true
function persist(ids: string[]) {
  try {
    localStorage.setItem('pjevo.queue', JSON.stringify(ids))
  } catch {
    // Quota errors can leave an older copy readable. Preserve local changes.
    shared = false
  }
}
function stored(fallback: string[]) {
  if (!shared) return fallback
  const ids = getStore<unknown>('queue', fallback)
  return Array.isArray(ids) && ids.every((id) => typeof id === 'string') ? ids : fallback
}

const newId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
    n.toString(16).padStart(2, '0'),
  ).join('')

// One local browser profile gets one turn, even across tabs and reloads.
// Storage can be blocked. Keep one in-memory identity for that page in that case.
const pageId = newId()
function browserId() {
  const saved = getStore<string>('queueSession', '')
  if (typeof saved === 'string' && /^[a-f0-9]{32}$/.test(saved)) return saved
  saveStore('queueSession', pageId)
  return pageId
}

let sending = Promise.resolve()
let latestEvent = ''
function logQueue(
  queue: string[],
  action: Action | 'sync',
  songId?: string,
  currentId?: string,
  heartbeat = false,
  canSync = action === 'sync',
) {
  const eventId = newId()
  latestEvent = eventId
  async function deliver() {
    // Re-check inside the lock. A different tab may already have sent a
    // heartbeat or changed the order while this snapshot was waiting.
    if (heartbeat) {
      if (Date.now() - getStore('queueSent', 0) < 55_000) return
      saveStore('queueSent', Date.now())
    }
    const body = JSON.stringify({
      action,
      eventId,
      sessionId: browserId(),
      songId,
      currentId,
      queue,
    })
    for (let attempt = 0; attempt < 2; attempt++) {
      if (action === 'sync' && !same(queue, stored(queue))) return
      try {
        await api('queue/events', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          signal: AbortSignal.timeout(10_000),
        })
        if (!heartbeat) saveStore('queueSent', Date.now())
        return true
      } catch {
        if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 900))
      }
    }
    console.warn('Could not save this queue choice locally.')
  }
  // Web Locks orders tabs on HTTPS and localhost. Plain LAN connections
  // serialize per tab and reconcile edits made elsewhere during delivery.
  function local() {
    sending = sending.then(async () => {
      if ((await deliver()) && canSync && eventId === latestEvent) {
        const now = stored(queue)
        if (!same(queue, now)) logQueue(now, 'sync')
      }
    })
  }
  if (navigator.locks) void navigator.locks.request('pjevo.queue', deliver).catch(local)
  else local()
}

export function useUpNext(songs: Song[], refresh: () => void) {
  const [queue, setQueue] = useState(() => stored([]))
  const latest = useRef(queue)
  const [enabled, setEnabled] = useState(false)
  const connected = useRef(false)
  function adopt(ids: string[]) {
    if (same(latest.current, ids)) return
    latest.current = ids
    setQueue(ids)
  }

  useEffect(() => {
    function changed(event: StorageEvent) {
      if (!shared || (event.key !== 'pjevo.queue' && event.key !== null)) return
      // Read the latest value, not the possibly superseded event payload.
      const ids = stored([])
      adopt(ids)
      if (ids.some((id) => !songs.some((s) => s.id === id))) refresh()
    }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [songs])

  function change(ids: string[], action?: Action, songId?: string, currentId?: string) {
    if (!action && same(latest.current, ids)) return
    adopt(ids)
    persist(ids)
    if (action) logQueue(ids, action, songId, currentId, false, connected.current)
    else if (connected.current) logQueue(ids, 'sync')
  }

  function disconnect() {
    connected.current = false
    setEnabled(false)
  }

  // Never prune another tab's newly requested song using an older catalog
  // response. Polls do not overwrite local storage unless a song disappeared.
  const snapshot = () => stored(latest.current)
  function restore(before: string[], items: Song[], supported: boolean) {
    const ids = snapshot()
    const valid = new Set(items.filter((s) => s.status !== 'requested').map((s) => s.id))
    const next = same(before, ids) ? [...new Set(ids.filter((id) => valid.has(id)))] : ids
    const pruned = next.length !== ids.length
    if (pruned) persist(next)
    adopt(next)
    if (supported && (!connected.current || pruned)) logQueue(next, 'sync')
    connected.current = supported
    setEnabled(supported)
  }

  const pending = songs.some((s) => s.status === 'processing' && queue.includes(s.id))
  useEffect(() => {
    if (!enabled || !pending) return
    const timer = window.setInterval(
      () => logQueue(queue, 'sync', undefined, undefined, true),
      60_000,
    )
    return () => window.clearInterval(timer)
  }, [enabled, pending, queue])

  return { queue, snapshot, restore, change, disconnect }
}
