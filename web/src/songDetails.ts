import { account } from './account.ts'
import { api } from './api.ts'
import type { Details, Song } from './types'

// Share only concurrent reads. A later play must discover a newly published
// Opus pack even when the song's vocal and alignment versions haven't changed.
const pending = new Map<string, ReturnType<typeof start>>()

function owner() {
  const user = account()
  return user && JSON.stringify([user.id, user.session, user.reviewer])
}

function start(id: string, key: string, caller: string | undefined) {
  const controller = new AbortController()
  const { signal } = controller
  let changed = false
  async function load() {
    try {
      // An edit may have completed while we were reading the old response.
      let data: Details
      do {
        changed = false
        data = await api<Details>('songs/' + encodeURIComponent(id), { signal, cache: 'no-store' })
        signal.throwIfAborted()
        if (owner() !== caller || data.id !== id) throw new Error('Song details unavailable')
      } while (changed)
      return data
    } finally {
      if (pending.get(key)?.controller === controller) pending.delete(key)
    }
  }
  const read = { id, controller, result: load(), readers: 0, invalidate() { changed = true } }
  pending.set(key, read)
  return read
}

export function invalidateSongDetails(id: string) {
  for (const read of pending.values()) if (read.id === id) read.invalidate()
}

export async function songDetails(song: Song, signal: AbortSignal, repair = ''): Promise<Details> {
  signal.throwIfAborted()
  const caller = owner()
  const key = JSON.stringify([
    caller, song.id, song.status, song.vocalVersion, song.alignmentVersion, song.musicRevision, repair,
    song.liked, song.plays, song.playedAt, song.requestedByMe,
  ])
  const read = pending.get(key) ?? start(song.id, key, caller)
  read.readers++
  return new Promise((resolve, reject) => {
    // Closing a dialog or scrolling away must not cancel the player's read.
    function cancel() {
      reject(signal.reason)
      if (--read.readers === 0 && pending.get(key) === read) {
        pending.delete(key)
        read.controller.abort()
      }
    }
    signal.addEventListener('abort', cancel, { once: true })
    read.result.then(resolve, reject).then(() => signal.removeEventListener('abort', cancel))
  })
}
