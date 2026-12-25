import type { Playlist } from './usePlaylists'

export type Wallet = {
  unlimited: boolean
  available: number
  monthly: number
  earned: number
  purchased: number
  reserved: number
  reset: number
  allowance: number
  rewards: number
}
type Settings = Record<string, string>
export type Account = {
  id: string
  registered: boolean
  session: string
  reviewer: boolean
  verified: number
  name: string
  avatar: string
  balance: Wallet
  preferences: Settings
}
let current: Account | undefined
let snapshots = false
export const snapshotsEnabled = () => snapshots && !!current
export function disableSnapshots() {
  if (!snapshots) return
  snapshots = false
  window.dispatchEvent(new Event('pjevo:legacy-sync'))
}
type AccountSync = { balance: Wallet; preferences: Settings; playlists: Playlist[] }
// Capture the playlist generation before sending a combined read. An edit
// acknowledged during the request must take precedence over its response.
type PlaylistRead = () => (rows: Playlist[]) => void
let beginPlaylistRead: PlaylistRead | undefined
export function subscribePlaylistSync(start: PlaylistRead) {
  beginPlaylistRead = start
  return () => {
    if (beginPlaylistRead === start) beginPlaylistRead = undefined
  }
}
export const account = () => current
export const librarian = () => !current || current.reviewer
export const metered = () => !!current && !current.balance.unlimited
export const price = (label: string) => (metered() ? label + ' ◈ 10' : label)
export function accountHeaders(headers?: HeadersInit) {
  const h = new Headers(headers)
  if (current) h.set('X-Pjevo-Account', current.id)
  return h
}
// Older TV browsers omit cookies by default and send Origin: null on
// POST under no-referrer. Send only the site root to our own API so the
// server can enforce its normal origin check without exposing the page URL.
export function accountFetch(path: string, options?: RequestInit) {
  return fetch('/api/' + path, {
    ...options,
    credentials: 'same-origin',
    referrerPolicy: 'same-origin',
    referrer: '/',
    headers: accountHeaders(options?.headers),
  })
}
export function promptAccount() {
  window.dispatchEvent(new Event('pjevo:account'))
}
export function handleStatus(status: number) {
  if (!current) return
  if (status === 402) {
    promptAccount()
    void refreshBalance()
  }
  if (status === 401) {
    // Expired or revoked session. Avoid a reload loop with cookies blocked.
    if (sessionStorage.getItem('pjevo.renewing') !== '1') {
      sessionStorage.setItem('pjevo.renewing', '1')
      location.reload()
    }
  }
}
export async function accountCall<T>(
  path: string,
  body?: unknown,
  keepalive = false,
  creditError?: string,
): Promise<T> {
  const response = await accountFetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    keepalive,
    cache: 'no-store',
  })
  if (!response.ok) {
    if (response.status === 402 && creditError) throw new Error(creditError)
    handleStatus(response.status)
    throw Object.assign(new Error((await response.json().catch(() => ({}))).error || 'Account unavailable'), {
      status: response.status,
    })
  }
  return response.json()
}
export function updateAccount(data: Account) {
  if (current && data.id !== current.id) {
    location.reload()
    return
  }
  current = data
  window.dispatchEvent(new Event('pjevo:balance'))
}
export function wallet(value: Wallet) {
  if (!current || typeof value.available !== 'number') return
  const rewards = value.rewards - current.balance.rewards
  updateAccount({ ...current, balance: value })
  if (rewards > 0)
    window.dispatchEvent(new CustomEvent('pjevo:earned', { detail: rewards * 2 }))
}
export async function refreshBalance() {
  if (!current) return
  try {
    wallet(await accountCall<Wallet>('account/balance'))
  } catch {
    /* Next heartbeat retries. */
  }
}

// Device IDs, microphone settings and the per-tab playback token stay local.
const personal =
  /^pjevo\.(queue|current|started|history|historyIndex|roster|level\.[0-3]|(?:latency|players)\.[\w-]+)$/
