import { account, accountCall, promptAccount, wallet, type Wallet } from './account'
import { sessionId } from './listening'
import type { PartyGrant } from './party'

type Turn = { song: string; id: string; elapsed: number; party?: PartyGrant }
let turn: Turn | undefined
let position: number | undefined
let reported = 0
let renewed = 0
let tail = Promise.resolve()
const key = 'pjevo.playId'

function save() {
  if (turn && !turn.party) sessionStorage.setItem(key, JSON.stringify(turn))
  else sessionStorage.removeItem(key)
}
function transmit(p: Turn, action: string, previous?: string) {
  const payload = { ...p, action, previous, elapsed: Math.floor(p.elapsed) }
  const job = tail.then(async () => {
    const result = await accountCall<Wallet>('playback', payload, true,
      p.party ? 'The party host is out of credits.' : undefined)
    if (turn === p) renewed = Date.now()
    wallet(result)
  })
  tail = job.catch(() => {})
  return job
}
export function readyToPlay() {
  const profile = account()
  if (
    !profile ||
    profile.balance.unlimited ||
    profile.balance.available > 0 ||
    (turn && turn.elapsed < 10000)
  )
    return true
  promptAccount()
  return false
}
export function adoptPartyTurn(id: string | undefined, party: PartyGrant) {
  if (turn && turn.id === id) {
    turn.party = party
    save()
  }
}
export async function beginTurn(
  song: string,
  resume: boolean,
  signal: AbortSignal,
  party?: PartyGrant,
) {
  if (!account()) return
  let stored: Turn | undefined
  try {
    stored = JSON.parse(sessionStorage.getItem(key) ?? 'null') ?? undefined
  } catch {}
  const previous = turn ?? stored
  const p: Turn =
    resume &&
    previous?.song === song &&
    previous.party?.token === party?.token &&
    previous.party?.generation === party?.generation
      ? previous
      : { song, id: sessionId().replaceAll('-', ''), elapsed: 0, party }
  if (turn && p !== turn) await finishTurn(false)
  signal.throwIfAborted()
  turn = p
  position = undefined
  reported = p.elapsed
  save()
  try {
    await transmit(p, 'start', previous?.id)
    signal.throwIfAborted()
    return p.id
  } catch (error) {
    if (turn === p) void finishTurn(false)
    throw error
  }
}
export function renewTurn() {
  if (!turn || Date.now() - renewed < 30000) return
  return transmit(turn, 'start')
}
export function startedAt(offset: number) {
  if (turn) position = offset
}
export function checkpoint(offset: number, flush = false) {
  if (!turn || position === undefined) return
  const p = turn
  p.elapsed += Math.max(0, offset - position) * 1000
  position = offset
  save()
  if (
    (flush && reported !== p.elapsed) ||
    p.elapsed - reported >= 5000 ||
    (reported < 10000 && p.elapsed >= 10000)
  ) {
    reported = p.elapsed
    void transmit(p, 'progress').catch(() => {
      if (turn !== p) return
      window.dispatchEvent(new Event('pjevo:leaseLost'))
    })
  }
}
export function stoppedAt(offset: number, flush = true) {
  checkpoint(offset, flush)
  position = undefined
}
export async function finishTurn(ended: boolean) {
  if (!turn) return
  const p = turn
  turn = undefined
  position = undefined
  save()
  await transmit(p, ended ? 'end' : 'cancel').catch(() => {})
}
export function activeTurn() {
  return turn?.id
}
