import {
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from 'react'

const still = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

// Keep the last value on screen while its exit animation plays. A new value
// replaces it at once, so only a real dismissal lingers. Without motion the
// value still leaves through one unpainted render, so callers can let go of
// it the same way in both cases.
export function useLingering<T>(value: T, ms = 200): { value: T; leaving: boolean } {
  const last = useRef(value)
  const [leaving, setLeaving] = useState(false)
  if (value) {
    last.current = value
    if (leaving) setLeaving(false)
  } else if (last.current && !leaving) setLeaving(true)
  const wait = ms > 0 && !still() ? ms : 0
  useLayoutEffect(() => {
    if (!leaving) return
    const done = () => {
      last.current = value
      setLeaving(false)
    }
    if (!wait) return done()
    const timer = window.setTimeout(done, wait)
    return () => clearTimeout(timer)
  }, [leaving, wait])
  return leaving ? { value: last.current, leaving } : { value, leaving }
}

// The wrapper adds no box. `motion.css` animates its child while it leaves.
// A leaving child gives the page back first: a modal closes natively, which
// returns focus and input, and only its picture stays for the exit.
export function Exit({ children, ms }: { children: ReactNode; ms?: number }) {
  const held = useLingering(children || null, ms)
  const wrapper = useRef<HTMLDivElement>(null)
  // What returns during an exit starts over, even under the same key: the
  // leaving copy has already closed and let go of its state.
  const turn = useRef(0)
  const wasLeaving = useRef(false)
  if (wasLeaving.current && !held.leaving && held.value) turn.current++
  wasLeaving.current = held.leaving
  useLayoutEffect(() => {
    const node = wrapper.current
    if (!held.leaving || !node) return
    const dialogs = node.querySelectorAll<HTMLDialogElement>('dialog[open]')
    dialogs.forEach((dialog) => dialog.close())
    const focused = document.activeElement
    if (focused instanceof HTMLElement && node.contains(focused)) focused.blur()
    node.toggleAttribute('data-scrim', dialogs.length > 0)
    node.setAttribute('aria-hidden', 'true')
    return () => {
      node.removeAttribute('data-scrim')
      node.removeAttribute('aria-hidden')
    }
  }, [held.leaving])
  if (!held.value) return null
  return (
    <div
      className="exit"
      key={turn.current}
      ref={wrapper}
      data-leaving={held.leaving || undefined}
    >
      {held.value}
    </div>
  )
}

// Mark a control for a single feedback animation. The attribute survives
// renders, so an answer that arrives from the server can still play it.
const popping = new WeakMap<HTMLElement, number>()
export function pop({ currentTarget }: SyntheticEvent<HTMLElement>) {
  if (still()) return
  delete currentTarget.dataset.pop
  void currentTarget.offsetWidth
  currentTarget.dataset.pop = ''
  clearTimeout(popping.get(currentTarget))
  popping.set(
    currentTarget,
    window.setTimeout(() => delete currentTarget.dataset.pop, 700),
  )
}

// Ids that joined a list after its first render, for a one-off entrance.
export function useArrivals(ids: string[], ms = 700) {
  const seen = useRef<Map<string, number> | null>(null)
  const now = performance.now()
  const next = new Map<string, number>()
  for (const id of ids) next.set(id, seen.current ? (seen.current.get(id) ?? now) : -Infinity)
  seen.current = next
  return (id: string) => now - (next.get(id) ?? -Infinity) < ms
}
