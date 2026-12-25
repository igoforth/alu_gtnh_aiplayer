// The bounds of a model's contextWindow setting (tokens). What follows from a window is in agent/window.ts.

/** The smallest window that can be set: below it the prompt and the loaded tools alone do not fit. */
export const CONTEXT_WINDOW_MIN = 16_000
export const CONTEXT_WINDOW_MAX = 10_000_000
