import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'brain',
          include: ['test/**/*.test.ts'],
          // The suites were written against the Chinese text and keep checking it word for word.
          setupFiles: ['test/setup.ts'],
          // The end-to-end tests drive a real brain process for up to ~15 s; tests that need longer set their own timeout.
          testTimeout: 60_000,
        },
      },
      // The web panel's own tests (panel/tests), in jsdom
      'panel/vitest.config.ts',
    ],
  },
})
