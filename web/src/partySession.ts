import type { Mix } from './party'

// Local to this browser. Never include a party token in account preferences,
// invite links, or a request for an ordinary (non-party) play.
export const partyKey = 'pjevo.party'
export type Monitor = {
  enabled: boolean
  volume: number
  mix: Mix
  solo: number
}
export type SavedParty = {
  code: string
  token: string
  session: string
  tab: number
  monitor?: Monitor
}

function validMonitor(value: Monitor | undefined) {
  const level = (n: number) => Number.isFinite(n) && n >= 0 && n <= 100
  return value && typeof value.enabled === 'boolean' && level(value.volume) &&
    Number.isInteger(value.solo) && value.solo >= -1 && value.solo < 4 &&
    Array.isArray(value.mix) && value.mix.length === 4 && value.mix.every(level)
}

export function savedParty(session: string): SavedParty | undefined {
  try {
    const data: SavedParty | null = JSON.parse(localStorage.getItem(partyKey) ?? 'null')
    if (!data || data.session !== session || !Number.isFinite(data.tab) ||
        typeof data.code !== 'string' || !/^[A-HJ-NP-Z2-9]{8}$/.test(data.code) ||
        typeof data.token !== 'string' || !/^(?:[a-f0-9]{32}){1,2}$/.test(data.token)) return
    if (!validMonitor(data.monitor)) delete data.monitor
    return data
  } catch {
    // The party still works in memory when storage is disabled.
  }
}

export function rememberParty(data: SavedParty) {
  try {
    localStorage.setItem(partyKey, JSON.stringify(data))
  } catch {}
}

export function forgetParty(data: SavedParty) {
  const stored = savedParty(data.session)
  if (stored?.token !== data.token || stored.tab !== data.tab) return
  try {
    localStorage.removeItem(partyKey)
  } catch {}
}
