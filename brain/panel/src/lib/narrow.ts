// Whether the window is narrow enough for the phone layout, and room for the on-screen keyboard.

import { useEffect, useSyncExternalStore } from 'react'

/** The width at which panel.css puts the status on top and the pages at the bottom. */
const NARROW = '(max-width: 940px)'
/** The visible part has to shrink by this much to count as a keyboard: a browser's own bars take less. */
const KEYBOARD_MIN_PX = 150

function subscribe(changed: () => void): () => void {
  const query = window.matchMedia?.(NARROW)
  query?.addEventListener('change', changed)
  return () => query?.removeEventListener('change', changed)
}

export function useNarrow(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia?.(NARROW).matches ?? false,
    () => false,
  )
}

/**
 * While the on-screen keyboard is open, marks <html> with data-keyboard and gives the visible height as --visible-height:
 * the frame shrinks to it and the page bar gives way, so what is being typed stays above the keyboard. iOS covers the
 * page with the keyboard and leaves its height (dvh included) as it was.
 */
export function useKeyboardRoom(on: boolean): void {
  useEffect(() => {
    const view = window.visualViewport
    if (!on || !view) return
    const root = document.documentElement
    const clear = () => {
      root.removeAttribute('data-keyboard')
      root.style.removeProperty('--visible-height')
    }
    const update = () => {
      // Pinch zoom shrinks the visible part too, and is no keyboard
      if (view.scale > 1.01 || root.clientHeight - view.height < KEYBOARD_MIN_PX) return clear()
      root.style.setProperty('--visible-height', `${Math.round(view.height)}px`)
      root.setAttribute('data-keyboard', '')
      window.scrollTo(0, 0)
    }
    update()
    view.addEventListener('resize', update)
    return () => {
      view.removeEventListener('resize', update)
      clear()
    }
  }, [on])
}
