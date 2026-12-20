import { t, useLanguage, type MessageKey } from './i18n.ts'
import { createPortal } from 'react-dom'
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  AudioLines,
  ChevronDown,
  Headphones,
  Mic,
  MicOff,
  RefreshCw,
  Square,
  Volume2,
  X,
} from 'lucide-react'
import { DeviceAudio, rememberDevice } from './DeviceAudio'
import type { useScreenWakeLock } from './useScreenWakeLock'
import './Devices.css'

type Props = {
  engine: { ctx: AudioContext | null; context: () => AudioContext; devices: DeviceAudio }
  stage: boolean
  outlet?: HTMLElement | null
  screen?: ReturnType<typeof useScreenWakeLock>
  open?: boolean
  onToggle?: () => void
}
type MicMode = 'off' | 'waiting' | 'test' | 'live'
const micStatus = { off: 'Mic off', waiting: 'Waiting…', test: 'Testing', live: 'Live' } as const
type Devices = MediaDevices & { selectAudioOutput?: () => Promise<MediaDeviceInfo> }

function micError(error: unknown): MessageKey {
  switch ((error as Error).name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Microphone access was denied. Allow it in your browser’s site settings and your system’s privacy settings.'
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'Microphone unavailable. Connect it again or select the system default.'
    case 'NotReadableError':
      return 'Could not open this microphone. Check whether another app is using it.'
    default:
      return 'Could not start the microphone. Check your device and try again.'
  }
}

export function DeviceButton({ onClick, expanded }: { onClick: () => void; expanded?: boolean }) {
  return (
    <button
      className="cp-icon cp-devices"
      title={t('Audio devices')}
      aria-label={t('Audio devices')}
      aria-haspopup={expanded === undefined ? undefined : 'dialog'}
      aria-expanded={expanded}
      onClick={onClick}
    >
      <Headphones />
    </button>
  )
}

