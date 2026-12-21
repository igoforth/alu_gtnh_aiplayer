// Every panel test file starts from a clean page and a clean store of rendered components.

import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'

// jsdom draws nothing: canvases (hearts, heads, the 3D viewer) get no context, as in a browser without one,
// instead of jsdom's "not implemented" error.
HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext

afterEach(() => cleanup())
