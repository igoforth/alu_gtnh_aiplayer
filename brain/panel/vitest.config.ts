import path from 'node:path'
import { defineConfig } from 'vitest/config'

// The panel's tests: pure modules and components, in jsdom. The brain's root config runs these as the "panel" project.
export default defineConfig({
  resolve: { alias: { '@': path.join(import.meta.dirname, 'src') } },
  test: {
    name: 'panel',
    root: import.meta.dirname,
    environment: 'jsdom',
    include: ['tests/**/*.test.{ts,tsx}'],
    setupFiles: ['tests/setup.ts'],
  },
})