function DeviceControls({ engine, stage, outlet, open, onToggle, screen }: Props) {
  useLanguage()
  const router = engine.devices
  const media: Devices | undefined = navigator.mediaDevices
  const dialog = useRef<HTMLDialogElement>(null)
  const [localOpen, setLocalOpen] = useState(false)
  const visible = stage ? !!outlet : (open ?? localOpen)
  const panelOpen = useRef(false)
  const isOpen = () => panelOpen.current
  const meter = useRef<HTMLMeterElement>(null)
  const [mode, setMode] = useState<MicMode>('off')
  const [input, setInput] = useState(() => rememberDevice('input'))
  const [list, setList] = useState<MediaDeviceInfo[]>([])
  const [gain, setGain] = useState(20)
  const [error, setError] = useState<MessageKey | ''>('')
  const [info, setInfo] = useState<MessageKey | ''>('')
  const [tone, setTone] = useState(false)
  const [, render] = useState(0)
  const mic = useRef<{
    stream: MediaStream
    source: MediaStreamAudioSourceNode
    meter: AnalyserNode
    gain?: GainNode
  } | null>(null)
  const version = useRef(0),
    frame = useRef(0),
    toneVersion = useRef(0),
    test = useRef<{ oscillator: OscillatorNode; bus: GainNode } | null>(null)
  const live = mode === 'live',
    testing = mode === 'test',
    pending = mode === 'waiting'
  const choices = (kind: string) =>
    list.filter((d) => d.kind === kind && d.deviceId && d.deviceId !== 'default')
  const outputs = choices('audiooutput'),
    inputs = choices('audioinput')

  function stopMic() {
    ++version.current
    cancelAnimationFrame(frame.current)
    if (meter.current) meter.current.value = 0
    const current = mic.current
    mic.current = null
    if (current) {
      current.source.disconnect()
      current.meter.disconnect()
      current.gain?.disconnect()
      current.stream.getTracks().forEach((t) => {
        t.onended = null
        t.stop()
      })
    }
    setMode('off')
  }

  async function refresh() {
    if (!media?.enumerateDevices) return
    try {
      const current = await media.enumerateDevices()
      setList(current)
      setInput((value) => {
        if (
          value &&
          current.some((d) => d.kind === 'audioinput' && d.deviceId) &&
          !current.some((d) => d.kind === 'audioinput' && d.deviceId === value)
        )
          return ''
        return value
      })
    } catch {
      setError('Could not list audio devices. Check the browser’s site permissions.')
    }
  }

  function stopTone() {
    ++toneVersion.current
    if (test.current) {
      const { oscillator, bus } = test.current
      test.current = null
      oscillator.onended = null
      oscillator.stop()
      oscillator.disconnect()
      bus.disconnect()
    }
    setTone(false)
  }

  useEffect(() => {
    const update = () => render((n) => n + 1)
    const devicesChanged = () => {
      if (isOpen()) void refresh()
      if (mic.current?.gain) {
        stopMic()
        setInfo('Audio devices changed. Check your headphones before restarting the mic.')
      }
    }
    const stopAudio = () => {
      stopMic()
      stopTone()
    }
    const hide = () => {
      if (document.hidden) stopAudio()
    }
    router.addEventListener('change', update)
    media?.addEventListener?.('devicechange', devicesChanged)
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('pagehide', stopAudio)
    return () => {
      router.removeEventListener('change', update)
      media?.removeEventListener?.('devicechange', devicesChanged)
      document.removeEventListener('visibilitychange', hide)
      window.removeEventListener('pagehide', stopAudio)
      stopAudio()
    }
  }, [router, media])

  // A restored route opens the same controls as a click. Only enumerate here.
  // Capture always requires an explicit press of the test or live mic control.
  useLayoutEffect(() => {
    if (!visible) return
    const panel = dialog.current
    if (panel && !panel.open) panel.showModal()
    panelOpen.current = true
    void refresh()
    return () => {
      panelOpen.current = false
      if (panel?.open) panel.close()
      // The live mic belongs to the player. Tests belong to the open panel.
      if (!mic.current?.gain) stopMic()
      stopTone()
    }
  }, [visible, outlet])

  async function capture(next: 'test' | 'live') {
    stopMic()
    stopTone()
    const token = version.current
    setInfo('')
    setError('')
    setMode('waiting')
    try {
      const ctx = engine.context()
      if (ctx.state !== 'running') void ctx.resume().catch(() => {})
      const stream = await media!.getUserMedia({
        audio: {
          deviceId: input ? { exact: input } : undefined,
          channelCount: 1,
          autoGainControl: false,
          echoCancellation: false,
          noiseSuppression: false,
        },
        video: false,
      })
      // A late browser permission response must never reopen a closed test.
      if (version.current !== token || !isOpen() || document.hidden) {
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      try {
        const source = ctx.createMediaStreamSource(stream),
          analyser = ctx.createAnalyser()
        analyser.fftSize = 1024
        source.connect(analyser)
        const track = stream.getAudioTracks()[0]
        mic.current = { stream, source, meter: analyser }
        track.onended = () => {
          stopMic()
          setError('Microphone disconnected. Select an available input.')
          void refresh()
        }
        if (next === 'live') {
          const volume = ctx.createGain(),
            highpass = ctx.createBiquadFilter()
          highpass.type = 'highpass'
          highpass.frequency.value = 80
          volume.gain.setValueAtTime(0, ctx.currentTime)
          volume.gain.linearRampToValueAtTime(gain / 100, ctx.currentTime + 0.12)
          mic.current.gain = volume
          source.connect(highpass).connect(volume).connect(router.destination)
        }
        setMode(next)
        rememberDevice('input', input)
        void refresh()
        const data = new Float32Array(analyser.fftSize)
        const tick = () => {
          if (token !== version.current) return
          if (isOpen() && meter.current) {
            analyser.getFloatTimeDomainData(data)
            let sum = 0
            for (const x of data) sum += x * x
            const db = 10 * Math.log10(sum / data.length + 1e-10)
            meter.current.value = Math.min(100, Math.max(0, (db + 60) / 0.6))
          }
          frame.current = requestAnimationFrame(tick)
        }
        tick()
      } catch (e) {
        stream.getTracks().forEach((t) => t.stop())
        throw e
      }
    } catch (e) {
      if (version.current !== token) return
      stopMic()
      setError(micError(e))
    }
  }

  async function playTone() {
    setError('')
    stopTone()
    const token = toneVersion.current
    try {
      const ctx = engine.context()
      if (ctx.state !== 'running') await ctx.resume()
      if (!isOpen() || token !== toneVersion.current) return
      const oscillator = ctx.createOscillator(),
        bus = ctx.createGain(),
        t = ctx.currentTime
      oscillator.connect(bus).connect(router.destination)
      bus.gain.value = 0
      for (const [index, note] of [392, 523.25].entries()) {
        const at = t + 0.32 * index
        oscillator.frequency.setValueAtTime(note, at)
        bus.gain.setValueAtTime(0, at)
        bus.gain.linearRampToValueAtTime(0.055, at + 0.018)
        bus.gain.exponentialRampToValueAtTime(0.0001, at + 0.3)
      }
      oscillator.onended = () => {
        test.current = null
        oscillator.disconnect()
        bus.disconnect()
        setTone(false)
      }
      oscillator.start(t)
      test.current = { oscillator, bus }
      setTone(true)
      oscillator.stop(t + 0.65)
    } catch {
      if (token !== toneVersion.current) return
      stopTone()
      setError('Playback failed. Check your system audio settings.')
    }
  }

  async function chooseOutput(id: string) {
    stopTone()
    setError('')
    if (live || pending) {
      stopMic()
      setInfo(
        'Mic stopped while switching speakers. Check your headphones before enabling it again.',
      )
    }
    if (id === ':choose') {
      try {
        const device = await media!.selectAudioOutput!()
        if (!isOpen()) return
        id = device.deviceId
        void refresh()
      } catch {
        setError('No new speaker selected. Check the browser’s speaker permission.')
        return
      }
    }
    await router.route(id)
  }

  function toggle() {
    if (!visible) engine.context()
    if (!stage && !onToggle) setLocalOpen(!visible)
    onToggle?.()
  }
  const content = (
    <div className="dv-content">
      <div className="dv-row dv-title">
        <h2 id="dv-title">
          {stage && <Headphones size={17} />} {t('Audio devices')}
        </h2>
        <button className="cp-icon" onClick={toggle} aria-label={t('Close audio devices')}>
          <X />
        </button>
      </div>
      <section>
        <div className="dv-row">
          <label htmlFor="dv-out">
            <Volume2 size={18} />
            {t('Speakers')}
          </label>
          <button className="dv-action" disabled={tone || router.switching} onClick={playTone}>
            <AudioLines size={16} />
            {t(tone ? 'Playing…' : 'Test speakers')}
          </button>
        </div>
        <div className="dv-select">
          <select
            id="dv-out"
            value={router.output}
            disabled={!router.canRoute || router.switching}
            onChange={(e) => void chooseOutput(e.target.value)}
          >
            <option value="">{t('System default')}</option>
            {router.output && !outputs.some((d) => d.deviceId === router.output) && (
              <option value={router.output}>{t('Selected speaker')}</option>
            )}
            {outputs.map((d, i) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label || t('Speaker {number}', { number: i + 1 })}
              </option>
            ))}
            {typeof media?.selectAudioOutput === 'function' && (
              <option value=":choose">{t('Choose another speaker…')}</option>
            )}
          </select>
          <ChevronDown size={17} />
        </div>
        {router.problem && <p role="alert">{t(router.problem)}</p>}
      </section>
      <section>
        <div className="dv-row">
          <label htmlFor="dv-mic">
            <Mic size={18} />
            {t('Microphone')}
          </label>
          <button
            className="dv-action"
            disabled={!media?.getUserMedia}
            onClick={() => (mode === 'off' ? void capture('test') : stopMic())}
          >
            {mode !== 'off' && <Square size={11} fill="currentColor" />}
            {t(live ? 'Stop mic' : testing ? 'Stop test' : pending ? 'Cancel' : 'Test microphone')}
          </button>
        </div>
        <div className="dv-select">
          <select
            id="dv-mic"
            value={input}
            disabled={!media?.getUserMedia || pending}
            onChange={(e) => {
              stopMic()
              setInput(e.target.value)
              rememberDevice('input', e.target.value)
              setError('')
              setInfo('')
            }}
          >
            <option value="">{t('System default')}</option>
            {input && !inputs.some((d) => d.deviceId === input) && (
              <option value={input}>{t('Saved microphone')}</option>
            )}
            {inputs.map((d, i) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label || t('Microphone {number}', { number: i + 1 })}
              </option>
            ))}
          </select>
          <ChevronDown size={17} />
        </div>
        <div className="dv-row dv-meter">
          <meter min="0" max="100" ref={meter} aria-label={t('Microphone input level')} />
          <span aria-live="polite">
            {t(typeof media?.getUserMedia === 'function' ? micStatus[mode] : 'Unavailable')}
          </span>
        </div>
        {error && <p role="alert">{t(error)}</p>}
        {info && <p role="status">{t(info)}</p>}
      </section>
      {stage && typeof media?.getUserMedia === 'function' && (
        <section>
          <div className="dv-row">
            <label htmlFor="dv-live">{t('Use mic while singing')}</label>
            <button
              className="dv-toggle"
              role="switch"
              id="dv-live"
              aria-label={t('Use mic while singing')}
              aria-checked={live}
              disabled={pending || router.switching}
              onClick={() => (live ? stopMic() : void capture('live'))}
            >
              <span />
            </button>
          </div>
          {live && (
            <div className="dv-row dv-gain">
              <label htmlFor="dv-gain">{t('Mic level')}</label>
              <input
                id="dv-gain"
                type="range"
                min="0"
                max="65"
                value={gain}
                onChange={(e) => {
                  const v = Number(e.target.value)
                  setGain(v)
                  mic.current?.gain?.gain.setTargetAtTime(
                    v / 100,
                    engine.context().currentTime,
                    0.02,
                  )
                }}
              />
              <output>{gain}%</output>
            </div>
          )}
        </section>
      )}
      {screen && (
        <section>
          <div className="dv-row">
            <label htmlFor="dv-screen">{t('Keep screen on')}</label>
            <button
              className="dv-toggle"
              role="switch"
              id="dv-screen"
              aria-checked={screen.enabled}
              onClick={screen.toggle}
            >
              <span />
            </button>
          </div>
          {screen.denied && <p role="status">{t('The browser couldn’t keep the screen on.')}</p>}
        </section>
      )}
      <div className="dv-row dv-foot">
        <button className="dv-refresh" onClick={() => void refresh()}>
          <RefreshCw size={15} />
          {t('Refresh devices')}
        </button>
        <button className="dv-done" onClick={toggle}>
          {t('Done')}
        </button>
      </div>
    </div>
  )
  return (
    <>
      {live && (
        <button
          className="cp-live"
          aria-label={t('Stop live microphone')}
          title={t('Stop live microphone')}
          onClick={stopMic}
        >
          <MicOff size={16} /> <span>{t('Mic on')}</span>
        </button>
      )}
      {!stage && <DeviceButton expanded={visible} onClick={toggle} />}
      {stage ? (
        outlet && createPortal(content, outlet)
      ) : (
        <dialog
          className="dv-panel"
          ref={dialog}
          aria-labelledby="dv-title"
          onCancel={(e) => {
            e.preventDefault()
            toggle()
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) toggle()
          }}
        >
          {content}
        </dialog>
      )}
    </>
  )
}
export default memo(DeviceControls)
