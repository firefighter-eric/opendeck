import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
export default defineConfig({
  server: { host: '127.0.0.1', proxy: { '/api': { target: 'http://127.0.0.1:8080', ws: true } } },
  plugins: [react()],
  build: { sourcemap: false, chunkSizeWarningLimit: 1500 },
})
