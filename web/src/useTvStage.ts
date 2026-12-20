import { useEffect, useRef, useState } from 'react'

export const smartTv = /smart[- ]?tv|tizen|webos|web0s|hbbtv|android tv|appletv|googletv/i.test(navigator.userAgent)
export const tvName = (name: string) => /\btv\b|television|televizor/i.test(name)

// Keep presentation independent of song, playback state and native fullscreen.
// A promotion from another device often has no local user activation.
export function useTvStage(main: boolean, takingStage: boolean) {
  const [controls, setControls] = useState(false)
  const presenting = main && !controls
  const active = presenting || takingStage
  const owned = useRef(false)
  const pending = useRef(false)
  const enabled = useRef(false)

  function exit() {
    if (owned.current && document.fullscreenElement === document.documentElement)
      void document.exitFullscreen().catch(() => {})
    owned.current = false
  }

  async function fullscreen() {
    if (pending.current || document.fullscreenElement || !document.fullscreenEnabled) return
    pending.current = true
    try {
      await document.documentElement.requestFullscreen({ navigationUI: 'hide' })
      owned.current = true
      // The stage may have moved again while permission was pending.
      if (!enabled.current) exit()
    } catch {
      // The fixed stage still fills the viewport. OK can retry on the remote.
    } finally {
      pending.current = false
    }
  }

  useEffect(() => {
    if (!active) return
    enabled.current = true
    const changed = () => {
      if (!document.fullscreenElement) owned.current = false
    }
    document.addEventListener('fullscreenchange', changed)
    return () => {
      enabled.current = false
      document.removeEventListener('fullscreenchange', changed)
      exit()
    }
  }, [active])
  useEffect(() => {
    if (!main) setControls(false)
    if (presenting) void fullscreen()
  }, [main, presenting])

  return {
    main, presenting, fullscreen,
    showControls: () => setControls(true),
    present() {
      setControls(false)
      // Retain the activation from the fullscreen button.
      enabled.current = true
      void fullscreen()
    },
  }
}
