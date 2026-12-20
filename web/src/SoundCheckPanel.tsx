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

type Status = { message?: MessageKey; active?: boolean; saved?: { before: number; after: number } }
const interrupted = 'Sound check interrupted. Try again.'
export function SoundCheck({ engine, party }: { engine: CheckEngine; party: Party }) {
  const { room } = party
  const current = useRef<AbortController | null>(null)
  const [status, setStatus] = useState<Status>({})
  const muted = !room?.volume
  const ready = room?.stageTiming?.soundMs !== undefined && !party.offline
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
  }, [room?.track.revision, room?.main, room?.stageTiming?.soundMs, party.advance, muted, ready])

  async function begin() {
    if (current.current) return
    const controller = new AbortController()
    current.current = controller
    controller.signal.onabort = () => { if (current.current === controller) stop(interrupted) }
    setStatus({ active: true, message: 'Allow microphone access for the sound check.' })
    try {
      const ms = await checkSound(engine, party, controller, () => {
        setStatus({ active: true, message: 'Listening for both sets of tones…' })
      })
      if (current.current !== controller) return
      if (ms === null) return stop('Could not hear both sets of tones clearly. Move closer and try again.')
      current.current = null
      party.adjust(-ms)
      setStatus({ saved: { before: party.advance, after: -ms } })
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
  const saved = status.saved?.after === party.advance ? status.saved : undefined
  const disabled = !supported || playing || muted || !ready
  const help = !supported ? t('Use HTTPS and a browser with microphone support.')
    : playing ? t('Pause the song to check sound.')
    : muted ? t('Turn up the main stage volume.')
    : !ready ? t('Waiting for the main stage…')
    : status.message ? t(status.message)
    : saved ? t('This device · {offset} ms', { offset: (saved.after < 0 ? '+' : '') + -saved.after })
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
