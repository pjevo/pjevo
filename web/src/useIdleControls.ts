import { useEffect, useState, type RefObject } from 'react'

export const focusSelector = CSS.supports('selector(:focus-visible)') ? ':focus-visible' : ':focus'

// The open panel can change without interrupting playback.
const controls = ':is(.cp-bottom, .cp-body > aside, .cp-attribution button)'

export function useIdleControls(stage: RefObject<HTMLDivElement | null>, enabled: boolean) {
  const [hidden, setHidden] = useState(false)

  useEffect(() => {
    const root = stage.current
    // Keep controls visible on TV engines that cannot query focus or hover
    // with the selectors below.
    if (
      !enabled || !root?.querySelector('.cp-bottom') ||
      !CSS.supports('selector(:is(button):focus-visible)')
    ) {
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
        if (held !== undefined || (hovering && root.querySelector(`${controls}:hover`))) return
        if (root.querySelector(':focus-visible')?.closest(controls)) return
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
      // Touch pointerenter and pointerdown can both precede touchstart.
      // Keep the faded controls out of hit testing until we consume that tap.
      if (idle && event.pointerType === 'touch') return
      if (event.type === 'pointerdown' && (event.target as Element).closest(controls))
        held = event.pointerId
      wake()
    }
    function touch(event: TouchEvent) {
      // Otherwise the browser can synthesize a click on the newly visible
      // control under the finger. The top bar stays visible throughout.
      if (idle && !(event.target as Element).closest('.cp-top')) event.preventDefault()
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
    root.addEventListener('touchstart', touch, { signal, capture: true, passive: false })
    root.addEventListener('wheel', wake, capture)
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
