import { memo, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Check,
  ChevronDown,
  CirclePlus,
  LoaderCircle,
  Link2,
  LogIn,
  LogOut,
  Monitor,
  PartyPopper,
  Smartphone,
  Tablet,
  Tv,
  Volume2,
  WifiOff,
  X,
} from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { metered } from './account'
import { modes, type Mode } from './calibration'
import { TimingFader } from './Fader'
import { plural, t, useLanguage } from './i18n.ts'
import type { Party } from './useParty'
import { TvCode } from './TvPairing'
import { smartTv, tvName } from './useTvStage'
import './PartyControls.css'

let tvLaunch = smartTv && location.pathname === '/' && !location.hash

function defaultName() {
  const agent = navigator.userAgent
  if (smartTv) return t('TV')
  if (/ipad|tablet|android(?!.*mobile)/i.test(agent) || (/macintosh/i.test(agent) && navigator.maxTouchPoints > 1))
    return t('Tablet')
  return t(/mobile|iphone/i.test(agent) ? 'Phone' : 'Computer')
}

function deviceIcon(name: string) {
  if (tvName(name)) return Tv
  if (/tablet|ipad/i.test(name)) return Tablet
  if (/phone|mobitel|android|pixel|galaxy/i.test(name)) return Smartphone
  return Monitor
}

function inviteCode(value: string) {
  return value.replace(/^.*#party=/i, '').toUpperCase().replace(/[-\s]/g, '').slice(0, 8)
}

const entryTabs = ['Start', 'Join'] as const

function Entry({ party, invite, fromTv }: { party: Party; invite?: string; fromTv: boolean }) {
  const [name, setName] = useState(() => fromTv ? t('TV') : defaultName())
  const [code, setCode] = useState(invite ?? '')
  const direct = invite !== undefined
  const [mode, setMode] = useState<typeof entryTabs[number]>(direct ? 'Join' : 'Start')
  const joining = mode === 'Join'
  const disabled = party.connecting || !name.trim()
  const valid = /^[A-HJ-NP-Z2-9]{8}$/.test(code)
  const invalid = /[^A-HJ-NP-Z2-9]/.test(code)
  const form = (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        if (disabled) return
        if (!joining) party.create(name.trim())
        else if (valid) party.join(name.trim(), code)
      }}
    >
      {!joining && metered() && (
        <p className="party-cost">
          {t('If you start the party, each song costs you 1 credit in total.')}
        </p>
      )}
      <label>
        {t('Device name')}
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={24}
          autoComplete="off"
          disabled={party.connecting}
        />
      </label>
      {!joining ? (
        <button className="btn primary full" disabled={disabled}>
          {t('Start a party')}
        </button>
      ) : (
        <div className="party-join">
          <label>
            {t('Invite code')}
            <input
              className="party-code"
              value={code}
              placeholder="ABCD 2345"
              onChange={(e) => setCode(inviteCode(e.target.value))}
              autoCapitalize="characters"
              enterKeyHint="go"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={invalid}
              aria-describedby={invalid ? 'party-code-help' : undefined}
              disabled={party.connecting}
            />
          </label>
          <button className="btn primary" disabled={disabled || !valid}>
            {t('Join party')}
          </button>
        </div>
      )}
      {joining && invalid && (
        <p id="party-code-help" role="alert">
          {t('Invite codes never include I, O, 1 or 0. Check the code and try again.')}
        </p>
      )}
    </form>
  )
  if (direct) return form
  return (
    <>
      <div
        className="party-tabs"
        role="tablist"
        aria-labelledby="party-heading"
        onKeyDown={(event) => {
          const { key, currentTarget } = event
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return
          event.preventDefault()
          const first = key === 'Home' || (key !== 'End' && joining)
          const tab = currentTarget.children[first ? 0 : 1] as HTMLButtonElement
          tab.focus()
          tab.click()
        }}
      >
        {entryTabs.map((tab) => (
          <button
            key={tab}
            type="button"
            className="btn"
            role="tab"
            id={'party-tab-' + tab}
            aria-selected={mode === tab}
            aria-controls={'party-panel-' + tab}
            tabIndex={mode === tab ? 0 : -1}
            disabled={party.connecting}
            onClick={() => {
              if (mode === tab) return
              party.clearError()
              setMode(tab)
            }}
          >
            {tab === 'Start' ? <CirclePlus aria-hidden="true" /> : <LogIn aria-hidden="true" />}
            {t(tab)}
          </button>
        ))}
      </div>
      {entryTabs.map((tab) => (
        <div
          key={tab}
          id={'party-panel-' + tab}
          role="tabpanel"
          aria-labelledby={'party-tab-' + tab}
          hidden={mode !== tab}
        >
          {mode === tab && form}
        </div>
      ))}
    </>
  )
}

