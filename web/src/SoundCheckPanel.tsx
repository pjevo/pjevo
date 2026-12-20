import { AudioLines, Square } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { t, type MessageKey } from './i18n'
import { checkSound, tones, type CheckEngine } from './soundCheckAudio'
import type { Party } from './useParty'

// Mounted even when a TV is showing only lyrics. Only the person who taps
// Check sound opens a microphone. The main stage plays a short reference.
export function useStageSoundCheck(engine: CheckEngine, party: Party) {
  const { room, now } = party
  const at = room && room.main === party.self && !room.track.playing && room.volume > 0
    ? room.soundCheck?.at : undefined
  useEffect(() => {
    if (!room || !at || at < now()) return
    const controller = new AbortController()
    const { signal } = controller
    const stop = () => controller.abort()
    const timer = window.setTimeout(stop, at - now() + 3000)
    async function play(volume: number, when: number) {
      const ctx = engine.context()
      if (ctx.state !== 'running') await ctx.resume()
      signal.throwIfAborted()
      engine.devices.addEventListener('change', stop, { signal })
      ctx.addEventListener('statechange', stop, { signal })
      tones(engine, 'stage', when, now, volume, signal)
    }
    // A locked or late stage produces no reliable match on the phone.
    void play(room.volume, at).catch(stop)
    return () => { clearTimeout(timer); stop() }
  }, [engine, at, now])
}

type Status = { message?: MessageKey; active?: boolean; saved?: { before: number; after: number; id: string } }
const interrupted = 'Sound check interrupted. Try again.'
export function SoundCheck({ engine, party }: { engine: CheckEngine; party: Party }) {
  const { room } = party
  const current = useRef<AbortController | null>(null)
  const latest = useRef(party)
  const measuring = useRef<string | undefined>(undefined)
  const [status, setStatus] = useState<Status>({})
  const muted = !room?.volume
  const ready = !!party.calibration.id && !!room?.stageOutput && room.stageTiming?.soundMs !== undefined && !party.offline
  const playing = room?.track.playing
  const supported = !!navigator.mediaDevices?.getUserMedia && typeof AudioWorkletNode !== 'undefined'
  function stop(message?: MessageKey) {
    const check = current.current
    current.current = null
    check?.abort()
    setStatus({ message })
  }
  useLayoutEffect(() => {
    const leave = () => { if (current.current) stop(interrupted) }
    const hide = () => { if (document.hidden) leave() }
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('pagehide', leave)
    return () => {
      document.removeEventListener('visibilitychange', hide)
      window.removeEventListener('pagehide', leave)
      const check = current.current
      current.current = null
      check?.abort()
    }
  }, [])
  useLayoutEffect(() => {
    if (current.current) stop(interrupted)
  }, [room?.track.revision, room?.main, room?.stageTiming?.soundMs, muted, ready])
  useLayoutEffect(() => {
    const previous = latest.current
    latest.current = party
    if (current.current && measuring.current &&
        (measuring.current !== party.calibration.id ||
          (previous.calibration.id === measuring.current && previous.advance !== party.advance))) stop(interrupted)
  })

  async function begin() {
    if (current.current) return
    const controller = new AbortController()
    measuring.current = undefined
    current.current = controller
    controller.signal.onabort = () => { if (current.current === controller) stop(interrupted) }
    setStatus({ active: true, message: 'Allow microphone access for the sound check.' })
    try {
      const ms = await checkSound(engine, party, controller, (profile) => {
        measuring.current = profile
        setStatus({ active: true, message: 'Listening for both sets of tones…' })
      })
      if (current.current !== controller) return
      const device = latest.current
      const id = device.calibration.id
      if (!id || id !== measuring.current) return stop(interrupted)
      if (ms === null) return stop('Could not hear both sets of tones clearly. Move closer and try again.')
      current.current = null
      device.adjust(-ms)
      setStatus({ saved: { id, before: device.advance, after: -ms } })
    } catch (error) {
      if (current.current !== controller) return
      stop(error === 429 ? 'Too many attempts. Try again in a minute.'
        : error instanceof DOMException && error.name === 'NotAllowedError'
          ? 'Microphone blocked. Allow microphone access in browser and system settings.'
          : error instanceof DOMException && error.name === 'NotFoundError'
            ? 'Microphone unavailable. Connect it again or select the system default.'
            : interrupted)
    } finally {
      controller.abort()
    }
  }
  const saved = status.saved?.after === party.advance && status.saved.id === party.calibration.id
    ? status.saved : undefined
  const disabled = !supported || playing || muted || !ready
  const help = !supported ? t('Use HTTPS and a browser with microphone support.')
    : playing ? t('Pause the song to check sound.')
    : muted ? t('Turn up the main stage volume.')
    : !ready ? t('Waiting for the main stage…')
    : status.message ? t(status.message)
    : saved ? t('This device · {offset} ms', { offset: (saved.after < 0 ? '+' : '') + -saved.after })
    : party.calibration.hasValue ? t('Saved timing · {offset} ms', {
      offset: (party.advance < 0 ? '+' : '') + -party.advance,
    })
    : t('The mic compares short tones from both devices. Audio stays here.')
  return (
    <div className="cp-sound-check" data-listening={status.active || undefined}>
      <button type="button" disabled={disabled && !status.active}
        onClick={() => status.active ? stop() : void begin()}>
        {status.active ? <Square size={15} fill="currentColor" /> : <AudioLines size={17} />}
        {t(status.active ? 'Cancel' : 'Check sound')}
      </button>
      <span role="status">{help}</span>
      {saved && !disabled && saved.before !== saved.after && (
        <button type="button" onClick={() => { party.adjust(saved.before); setStatus({}) }}>
          {t('Undo')}
        </button>
      )}
    </div>
  )
}
