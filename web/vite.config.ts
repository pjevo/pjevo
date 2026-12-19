import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
const api = 'http://127.0.0.1:4787'
export default defineConfig({
  plugins: [react()],
  server: { host: '127.0.0.1', proxy: { '/api': api, '/media': api } },
})