function Invite({ code }: { code: string }) {
  const url = location.origin + '/#party=' + code
  const [copy, setCopy] = useState<'copied' | 'manual'>()
  useEffect(() => {
    if (copy !== 'copied') return
    const timeout = window.setTimeout(() => setCopy(undefined), 2200)
    return () => clearTimeout(timeout)
  }, [copy])

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(url)
      setCopy('copied')
    } catch {
      setCopy('manual')
    }
  }

  return (
    <>
      <p>{t('Scan the QR code or enter the code at {address}.', { address: location.host + '/join' })}</p>
      <div className="party-invite">
        <QRCodeSVG value={url} title={t('Scan to join the party')} level="M" marginSize={4} size={148} />
        <div>
          <small>{t('Invite code')}</small>
          <strong className="party-code">{code.slice(0, 4)} {code.slice(4)}</strong>
          <button type="button" className="btn compact" onClick={copyLink} aria-live="polite">
            {copy === 'copied' ? <Check /> : <Link2 />}
            {t(copy === 'copied' ? 'Copied' : 'Copy invite link')}
          </button>
        </div>
      </div>
      {copy === 'manual' && (
        <input
          readOnly
          autoFocus
          aria-label={t('Invite link')}
          value={url}
          onFocus={(event) => event.target.select()}
        />
      )}
    </>
  )
}

