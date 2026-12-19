import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
} from 'react'
import { t } from './i18n.ts'

type Move = { from: number; to: number }
type Drag = Move & {
  grip: HTMLButtonElement
  panel: HTMLDivElement
  row: HTMLElement
  pointer: number
  start: number
  y: number
  scroll: number
  total: number
  size: number
  frame: number
  started: boolean
  last: number
}

// Only the handle captures a pointer. The rest of the list stays scrollable on touchscreens.
export function useQueueDrag(
  list: RefObject<HTMLDivElement | null>,
  order: string,
  move: (from: number, to: number) => void,
) {
  const current = useRef<Drag | null>(null)
  const [preview, setPreview] = useState<Move>()
  const [position, setPosition] = useState<number>()

  function clear() {
    const d = current.current
    if (!d) return
    current.current = null
    cancelAnimationFrame(d.frame)
    d.row.style.removeProperty('transform')
    d.panel.style.removeProperty('--sq-step')
    if (d.grip.hasPointerCapture(d.pointer)) d.grip.releasePointerCapture(d.pointer)
    setPreview(undefined)
  }
  useLayoutEffect(() => {
    function escape(e: globalThis.KeyboardEvent) {
      if (e.key !== 'Escape' || !current.current) return
      e.preventDefault()
      e.stopImmediatePropagation()
      clear()
    }
    window.addEventListener('keydown', escape, true)
    window.addEventListener('blur', clear)
    return () => {
      clear()
      window.removeEventListener('keydown', escape, true)
      window.removeEventListener('blur', clear)
    }
  }, [order])

  function update(d: Drag, time: number) {
    const { panel, size } = d
    const box = panel.getBoundingClientRect()
    const edge = Math.min(56, box.height / 4)
    const speed = Math.max(0, d.y - box.bottom + edge) - Math.max(0, box.top + edge - d.y)
    const limit = Math.max(
      0,
      d.row.parentElement!.offsetTop + d.row.parentElement!.offsetHeight - panel.clientHeight,
    )
    const dt = Math.max(0, Math.min(time - d.last, 40))
    d.last = time
    const top = Math.max(0, d.row.parentElement!.offsetTop - 8)
    if ((speed < 0 && panel.scrollTop > top) || (speed > 0 && panel.scrollTop < limit)) {
      const proposed = panel.scrollTop + Math.max(-1, Math.min(1, speed / edge)) * dt * 0.82
      panel.scrollTop = speed < 0 ? Math.max(top, proposed) : Math.min(limit, proposed)
    }
    // Queue rows are one fixed-height slot each. Transforms don't change their layout.
    const delta = d.y - d.start + panel.scrollTop - d.scroll
    const last = d.total - 1
    const shift = Math.max(-d.from * size, Math.min((last - d.from) * size, delta))
    d.row.style.transform = 'translate3d(0,' + shift + 'px,0)'
    const to = d.from + Math.round(shift / size)
    if (!d.started || d.to !== to) {
      d.started = true
      d.to = to
      setPreview({ from: d.from, to })
    }
  }
  function tick(time: number) {
    const d = current.current
    if (!d) return
    update(d, time)
    d.frame = requestAnimationFrame(tick)
  }
  function commit(from: number, to: number, grip: HTMLButtonElement, keyboard = false) {
    if (from === to) return
    move(from, to)
    setPosition(to + 1)
    requestAnimationFrame(() => {
      if (!grip.isConnected) return
      if (keyboard) grip.focus({ preventScroll: true })
      // An edge drop may leave only a sliver of the moved row on screen.
      grip.scrollIntoView({ block: 'nearest' })
    })
  }
  function handle(index: number, total: number) {
    return {
      disabled: total < 2,
      onPointerDown(e: PointerEvent<HTMLButtonElement>) {
        const panel = list.current
        if (!panel || current.current || !e.isPrimary || e.button !== 0) return
        const grip = e.currentTarget,
          row = grip.parentElement!
        grip.setPointerCapture(e.pointerId)
        const size = row.offsetHeight
        panel.style.setProperty('--sq-step', size + 'px')
        current.current = {
          grip,
          panel,
          row,
          total,
          size,
          pointer: e.pointerId,
          from: index,
          to: index,
          start: e.clientY,
          y: e.clientY,
          scroll: panel.scrollTop,
          frame: 0,
          started: false,
          last: performance.now(),
        }
      },
      onPointerMove(e: PointerEvent<HTMLButtonElement>) {
        const d = current.current
        if (!d || d.pointer !== e.pointerId) return
        d.y = e.clientY
        if (!d.started && Math.abs(d.y - d.start) >= 4) tick(performance.now())
      },
      onPointerUp(e: PointerEvent<HTMLButtonElement>) {
        const d = current.current
        if (!d || d.pointer !== e.pointerId) return
        const box = d.panel.getBoundingClientRect()
        const inside =
          e.clientX >= box.left &&
          e.clientX <= box.right &&
          e.clientY >= box.top &&
          e.clientY <= box.bottom
        d.y = e.clientY
        if (inside && d.started) update(d, performance.now())
        clear()
        if (inside && d.started) commit(d.from, d.to, d.grip)
      },
      onLostPointerCapture: clear,
      onPointerCancel: clear,
      onContextMenu: (e: MouseEvent) => e.preventDefault(),
      onKeyDown(e: KeyboardEvent<HTMLButtonElement>) {
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
        e.preventDefault()
        e.stopPropagation()
        if (current.current) return
        const to = index + (e.key === 'ArrowUp' ? -1 : 1)
        if (to >= 0 && to < total) commit(index, to, e.currentTarget, true)
      },
    }
  }
  function rowClass(i: number) {
    if (!preview) return ''
    const { from, to } = preview
    if (i === from) return ' sq-lifted'
    const target = i === to ? ' sq-drop' : ''
    if (i > from && i <= to) return ' sq-shift-up' + target
    if (i < from && i >= to) return ' sq-shift-down' + target
    return ''
  }
  const announcement = position ? t('Moved to position {position}.', { position }) : ''
  return { handle, rowClass, announcement }
}
