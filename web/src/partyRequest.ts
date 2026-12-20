import { accountHeaders, handleStatus } from './account'
import type { PartyClock } from './party'

export async function partyRequest<T>(
  body: Record<string, unknown> & { action: string },
  clock?: PartyClock,
  signal?: AbortSignal,
): Promise<T> {
  const start = performance.now()
  const timeout = AbortSignal.timeout(body.action === 'watch' ? 14000 : 6000)
  const response = await fetch('/api/party', {
    method: 'POST',
    headers: accountHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    keepalive: body.action === 'leave' || body.action === 'end' || body.action === 'tvCancel',
  })
  const end = performance.now()
  if (!response.ok) {
    if (response.status !== 402) handleStatus(response.status)
    throw response.status
  }
  const data = await response.json()
  if (body.action !== 'watch' && Number.isFinite(data.now)) clock?.sample(start, end, data.now)
  return data
}
