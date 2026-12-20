// Some TV browsers support modules but predate APIs used at module scope.
// Finish installing those APIs before evaluating React or the library.
async function start() {
  if (
    typeof AbortSignal === 'undefined' || !AbortSignal.any || !AbortSignal.timeout ||
    !AbortSignal.prototype.throwIfAborted || !Object.hasOwn || !Array.prototype.with ||
    typeof ResizeObserver === 'undefined'
  ) await import('./browserCompat')

  // The public guide must work without creating a session or opening a library.
  const path = location.pathname.replace(/\/$/, '')
  if (location.href === 'about:srcdoc' && document.documentElement.hasAttribute('data-pjevo-example')) {
    await import('./brand/components/preview')
  } else if (path === '/brand/components') {
    const { mount } = await import('./brand/components/Catalog')
    const entry = import.meta.env.DEV
      ? import.meta.url
      : document.querySelector<HTMLScriptElement>('script[type="module"][src]')!.src
    mount(entry)
  } else if (path === '/brand') {
    await import('./brand/BrandGuide')
  } else {
    const { mount } = await import('./main')
    mount()
  }
}
void start()
