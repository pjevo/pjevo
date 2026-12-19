import { t, type MessageKey } from './i18n.ts'
import { useId, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, Mic, Square } from 'lucide-react'
import { rememberDevice } from './DeviceAudio'
import { playerLabels } from './players'
import { partColor } from './lyricParts'
import { pitchHz } from './vocalPitch'
import './VoiceCheck.css'

type Props = { names: string[]; onPitch: (player: number, hz: number) => void }
type Status = { error?: boolean; listening?: boolean } & ({ message: MessageKey } | { hz: number })
const idle: Status = { message: 'Pause the music and hum for 3s. Only the pitch is saved.' }

// Reject isolated detections, octave errors and pitches that never settle.
function reference(samples: number[]) {
  if (samples.length < 8) return
  samples.sort((a, b) => a - b)
  const median = samples[Math.floor(samples.length / 2)]
  const steady = samples.filter((hz) => Math.abs(12 * Math.log2(hz / median)) < 2)
  if (steady.length >= 8 && steady.length > samples.length / 2)
    return Math.round(steady[Math.floor(steady.length / 2)])
}

function problem(error: unknown): MessageKey {
  switch ((error as Error)?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Microphone blocked. Allow microphone access in browser and system settings.'
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'Microphone unavailable. Choose a connected mic in Audio devices.'
    default:
      return 'Could not open the mic. Check Audio devices and try again.'
  }
}

export default function VoiceCheck({ names, onPitch }: Props) {
  const hint = useId()
  const root = useRef<HTMLDivElement>(null)
  const stop = useRef<(() => void) | null>(null)
  const save = useRef(onPitch)
  save.current = onPitch
  const [player, setPlayer] = useState(1)
  const [status, setStatus] = useState<Status>(idle)
  const busy = !!stop.current
  // Only edits to the roster should end a check, not translated default names.
  const roster = JSON.stringify(names)
  const labels = playerLabels(names)

  function cancel() {
    stop.current?.()
    setStatus(idle)
  }

  useLayoutEffect(() => {
    setStatus(idle)
    setPlayer((i) => Math.min(i, names.length))
    const panels: HTMLDetailsElement[] = []
    for (let el = root.current?.parentElement; el; el = el.parentElement)
      if (el instanceof HTMLDetailsElement) panels.push(el)
    function hide() {
      if (document.hidden || panels.some((el) => !el.open)) cancel()
    }
    panels.forEach((el) => el.addEventListener('toggle', hide))
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('pagehide', cancel)
    return () => {
      panels.forEach((el) => el.removeEventListener('toggle', hide))
      document.removeEventListener('visibilitychange', hide)
      window.removeEventListener('pagehide', cancel)
      stop.current?.()
    }
  }, [roster])

  async function check() {
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext) {
      setStatus({
        error: true,
        message: 'Microphone access requires a supported browser on localhost or HTTPS.',
      })
      return
    }
    let stream: MediaStream | undefined
    let ctx: AudioContext | undefined
    let source: MediaStreamAudioSourceNode | undefined
    let timer: number, sampler: number
    function release() {
      stop.current = null
      clearInterval(sampler)
      clearTimeout(timer)
      stream?.getTracks().forEach((track) => track.stop())
      source?.disconnect()
      void ctx?.close().catch(() => {})
    }
    function fail(message: MessageKey) {
      if (stop.current !== release) return
      release()
      setStatus({ message, error: true })
    }
    stop.current = release
    setStatus({ message: 'Allow microphone access to start the pitch check.' })
    try {
      // Keep this graph completely separate from playback and any live monitor.
      ctx = new AudioContext()
      if (ctx.state !== 'running') void ctx.resume().catch((e) => fail(problem(e)))
      const device = rememberDevice('input')
      const received = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: device ? { exact: device } : undefined,
          channelCount: 1,
          autoGainControl: false,
          noiseSuppression: false,
          echoCancellation: false,
        },
        video: false,
      })
      // A browser permission prompt can outlive the panel or even the song.
      if (stop.current !== release) {
        received.getTracks().forEach((track) => track.stop())
        return
      }
      stream = received
      stream.getAudioTracks()[0].onended = () =>
        fail('Microphone disconnected. Check Audio devices.')
      source = ctx.createMediaStreamSource(stream)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 4096
      source.connect(analyser)
      const frame = new Float32Array(analyser.fftSize)
      const samples: number[] = []
      const rate = ctx.sampleRate
      setStatus({ listening: true, message: 'Listening for 3s. Hum one steady note now.' })
      sampler = window.setInterval(() => {
        analyser.getFloatTimeDomainData(frame)
        const hz = pitchHz(frame, rate)
        if (hz && Number.isFinite(hz)) samples.push(hz)
      }, 90)
      timer = window.setTimeout(() => {
        if (stop.current !== release) return
        const hz = reference(samples)
        if (!hz)
          return fail('No steady note detected. Try again closer to the mic in a quiet room.')
        release()
        setStatus({ hz })
        save.current(player, hz)
      }, 3000)
    } catch (error) {
      fail(problem(error))
    }
  }

  return (
    <div className="cp-voice-check" ref={root}>
      <div className="cp-voice-choice" style={{ color: partColor(player) }}>
        <select
          aria-label={t('Player for pitch check')}
          disabled={busy}
          value={player}
          onChange={(e) => {
            setPlayer(Number(e.target.value))
            setStatus(idle)
          }}
        >
          {labels.map((name, i) => (
            <option key={i} value={i + 1}>
              {name}
            </option>
          ))}
        </select>
        <ChevronDown size={14} aria-hidden="true" />
      </div>
      <button
        type="button"
        aria-label={t(busy ? 'Cancel pitch check' : 'Check pitch')}
        aria-describedby={hint}
        data-listening={status.listening}
        onClick={busy ? cancel : check}
      >
        {busy ? <Square size={12} fill="currentColor" /> : <Mic size={14} />}
        {t(busy ? 'Cancel' : 'Check pitch')}
      </button>
      <div id={hint} className="cp-voice-status" role={status.error ? 'alert' : 'status'}>
        {'hz' in status ? labels[player - 1] + ' · ' + status.hz + ' Hz' : t(status.message)}
      </div>
    </div>
  )
}
