const legacyPrefix = 'chorus.'
const migrated = 'pjevo.storageMigrated'

// Keep the originals for rollback. Mark each store separately so a reload can
// resume that tab's playback even if another tab already migrated the library.
export function migrateStorage(browser: Pick<Window, 'localStorage' | 'sessionStorage'>) {
  for (const name of ['localStorage', 'sessionStorage'] as const) {
    try {
      const store = browser[name]
      if (store.getItem(migrated) === '1') continue
      // Adding keys can change Storage.key() order. Snapshot before writing.
      const keys = Array.from({ length: store.length }, (_, i) => store.key(i))
      for (const key of keys) {
        if (!key?.startsWith(legacyPrefix)) continue
        const next = 'pjevo.' + key.slice(legacyPrefix.length)
        const value = store.getItem(key)
        if (value !== null && store.getItem(next) === null) store.setItem(next, value)
      }
      store.setItem(migrated, '1')
    } catch {
      // Storage may be disabled or full. Retry unfinished copies on reload.
    }
  }
}

if (typeof window !== 'undefined') migrateStorage(window)
