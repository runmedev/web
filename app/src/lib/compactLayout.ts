import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'

// A phone in landscape may report a fine pointer (e.g. a paired mouse).
// Keep the touch controls available on short screens and small tablets.
const query =
  '(max-width: 767px), (max-width: 1024px) and (pointer: coarse), (max-width: 1024px) and (max-height: 540px)'
const media =
  typeof window === 'undefined' ? undefined : window.matchMedia?.(query)

/** Read the same breakpoint for imperative navigation and React views. */
export function isCompactLayout() {
  return media?.matches ?? false
}

/** Only subscribe to breakpoint crossings, not every viewport resize. */
function subscribe(listener: () => void) {
  media?.addEventListener('change', listener)
  return () => media?.removeEventListener('change', listener)
}

export function useCompactLayout() {
  return useSyncExternalStore(subscribe, isCompactLayout, () => false)
}

/** Some keyboards resize only the visual viewport. Keep the scrollable
 * workspace above them without rerendering the notebook or fighting zoom. */
export function useCompactViewport(compact: boolean) {
  const workspace = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const root = workspace.current
    const viewport = window.visualViewport
    if (!compact || !root || !viewport) return
    const resize = () => {
      if (viewport.scale !== 1) return
      root.style.height =
        viewport.height < window.innerHeight ? `${viewport.height}px` : ''
    }
    resize()
    viewport.addEventListener('resize', resize)
    return () => {
      viewport.removeEventListener('resize', resize)
      root.style.height = ''
    }
  }, [compact])
  return workspace
}
