// Every panel test file starts from a clean page and a clean store of rendered components.

import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'

// jsdom draws nothing: canvases (hearts, heads, the 3D viewer) get no context, as in a browser without one,
// instead of jsdom's "not implemented" error.
HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext

// jsdom has no IntersectionObserver: here nothing ever scrolls into view (the "Now" page's map is never asked for).
// A test that needs something in view stubs its own.
globalThis.IntersectionObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return []
  }
} as unknown as typeof IntersectionObserver

afterEach(() => cleanup())