function PartyControls({ party }: { party: Party }) {
  useLanguage()
  const { room, self, offline, error, connecting, restoring } = party
  const [invite, setInvite] = useState<string>()
  const [tvMode, setTvMode] = useState<'pair' | 'manual'>()
  const tv = tvMode === 'pair'
  const [open, setOpen] = useState(false)
  const [ending, setEnding] = useState(false)
  const confirming = ending && room?.isHost
  const dialog = useRef<HTMLDialogElement>(null)
  const endButton = useRef<HTMLButtonElement>(null)
  // Several guests may keep the same default name, such as “Phone”.
  const devices = room?.devices.map(({ name, id }, _, all) => {
    const same = all.filter((device) => device.name === name)
    if (same.length > 1) name += ' ' + (same.findIndex((device) => device.id === id) + 1)
    return { name, id }
  }) ?? []
  const stage = devices.find((device) => device.id === room?.main)
  const others = devices.filter((device) => device.id !== room?.main)
  const count = devices.length

  useEffect(() => {
    setEnding(false)
    const launch = tvLaunch
    tvLaunch = false
    // Keep the invitation on screen for the creator. Guests see the song.
    if (room) {
      if (tv || self !== room.main) close()
      return
    }
    if (/^\/tv\/?$/.test(location.pathname) || (launch && !restoring && !party.pairing)) {
      setTvMode('pair')
      setOpen(true)
    }
    // Keep the code in the URL fragment until the form takes over. The
    // confirmation gesture also enables audio on mobile and TV browsers.
    function scan() {
      const join = location.pathname === '/join' || location.pathname === '/join/'
      const link = location.hash.startsWith('#party=')
      if (!join && !link) return
      const code = link ? inviteCode(location.hash) : ''
      history.replaceState(history.state, '', join ? '/' : location.pathname + location.search)
      setTvMode(undefined)
      setInvite(code)
      setOpen(true)
    }
    scan()
    window.addEventListener('hashchange', scan)
    return () => window.removeEventListener('hashchange', scan)
  }, [room?.code])

  useEffect(() => {
    if (!open) return
    const panel = dialog.current!
    panel.showModal()
    if (tv) panel.querySelector<HTMLElement>('#party-heading')?.focus()
    else if (invite !== undefined)
      panel.querySelector<HTMLElement>(invite ? '.party-join button' : 'input.party-code')?.focus()
    return () => panel.close()
  }, [open, invite, tv])

  function close() {
    if (tv && /^\/tv\/?$/.test(location.pathname)) history.replaceState(history.state, '', '/')
    party.dismissInvite()
    if (!room) party.clearError()
    setOpen(false)
    setInvite(undefined)
    setTvMode(undefined)
    setEnding(false)
  }

  function cancelEnd() {
    setEnding(false)
    requestAnimationFrame(() => endButton.current?.focus())
  }

  async function depart() {
    const success = await (confirming ? party.end() : party.leave())
    if (success) close()
  }

  const label = [
    t('Party'),
    stage && plural(count, '{count} device', '{count} devices'),
    stage && t('Main stage') + ' · ' + stage.name,
    ...others.map((device) => device.name),
    offline || restoring ? t('Reconnecting…') : error,
  ].filter(Boolean).join(' · ')
  const Icon = offline ? WifiOff : restoring ? LoaderCircle : PartyPopper
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)
  const showControls = !restoring && !confirming
  return (
    <>
      <button
        type="button"
        className="party-trigger"
        data-active={!!room || undefined}
        data-warning={offline || !!error || undefined}
        title={label}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <Icon size={20} aria-hidden="true" className={restoring && !offline ? 'spin' : undefined} />
        <span className="party-label">{restoring ? t('Reconnecting…') : stage?.name ?? t('Party')}</span>
        {!!others.length && (
          <span className="party-peers">
            {others.slice(0, 3).map((device) => {
              const Device = deviceIcon(device.name)
              return <Device key={device.id} size={15} />
            })}
            {others.length > 3 && '+' + (others.length - 3)}
          </span>
        )}
        {count > 0 && <b key={count}>{count}</b>}
      </button>
      {open && createPortal(
        <dialog
          ref={dialog}
          className="modal party-panel"
          data-join={invite !== undefined && !room && !tv || undefined}
          data-tv={tv && !room || undefined}
          aria-labelledby="party-heading"
          aria-describedby={confirming ? 'party-end-note' : undefined}
          onCancel={(event) => {
            if (!confirming) return close()
            event.preventDefault()
            if (!connecting) cancelEnd()
          }}
          onKeyDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            if (e.target === dialog.current) close()
          }}
        >
          <div className="inside">
            <div className="between">
              <h2 id="party-heading" tabIndex={tv ? -1 : undefined}>
                {connecting || restoring
                  ? <LoaderCircle aria-hidden="true" className="spin" />
                  : tv ? <Tv aria-hidden="true" /> : <PartyPopper aria-hidden="true" />}
                {t(tv ? 'Pair this TV' : confirming ? 'End party?' : invite !== undefined && !room ? 'Join party' : 'Party')}
              </h2>
              <button type="button" className="icon" aria-label={t('Close dialog')} onClick={close}>
                <X />
              </button>
            </div>
            {(offline || restoring) && <p role="status">{t('Reconnecting…')}</p>}
            {error && <p role="alert">{error}</p>}
            {restoring && offline && (
              <button type="button" className="btn" onClick={party.cancelRestore}>
                {t('Stop reconnecting')}
              </button>
            )}
            {confirming && (
              <>
                <p id="party-end-note">{t('Playback will stop on every device and the invite code will expire.')}</p>
                <div className="between party-actions">
                  <button type="button" className="btn" autoFocus disabled={connecting} onClick={cancelEnd}>
                    {t('Cancel')}
                  </button>
                  <button type="button" className="btn party-end" disabled={connecting} onClick={depart}>
                    {t('End for everyone')}
                  </button>
                </div>
              </>
            )}
            {showControls && (room ? <Invite code={room.code} /> : tv ? (
              <TvCode party={party} manual={() => {
                party.clearError()
                if (/^\/tv\/?$/.test(location.pathname)) history.replaceState(history.state, '', '/')
                setTvMode('manual')
                setInvite('')
              }} />
            ) : (
              <>
                <Entry key={invite} party={party} invite={invite} fromTv={tvMode === 'manual'} />
                {!invite && (
                  <button type="button" className="btn full party-tv-launch" disabled={connecting}
                    onClick={() => {
                      party.clearError()
                      setTvMode('pair')
                    }}
                  >
                    <Tv aria-hidden="true" /> {t('Pair this TV')}
                  </button>
                )}
              </>
            ))}
            {showControls && local && (
              <p className="party-local">
                {t('This address only works on this device. To connect a phone or TV, open Pjevo at an address both devices can reach.')}
              </p>
            )}
            {showControls && room && (
              <>
                <div className="party-timing">
                  <label className="party-profile">
                    {t('Timing profile')}
                    <span className="dv-select">
                      <select
                        aria-label={t('Timing profile')}
                        value={party.calibration.mode}
                        disabled={!party.calibration.id}
                        onChange={(e) => party.calibration.choose(e.target.value as Mode)}
                      >
                        {Object.entries(modes).map(([key, name]) => (
                          <option key={key} value={key}>
                            {t(name)}{key === 'auto' && party.calibration.label ? ' · ' + party.calibration.label : ''}
                          </option>
                        ))}
                      </select>
                      <ChevronDown size={17} aria-hidden="true" />
                    </span>
                  </label>
                  <TimingFader
                    resetLabel={t('Reset sound timing')}
                    left={t('Sound timing')}
                    value={-party.advance}
                    onChange={(value) => party.adjust(-value)}
                  />
                </div>
                <h3>{t('Connected devices')} · {count}</h3>
                <ul aria-live="polite">
                  {devices.map(({ id, name }) => {
                    const Device = deviceIcon(name)
                    return (
                      <li key={id}>
                        <Device size={20} aria-hidden="true" />
                        <div className="grow">
                          <strong dir="auto">{name}</strong>
                          {id === self && <small>{t('This device')}</small>}
                        </div>
                        {id === room.main ? (
                          <span className="party-main">
                            <Volume2 size={16} aria-hidden="true" /> {t('Main stage')}
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="btn compact"
                            aria-label={t('Make {device} the main stage', { device: name })}
                            disabled={connecting || offline}
                            onClick={() => party.transfer(id)}
                          >
                            {t('Make main')}
                          </button>
                        )}
                      </li>
                    )
                  })}
                </ul>
                <div className="between party-actions" data-host={room.isHost || undefined}>
                  <button
                    type="button"
                    className="party-leave"
                    disabled={connecting}
                    onClick={depart}
                  >
                    <LogOut size={17} /> {t('Leave party')}
                  </button>
                  {room.isHost && (
                    <button
                      type="button"
                      className="party-end"
                      ref={endButton}
                      disabled={connecting}
                      onClick={() => setEnding(true)}
                    >
                      {t('End party')}
                    </button>
                  )}
                  <button type="button" className="btn primary" onClick={close}>{t('Done')}</button>
                </div>
              </>
            )}
          </div>
        </dialog>,
        document.body,
      )}
    </>
  )
}

export default memo(PartyControls)
