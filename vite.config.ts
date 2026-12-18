import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

export default defineConfig(({ mode }) => ({
  root: mode === 'admin' ? 'admin' : 'web',
  base: './',
  plugins: [vue()],
  build: { outDir: mode === 'admin' ? '../dist/admin' : '../dist/client', emptyOutDir: true },
}))
