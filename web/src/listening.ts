import { accountHeaders } from './account.ts'
type Total = {
  seconds: number
  attemptedMs: number
  listenedMs: number
  retry: boolean
}

function sessionId() {
  if (crypto.randomUUID) return crypto.randomUUID()
  // randomUUID is restricted to secure contexts. Support plain HTTP on a LAN.
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

// Each start creates a fresh baseline on the shared Web Audio clock. Only
// forward progress within that segment contributes to the per-page total.
export class Listening {
  private session?: string
  private totals = new Map<string, Total>()
  private segment?: { id: string; position: number; total: Total }

  start(id: string, position: number, listenedMs?: number) {
    if (listenedMs == null || !Number.isFinite(listenedMs)) return
    const total = this.totals.get(id) ?? { seconds: 0, attemptedMs: 0, listenedMs, retry: false }
    this.totals.set(id, total)
    this.segment = { id, position, total }
  }

  checkpoint(position: number, flush = false) {
    const segment = this.segment
    if (!segment) return
    const { id, total } = segment
    if (position > segment.position) {
      total.seconds += position - segment.position
      segment.position = position
    }
    if (flush || total.seconds * 1000 - total.attemptedMs >= 10_000) void this.send(id, total)
  }

  stop(position: number, flush = true) {
    this.checkpoint(position, flush)
    this.segment = undefined
  }

  retry = () => {
    for (const [id, total] of this.totals) {
      if (total.retry) void this.send(id, total)
    }
  }

  private async send(id: string, total: Total) {
    const elapsedMs = Math.round(total.seconds * 1000)
    if (elapsedMs === total.attemptedMs && !total.retry) return
    total.attemptedMs = elapsedMs
    total.retry = false
    try {
      this.session ??= sessionId()
      const response = await fetch('/api/songs/' + encodeURIComponent(id) + '/listening', {
        method: 'POST',
        keepalive: true,
        headers: accountHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ session: this.session, elapsedMs }),
      })
      if (!response.ok) throw new Error()
      const { listenedMs } = await response.json()
      if (!Number.isSafeInteger(listenedMs) || listenedMs < 0) throw new Error()
      if (listenedMs <= total.listenedMs) return
      total.listenedMs = listenedMs
      window.dispatchEvent(new CustomEvent('pjevo:listening', { detail: { id, listenedMs } }))
    } catch {
      // The next cumulative report also covers time from a failed checkpoint.
      if (elapsedMs === total.attemptedMs) total.retry = true
    }
  }
}

export const listening = new Listening()
