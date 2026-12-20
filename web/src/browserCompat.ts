import 'core-js/actual/global-this'
import 'core-js/actual/array/at'
import 'core-js/actual/array/find-last'
import 'core-js/actual/array/flat-map'
import 'core-js/actual/array/with'
import 'core-js/actual/object/from-entries'
import 'core-js/actual/object/has-own'
import 'core-js/actual/promise/all-settled'
import 'core-js/actual/string/match-all'
import 'core-js/actual/string/replace-all'
import 'abortcontroller-polyfill'
import ResizeObserverFallback from 'resize-observer-polyfill'

window.ResizeObserver ??= ResizeObserverFallback
Element.prototype.toggleAttribute ??= function (this: Element, name, force = !this.hasAttribute(name)) {
  if (force) this.setAttribute(name, '')
  else this.removeAttribute(name)
  return force
}

// The fetch polyfill leaves browsers with native cancellation alone. Some
// of those lack the helpers used by party polling and audio downloads.
AbortSignal.prototype.throwIfAborted ??= function () {
  if (this.aborted) throw this.reason ?? new DOMException('Aborted', 'AbortError')
}
AbortSignal.timeout ??= (ms) => {
  const controller = new AbortController()
  setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms)
  return controller.signal
}
AbortSignal.any ??= (signals) => {
  const controller = new AbortController()
  function abort(this: AbortSignal) {
    for (const signal of signals) signal.removeEventListener('abort', abort)
    controller.abort(this.reason)
  }
  for (const signal of signals) {
    if (signal.aborted) {
      abort.call(signal)
      break
    }
    signal.addEventListener('abort', abort)
  }
  return controller.signal
}
