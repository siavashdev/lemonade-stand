import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  root: 'src/phone',
  base: '/',
  resolve: { alias: { '@shared': resolve('src/shared') } },
  plugins: [react()],
  build: {
    outDir: '../../out/phone',
    emptyOutDir: true,
    rollupOptions: { input: resolve('src/phone/index.html') }
  }
})
