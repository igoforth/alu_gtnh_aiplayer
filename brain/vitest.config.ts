import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // The suites were written against the Chinese text and keep checking it word for word.
    setupFiles: ['test/setup.ts'],
    // The end-to-end tests drive a real brain process for up to ~15 s; tests that need longer set their own timeout.
    testTimeout: 60_000,
  },
})
