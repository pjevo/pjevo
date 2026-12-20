import { useEffect, useState } from 'react'
import { getStore, saveStore } from './api'

export function useScreenWakeLock(active: boolean) {
  const [enabled, setEnabled] = useState(() => getStore<boolean>('keepScreenOn', true) !== false)
  const [denied, setDenied] = useState(false)
  const [supported] = useState(
    () => !!navigator.wakeLock?.request && window.matchMedia('(pointer: coarse)').matches,
  )

  useEffect(() => {
    if (!active || !supported || !enabled) return
    const events = new AbortController()
    const { signal } = events
    let lock: WakeLockSentinel | undefined
    let pending = false
    let visible = !document.hidden

    async function request() {
      if (!visible || pending || (lock && !lock.released)) return
      pending = true
      try {
        const next = await navigator.wakeLock.request('screen')
        // The player may have closed while the request was in flight.
        if (!visible) return await next.release()
        lock = next
        setDenied(false)
      } catch {
        if (visible) setDenied(true)
      } finally {
        pending = false
      }
    }
    function release() {
      visible = false
      void lock?.release().catch(() => {})
      lock = undefined
    }
    function update() {
      if (document.hidden) return release()
      visible = true
      void request()
    }

    document.addEventListener('visibilitychange', update, { signal })
    window.addEventListener('pageshow', update, { signal })
    window.addEventListener('pagehide', release, { signal })
    // Retry on a gesture if the browser declined or revoked the lock.
    window.addEventListener('pointerup', request, { signal, capture: true })
    window.addEventListener('keydown', request, { signal, capture: true })
    void request()
    return () => {
      events.abort()
      release()
    }
  }, [active, supported, enabled])

  if (!active || !supported) return
  return {
    enabled,
    denied: enabled && denied,
    toggle() {
      setEnabled(!enabled)
      saveStore('keepScreenOn', !enabled)
    },
  }
}
