import { useEffect, useState, type RefObject } from 'react'

export function useIdleControls(stage: RefObject<HTMLDivElement | null>, enabled: boolean) {
  const [hidden, setHidden] = useState(false)

  useEffect(() => {
    const root = stage.current
    const bottom = root?.querySelector('.cp-bottom')
    if (!enabled || !root || !bottom) {
      setHidden(false)
      return
    }

    const events = new AbortController()
    const { signal } = events
    const capture = { signal, capture: true, passive: true }
    let timer: number
    let idle = false
    let hovering = window.matchMedia('(hover: hover)').matches
    let held: number | undefined

    const schedule = (delay = 3000) => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        if (held !== undefined || (hovering && bottom.matches(':hover'))) return
        if (bottom.querySelector(':focus-visible')) return
        idle = true
        setHidden(true)
      }, delay)
    }
    function wake() {
      if (idle) {
        idle = false
        setHidden(false)
      }
      schedule()
    }
    const pointer = (event: PointerEvent) => {
      // Touch devices can leave :hover set long after the finger lifts.
      hovering = event.pointerType !== 'touch'
      if (event.type === 'pointerdown' && bottom.contains(event.target as Node))
        held = event.pointerId
      wake()
    }
    function release(event: PointerEvent) {
      if (held !== event.pointerId) return
      held = undefined
      wake()
    }
    function leave(event: PointerEvent | FocusEvent) {
      if ('pointerType' in event && event.pointerType === 'touch') return
      if (event.type === 'blur') held = undefined
      hovering = false
      if (!idle) schedule(500)
    }

    root.addEventListener('pointermove', pointer, capture)
    root.addEventListener('pointerenter', pointer, { signal })
    root.addEventListener('pointerdown', pointer, capture)
    root.addEventListener('pointerleave', leave, { signal })
    root.addEventListener('touchstart', wake, capture)
    root.addEventListener('focusin', wake, capture)
    root.addEventListener('focusout', wake, capture)
    window.addEventListener('keydown', wake, capture)
    // Keep a scrub visible even if the pointer leaves the stage before release.
    window.addEventListener('pointerup', release, capture)
    window.addEventListener('pointercancel', release, capture)
    window.addEventListener('blur', leave, { signal })
    schedule()
    return () => {
      events.abort()
      window.clearTimeout(timer)
    }
  }, [enabled, stage])

  return enabled && hidden
}
