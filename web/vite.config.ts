import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
const api = 'http://127.0.0.1:4787'
export default defineConfig(({ command }) => ({
  plugins: [react()],
  // Tizen 5 supports dynamic import, but not import.meta (even in Vite's
  // preload helper). Production assets and workers use root-relative URLs.
  build: { target: 'chrome63' },
  define: command === 'build' ? {
    'import.meta.resolve': 'undefined',
    'import.meta.url': 'document.baseURI',
  } : undefined,
  // Leave the decoder's optional speech enhancement model in a lazy chunk.
  worker: { format: 'es' },
  server: { host: '127.0.0.1', proxy: { '/api': api, '/media': api } },
}))
