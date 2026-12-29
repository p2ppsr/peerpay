import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  plugins: [react()],
  resolve: {
    // The funding client uses CommonJS while the app uses ES modules. Keep one SDK.
    alias: [{ find: /^@bsv\/sdk$/, replacement: fileURLToPath(import.meta.resolve('@bsv/sdk')) }]
  },
  build: {
    outDir: 'build'
  },
  server: {
    host: true,
    port: 5173,
    strictPort: true,
    allowedHosts: true
  }
})