const ownerKey = 'pjevo.account'
function read(): Settings {
  const result: Settings = {}
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (!key || !personal.test(key)) continue
    const raw = localStorage.getItem(key)
    if (raw && raw !== 'undefined') result[key.slice(6)] = raw
  }
  return result
}
function replace(key: string, value: string | null) {
  if (value === null) localStorage.removeItem('pjevo.' + key)
  else localStorage.setItem('pjevo.' + key, value)
}
let baseline: Settings = {}
let busy: Promise<void> | undefined
export async function syncSettings(keepalive = false) {
  if (!current || localStorage.getItem(ownerKey) !== current.id) return
  if (busy) {
    await busy
    return syncSettings(keepalive)
  }
  const local = read()
  const changed = [...new Set([...Object.keys(local), ...Object.keys(baseline)])].filter(
    (k) => baseline[k] !== local[k],
  )
  if (!changed.length) return
  const patch = (source: Settings) =>
    Object.fromEntries(changed.map((k) => [k, source[k] ?? null]))
  busy = accountCall<{ conflicts: Record<string, string | null> }>(
    'account/preferences',
    { values: patch(local), base: patch(baseline) },
    keepalive,
  )
    .then(({ conflicts }) => {
      if (localStorage.getItem(ownerKey) !== current?.id) return
      baseline = local
      for (const [key, value] of Object.entries(conflicts)) {
        if (value === null) delete baseline[key]
        else baseline[key] = value
        replace(key, value)
        if (key === 'queue')
          window.dispatchEvent(new StorageEvent('storage', { key: 'pjevo.queue' }))
      }
    })
    .finally(() => {
      busy = undefined
    })
  await busy
}
export let chunkedImports = false
export let languageReports = false
export async function bootstrap() {
  const health = await accountCall<{
    accounts?: boolean
    chunkedImports?: boolean
    languageReports?: boolean
    hosted?: boolean
    snapshotVersion?: number
  }>('health')
  snapshots = health.hosted === true && health.snapshotVersion === 1
  chunkedImports = health.chunkedImports === true
  languageReports = health.languageReports === true
  if (!health.accounts) return
  if (location.hostname === '127.0.0.1') {
    // WebAuthn uses a domain RP ID. Select the local origin before issuing a guest cookie.
    const before = new URL(location.href)
    before.hostname = 'localhost'
    location.replace(before.href)
    await new Promise<never>(() => {})
  }
  const data = await accountCall<Account>('account/session', {})
  if (sessionStorage.getItem('pjevo.renewing')) {
    await accountCall<Wallet>('account/balance')
    sessionStorage.removeItem('pjevo.renewing')
  }
  const prior = localStorage.getItem(ownerKey)
  const initial = read()
  if (prior && prior !== data.id) {
    for (const key of Object.keys(initial)) replace(key, null)
    sessionStorage.removeItem('pjevo.playback')
    sessionStorage.removeItem('pjevo.playId')
  }
  localStorage.setItem(ownerKey, data.id)
  // Carry legacy browser settings into the first guest, never another profile.
  if (prior)
    for (const key of Object.keys(initial)) if (!(key in data.preferences)) replace(key, null)
  for (const [key, value] of Object.entries(data.preferences)) replace(key, value)
  baseline = data.preferences
  current = data
  window.addEventListener('storage', (e) => {
    if (e.key === ownerKey && e.newValue !== current?.id) location.reload()
  })
  const sync = () => void syncSettings().catch(() => {})
  setInterval(sync, 1200)
  window.addEventListener('pagehide', () => void syncSettings(true).catch(() => {}))
  const ownsSession = () => current?.session === data.session && localStorage.getItem(ownerKey) === data.id
  function applyPreferences(before: Settings, remote: Settings) {
    if (before !== baseline || busy || !ownsSession()) return
    const local = read()
    // Never switch an active performance or change the mix under a singer.
    // Apply those defaults at next launch. Queue changes are safe live.
    for (const key of new Set([...Object.keys(before), ...Object.keys(remote)])) {
      if (remote[key] === before[key] || local[key] !== before[key]) continue
      replace(key, remote[key] ?? null)
      if (remote[key] === undefined) delete baseline[key]
      else baseline[key] = remote[key]
      if (key === 'queue')
        window.dispatchEvent(new StorageEvent('storage', { key: 'pjevo.queue' }))
    }
  }
  let latest = 0
  async function pull(id: number) {
    if (!current || !ownsSession()) return
    if (snapshotsEnabled()) {
      // Preference changes already have a pending-write and baseline guard.
      // Neither a slow push nor a failed push should block a credit check.
      sync()
      const before = baseline
      const balance = current.balance
      const acceptLists = beginPlaylistRead?.()
      try {
        const next = await accountCall<AccountSync>('account/sync')
        if (id !== latest || !ownsSession()) return
        // A playback or credit mutation can settle while the GET is in flight.
        if (balance === current.balance) wallet(next.balance)
        acceptLists?.(next.playlists)
        applyPreferences(before, next.preferences)
        return
      } catch (error) {
        if ((error as { status?: number }).status !== 404) throw error
        if (id !== latest || !ownsSession()) return
        disableSnapshots()
      }
    }
    await refreshBalance()
    await syncSettings()
    const before = baseline
    const remote = await accountCall<Settings>('account/preferences')
    if (id === latest) applyPreferences(before, remote)
  }
  // Focus and visibility events often coincide. Let the next heartbeat
  // supersede a stuck request even if neither event fires again.
  let pulling = false
  const refresh = () => {
    if (document.hidden) return
    const id = ++latest
    pulling = true
    void pull(id).catch(() => {}).finally(() => {
      if (id === latest) pulling = false
    })
  }
  const visible = () => {
    if (snapshotsEnabled() && !pulling) refresh()
  }
  document.addEventListener('visibilitychange', visible)
  setInterval(refresh, 15000)
  window.addEventListener('focus', () => { if (!pulling) refresh() })
  await syncSettings()
}
export function reloadAccount() {
  sessionStorage.removeItem('pjevo.playback')
  sessionStorage.removeItem('pjevo.playId')
  location.reload()
}
export async function passkey(register: boolean) {
  if (!window.PublicKeyCredential || !PublicKeyCredential.parseCreationOptionsFromJSON)
    throw new Error('Use a modern browser with passkey support.')
  await syncSettings()
  const options = await accountCall<
    PublicKeyCredentialCreationOptionsJSON & PublicKeyCredentialRequestOptionsJSON
  >('account/passkey/start', { register })
  const key = register
    ? await navigator.credentials.create({
        publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options),
      })
    : await navigator.credentials.get({
        publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
      })
  if (!(key instanceof PublicKeyCredential)) throw new Error('Passkey canceled.')
  return accountCall<{ codes: string[] }>('account/passkey/finish', key.toJSON())
}
