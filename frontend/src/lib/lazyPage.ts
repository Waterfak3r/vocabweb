import { createElement, lazy, useState, type ComponentType } from 'react'

export type LazyPage = ComponentType & {
  /** Starts (or joins) the chunk download; later mounts then render without suspending. */
  preload: () => Promise<void>
}

/**
 * A route page loaded on demand that can also be fetched ahead of time.
 *
 * React 19 keeps freshly loaded Suspense content hidden for at least 300ms after a fallback
 * was shown. A page whose chunk is already here therefore renders directly instead of going
 * through React.lazy, so it never shows (and never waits out) the 加载中 fallback.
 */
export function lazyPage(load: () => Promise<ComponentType>): LazyPage {
  let loaded: ComponentType | null = null
  let pending: Promise<ComponentType> | null = null
  const fetchPage = () => {
    pending ??= load().then(
      (component) => {
        loaded = component
        return component
      },
      (error: unknown) => {
        // Let a later attempt retry instead of caching a transient chunk failure.
        pending = null
        throw error
      },
    )
    return pending
  }
  const Suspending = lazy(async () => ({ default: await fetchPage() }))
  function Page() {
    // Chosen once per mount, so a mounted page never swaps its component type.
    const [Component] = useState<ComponentType>(() => loaded ?? Suspending)
    return createElement(Component)
  }
  return Object.assign(Page, { preload: async () => { await fetchPage() } })
}

/** Runs once the browser is idle (or after a short delay), unless the user asked to save data. */
export function whenIdle(task: () => void, timeout = 2500) {
  if (typeof window === 'undefined') return
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection
  if (connection?.saveData || /(^|-)2g$/.test(connection?.effectiveType ?? '')) return
  if ('requestIdleCallback' in window) window.requestIdleCallback(task, { timeout })
  else globalThis.setTimeout(task, 1200)
}
