import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { readRoute, urlFor, type Route } from './navigation'

// A component preview starts from its document base and owns no browser history.
const embedded =
  typeof window !== 'undefined' &&
  window.location.href === 'about:srcdoc' &&
  document.documentElement.hasAttribute('data-pjevo-example')
const locationRoute = () => readRoute(new URL(embedded ? document.baseURI : window.location.href))
// Player panels belong to the same performance even when the queue advances.
const screenKey = (url: string) => url.replace(/^\/sing\/[^?]+/, '/sing/active')
type Mode = 'push' | 'replace' | 'close'

export function useNavigation() {
  const [route, setRoute] = useState(locationRoute)
  const latest = useRef(route)
  latest.current = route
  const scroll = useRef<number | null>(history.state?.scroll ?? null)
  const navigate = useCallback((next: Route, mode: Mode = 'push', top = false) => {
    if (embedded) {
      if (top) window.scrollTo(0, 0)
      setRoute(next)
      return
    }
    const url = urlFor(next)
    const here = location.pathname + location.search
    if (url !== here) {
      // Dismiss a panel without leaving a second copy of the page in history.
      const stage = history.state?.stage
      if (mode === 'close' && stage?.base === url && !next.sing) {
        history.go(-stage.depth)
        return
      }
      if (mode === 'close' && history.state?.parent === screenKey(url)) {
        history.back()
        return
      }
      const y = top ? 0 : window.scrollY
      if (mode === 'push') {
        history.replaceState({ ...history.state, scroll: window.scrollY }, '')
        const layer =
          next.sing && (stage || !latest.current.sing)
            ? { base: stage?.base ?? here, depth: (stage?.depth ?? 0) + 1 }
            : undefined
        history.pushState({ parent: screenKey(here), stage: layer, scroll: y }, '', url)
      } else {
        history.replaceState(
          { ...history.state, stage: next.sing ? stage : undefined, scroll: y },
          '',
          url,
        )
      }
    }
    scroll.current = top ? 0 : null
    setRoute(next)
  }, [])

  useLayoutEffect(() => {
    if (embedded) return
    const previous = history.scrollRestoration
    history.scrollRestoration = 'manual'
    function pop() {
      scroll.current = history.state?.scroll ?? 0
      const next = locationRoute()
      // Back from the queue or a dock must not restart an earlier recording.
      if (next.sing && latest.current.sing && next.sing !== latest.current.sing) {
        next.sing = latest.current.sing
        history.replaceState(history.state, '', urlFor(next))
      }
      setRoute(next)
    }
    function save() {
      history.replaceState({ ...history.state, scroll: window.scrollY }, '')
    }
    window.addEventListener('popstate', pop)
    window.addEventListener('pagehide', save)
    return () => {
      history.scrollRestoration = previous
      window.removeEventListener('popstate', pop)
      window.removeEventListener('pagehide', save)
    }
  }, [])

  // On reload and Back the list may still be loading. Restore its scroll
  // offset when it can actually fit, unless the user has already moved on.
  useLayoutEffect(() => {
    const target = scroll.current
    if (target == null) return
    const clear = () => {
      observer?.disconnect()
      window.removeEventListener('wheel', clear)
      window.removeEventListener('touchstart', clear)
      scroll.current = null
    }
    const restore = () => {
      if (target > document.documentElement.scrollHeight - window.innerHeight + 1) return
      window.scrollTo(0, target)
      clear()
    }
    const observer = new ResizeObserver(restore)
    observer.observe(document.body)
    window.addEventListener('wheel', clear)
    window.addEventListener('touchstart', clear)
    restore()
    return () => {
      observer.disconnect()
      window.removeEventListener('wheel', clear)
      window.removeEventListener('touchstart', clear)
    }
  }, [route])
  return { route, navigate }
}
