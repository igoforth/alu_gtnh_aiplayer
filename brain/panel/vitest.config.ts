import path from 'node:path'
import { defineConfig } from 'vitest/config'

// The panel's tests: pure modules and components, in jsdom. The brain's root config runs these as the "panel" project.
export default defineConfig({
  resolve: {
    alias: [
      { find: '@', replacement: path.join(import.meta.dirname, 'src') },
      // node:assert/strict, except that a failure about a DOM node names it instead of printing React's whole tree
      // (tests/assert.ts says why)
      { find: /^node:assert\/strict$/, replacement: path.join(import.meta.dirname, 'tests', 'assert.ts') },
    ],
  },
  test: {
    name: 'panel',
    root: import.meta.dirname,
    environment: 'jsdom',
    include: ['tests/**/*.test.{ts,tsx}'],
    setupFiles: ['tests/setup.ts'],
    // A test that runs away fails on its own heap limit instead of taking the machine's memory
    execArgv: ['--max-old-space-size=1536'],
  },
})
