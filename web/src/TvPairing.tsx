import { Check, LoaderCircle, QrCode, Tv, X } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { useEffect, useRef, useState } from 'react'
import { t, type MessageKey } from './i18n.ts'
import { partyRequest } from './partyRequest'
import type { Party } from './useParty'

type Receiver = { pairId: string; receiver: string }
type Screen = Receiver & { now: number; expires: number }
const expired = 'This QR code is no longer active. Get a new one on the TV.'

function pairingError(status: unknown): MessageKey {
  if (status === 404) return expired
  if (status === 409) return 'This party is full. Try again when a device leaves.'
  if (status === 429) return 'Too many attempts. Try again in a minute.'
  return 'Could not pair the TV. Try again.'
}

function matchCode(pairId: string) {
  return pairId.slice(-4).toUpperCase()
}

// Only the public challenge goes on the screen. The receiver secret lives
// in this effect, never in the QR, browser history or account preferences.
export function TvCode({ party, manual }: { party: Party; manual: () => void }) {
  const [pairId, setPairId] = useState('')
  const [error, setError] = useState<MessageKey>()
  const [retry, setRetry] = useState(0)
  const join = useRef(party.joinTv)
  join.current = party.joinTv

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let receiver: Receiver | undefined
    let timer: number
    let expiry: number
    function cancel() {
      controller.abort()
      clearTimeout(timer)
      clearTimeout(expiry)
      if (!receiver) return
      void partyRequest({ action: 'tvCancel', ...receiver }).catch(() => {})
      receiver = undefined
    }
    function fail(status: unknown) {
      if (signal.aborted) return
      cancel()
      setPairId('')
      setError(pairingError(status))
    }
    async function poll() {
      try {
        const { code } = await partyRequest<{ code?: string }>(
          { action: 'tvStatus', ...receiver }, undefined, signal,
        )
        if (signal.aborted) return
        if (code) {
          cancel()
          setPairId('')
          join.current(code)
          return
        }
      } catch (e) {
        if (signal.aborted) return
        if (typeof e === 'number' && e < 500) return fail(e)
        // Keep the displayed code during a brief network interruption.
      }
      timer = window.setTimeout(poll, 1500)
    }
    async function start() {
      try {
        const { pairId, receiver: secret, now, expires } = await partyRequest<Screen>({ action: 'tvStart' })
        receiver = { pairId, receiver: secret }
        if (signal.aborted) return cancel()
        setPairId(pairId)
        expiry = window.setTimeout(() => fail(404), expires - now)
        timer = window.setTimeout(poll, 1500)
      } catch (e) {
        fail(e)
      }
    }
    void start()
    function restored(event: PageTransitionEvent) {
      if (!event.persisted) return
      setPairId('')
      setError(undefined)
      setRetry((n) => n + 1)
    }
    window.addEventListener('pagehide', cancel)
    window.addEventListener('pageshow', restored)
    return () => {
      window.removeEventListener('pagehide', cancel)
      window.removeEventListener('pageshow', restored)
      cancel()
    }
  }, [retry])

  return (
    <div className="party-tv-body">
      {pairId ? (
        <QRCodeSVG className="party-tv-code" value={location.origin + '/#tv=' + pairId}
          title={t('Scan to pair this TV')} level="M" marginSize={4} size={320} />
      ) : (
        <div className="party-tv-code party-tv-loading">
          {error || party.error ? <QrCode size={64} /> : <LoaderCircle size={48} className="spin" />}
        </div>
      )}
      <div>
        {error || party.error ? (
          <>
            {error && <p role="alert">{t(error)}</p>}
            <button type="button" className="btn primary full" onClick={() => {
              party.clearError()
              setError(undefined)
              setRetry((n) => n + 1)
            }}>{t('New QR code')}</button>
          </>
        ) : (
          <>
            <h3>{t('Scan with your phone')}</h3>
            <p>{t('Use the camera on a phone in your party. Confirm on the phone to make this TV the main stage.')}</p>
            {pairId && <small>{t('Check that both screens show {code}.', { code: matchCode(pairId) })}</small>}
          </>
        )}
        <button type="button" className="btn full" disabled={party.connecting} onClick={manual}>
          {t('Enter invite code instead')}
        </button>
      </div>
    </div>
  )
}

// Keep the confirmation mounted when joining on a phone that opened the
// camera link in a different browser and the app switches to the player.
export function TvApproval({ party }: { party: Party }) {
  const { pairId, member, close } = party.pairing!
  const dialog = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)
  const [code, setCode] = useState('')
  const [error, setError] = useState<MessageKey | undefined>(
    /^[a-f0-9]{32}$/.test(pairId) ? undefined : expired,
  )
  const disabled = busy || party.connecting
  useEffect(() => {
    const panel = dialog.current!
    panel.showModal()
    return () => panel.close()
  }, [])
  async function approve() {
    if (!member || disabled) return
    setBusy(true)
    setError(undefined)
    try {
      await partyRequest({ action: 'tvPair', pairId, ...member })
      setDone(true)
    } catch (e) {
      setError(pairingError(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <dialog
      ref={dialog}
      className="modal party-panel party-approval"
      aria-labelledby="party-approval-title"
      onKeyDown={(e) => e.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault()
        if (!disabled) close()
      }}
    >
      <div className="inside">
        <div className="between">
          <h2 id="party-approval-title">
            {done ? <Check /> : <Tv />}
            {t(done ? 'TV pairing approved' : 'Pair this TV')}
          </h2>
          <button type="button" className="icon" aria-label={t('Close dialog')} disabled={disabled} onClick={() => close()}>
            <X />
          </button>
        </div>
        {error && <p role="alert">{t(error)}</p>}
        {done ? (
          <>
            <p role="status">{t('The TV will take over when its sound is ready. You can return to your original party tab.')}</p>
            <p>{t('If the browser bar is still visible on the TV, press OK on the remote for fullscreen.')}</p>
            <button type="button" className="btn primary full" onClick={() => close(true)}>
              {t('Open party controls')}
            </button>
          </>
        ) : error === expired ? (
          <button type="button" className="btn full" onClick={() => close()}>{t('Done')}</button>
        ) : member ? (
          <>
            <p>{t('This TV will join your party and play the main mix. The host still covers playback.')}</p>
            <p className="party-tv-match">{t('Check that both screens show {code}.', { code: matchCode(pairId) })}</p>
            <button type="button" className="btn primary full" disabled={disabled} onClick={approve}>
              {busy && <LoaderCircle className="spin" />}
              {t('Make TV the main stage')}
            </button>
          </>
        ) : (
          <form onSubmit={(event) => {
            event.preventDefault()
            if (/^[A-HJ-NP-Z2-9]{8}$/.test(code) && !disabled) party.join(t('Phone'), code)
          }}>
            <p>{t('Join your party on this phone first.')}</p>
            {party.error && <p role="alert">{party.error}</p>}
            <label>
              {t('Invite code')}
              <input
                className="party-code"
                placeholder="ABCD 2345"
                autoComplete="off"
                autoCapitalize="characters"
                value={code}
                onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[-\s]/g, '').slice(0, 8))}
              />
            </label>
            <button className="btn primary full" disabled={disabled || !/^[A-HJ-NP-Z2-9]{8}$/.test(code)}>
              {t('Join party')}
            </button>
          </form>
        )}
      </div>
    </dialog>
  )
}
