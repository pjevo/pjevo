// The public guide must work without creating a session or opening a library.
const path = location.pathname.replace(/\/$/, '')
if (location.href === 'about:srcdoc' && document.documentElement.hasAttribute('data-pjevo-example')) {
  void import('./brand/components/preview')
} else if (path === '/brand/components') {
  void import('./brand/components/Catalog').then(({ mount }) => mount(import.meta.url))
} else if (path === '/brand') {
  void import('./brand/BrandGuide')
} else {
  void import('./main').then(({ mount }) => mount())
}
