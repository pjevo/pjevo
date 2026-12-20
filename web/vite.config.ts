import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
const api = 'http://127.0.0.1:4787'
export default defineConfig({
  plugins: [react()],
  // Leave the decoder's optional speech enhancement model in a lazy chunk.
  worker: { format: 'es' },
  server: { host: '127.0.0.1', proxy: { '/api': api, '/media': api } },
})
