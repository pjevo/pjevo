import { useEffect, useRef } from 'react'
import type { Song } from './types'

type Action = 'play' | 'pause' | 'stop' | 'nexttrack' | 'previoustrack' | 'toggle'
type Input = 'keyboard' | 'session'
type Controls = {
  song: Song | null
  hasNext: boolean
  playing: boolean
  time: number
  duration: number
  position: () => number
  seek: (time: number) => void
  execute: (action: Action) => void
}
const keys = new Map<string, Action>([
  ['MediaPlayPause', 'toggle'],
  ['MediaPlay', 'play'],
  ['MediaPause', 'pause'],
  ['MediaStop', 'stop'],
  ['MediaTrackNext', 'nexttrack'],
  ['MediaNextTrack', 'nexttrack'],
  ['MediaTrackPrevious', 'previoustrack'],
  ['MediaPreviousTrack', 'previoustrack'],
  ['Play', 'play'],
  ['Pause', 'pause'],
])
const legacy = new Map<number, Action>([
  [176, 'nexttrack'],
  [177, 'previoustrack'],
  [178, 'stop'],
  [179, 'toggle'],
])

// Some browsers only expose system transport controls for a playing HTML media
// element. This local silent loop follows Web Audio and never carries the mix,
// so the stems, microphone, and output device all stay on the original clock.
function sessionElement() {
  const size = 8 * 8000
  const bytes = new Uint8Array(44 + size)
  const header = new DataView(bytes.buffer)
  for (const [at, text] of [
    [0, 'RIFF'],
    [8, 'WAVEfmt '],
    [36, 'data'],
  ] as const)
    bytes.set(new TextEncoder().encode(text), at)
  header.setUint32(4, size + 36, true)
  header.setUint32(16, 16, true)
  header.setUint16(20, 1, true)
  header.setUint16(22, 1, true)
  header.setUint32(24, 8000, true)
  header.setUint32(28, 8000, true)
  header.setUint16(32, 1, true)
  header.setUint16(34, 8, true)
  header.setUint32(40, size, true)
  bytes.fill(128, 44)
  const audio = new Audio(URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' })))
  audio.loop = true
  return audio
}

export function useMediaControls(controls: Controls) {
  const { song, hasNext, playing, duration, time } = controls
  const id = song?.id
  const current = useRef(controls)
  current.current = controls
  const last = useRef<{ action: Action; input: Input; at: number } | null>(null)
  const sessionAudio = useRef<HTMLAudioElement | null>(null)
  useEffect(() => {
    if (!id) return
    const media = navigator.mediaSession
    function dispatch(action: Action, input: Input) {
      // One physical press may arrive as both a key event and a system action.
      // Keep successive presses from the same input fully responsive.
      const prev = last.current
      const now = performance.now()
      const playback = (cmd: Action) => cmd === 'play' || cmd === 'pause' || cmd === 'toggle'
      if (
        prev &&
        prev.input !== input &&
        now - prev.at < 220 &&
        (prev.action === action ||
          ((prev.action === 'toggle' || action === 'toggle') &&
            playback(action) &&
            playback(prev.action)))
      ) {
        last.current = null
        return
      }
      last.current = { action, input, at: now }
      current.current.execute(action)
    }
    function key(e: KeyboardEvent) {
      const action = keys.get(e.key) ?? keys.get(e.code) ?? legacy.get(e.keyCode)
      if (!action || e.defaultPrevented) return
      e.preventDefault()
      if (!e.repeat) dispatch(action, 'keyboard')
    }
    window.addEventListener('keydown', key, true)
    const bound: MediaSessionAction[] = []
    function bind(action: MediaSessionAction, handler: MediaSessionActionHandler) {
      try {
        media.setActionHandler(action, handler)
        bound.push(action)
      } catch {
        // Individual actions are optional on Safari and embedded browsers.
      }
    }
    if (typeof media?.setActionHandler === 'function') {
      for (const cmd of ['play', 'pause', 'stop', 'previoustrack', 'nexttrack'] as const) {
        if (cmd !== 'nexttrack' || hasNext) bind(cmd, () => dispatch(cmd, 'session'))
      }
      bind('seekto', ({ seekTime }) => {
        if (typeof seekTime === 'number' && Number.isFinite(seekTime))
          current.current.seek(seekTime)
      })
      for (const direction of ['seekbackward', 'seekforward'] as const)
        bind(direction, ({ seekOffset }) => {
          const step = seekOffset && Number.isFinite(seekOffset) ? seekOffset : 5
          current.current.seek(
            current.current.position() + (direction === 'seekforward' ? step : -step),
          )
        })
    }
    return () => {
      window.removeEventListener('keydown', key, true)
      for (const action of bound) {
        try {
          media.setActionHandler(action, null)
        } catch {
          /* Session ended. */
        }
      }
    }
  }, [id, hasNext])
  useEffect(() => {
    const media = navigator.mediaSession
    if (!media || !song || typeof MediaMetadata === 'undefined') return
    const { title, artist, album, cover } = song
    try {
      media.metadata = new MediaMetadata({
        title,
        artist,
        album,
        artwork: cover ? [{ src: cover }] : [],
      })
    } catch {
      return
    }
    return () => {
      media.metadata = null
    }
  }, [id, song?.cover, song?.title, song?.artist, song?.album])
  // Load the silent loop as soon as a song is chosen. WebKit can stall when
  // `play()` reaches its media process while the clip is still arriving.
  useEffect(() => {
    if (!id || typeof navigator.mediaSession?.setActionHandler !== 'function') return
    try {
      sessionAudio.current ??= sessionElement()
    } catch {
      // A host can allow Web Audio but restrict HTML media or local blobs.
    }
  }, [id])
  useEffect(() => {
    const media = navigator.mediaSession
    if (!media) return
    if (playing && id && typeof media.setActionHandler === 'function') {
      try {
        const audio = (sessionAudio.current ??= sessionElement())
        void audio.play()?.catch(() => {})
      } catch {
        // A host can allow Web Audio but restrict HTML media or local blobs.
      }
    } else sessionAudio.current?.pause()
    try {
      media.playbackState = id ? (playing ? 'playing' : 'paused') : 'none'
    } catch {
      /* Read-only host. */
    }
  }, [id, playing])
  // The host advances its clock between updates. Report the exact paused position.
  const tick = playing ? Math.floor(time) : time
  useEffect(() => {
    const media = navigator.mediaSession
    if (!media?.setPositionState) return
    try {
      if (id && duration > 0 && Number.isFinite(duration))
        media.setPositionState({
          duration,
          position: Math.min(duration, Math.max(0, current.current.position())),
          playbackRate: 1,
        })
      else media.setPositionState()
    } catch {
      /* Position reporting is optional. */
    }
  }, [id, duration, playing, tick])
  useEffect(
    () => () => {
      const audio = sessionAudio.current
      if (audio) {
        audio.pause()
        URL.revokeObjectURL(audio.src)
        sessionAudio.current = null
      }
      const media = navigator.mediaSession
      if (media) {
        try {
          media.playbackState = 'none'
          media.setPositionState?.()
        } catch {
          /* Session ended. */
        }
      }
    },
    [],
  )
}
