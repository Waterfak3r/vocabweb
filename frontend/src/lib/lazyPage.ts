import { createElement, lazy, useState, type ComponentType } from 'react'

export type LazyPage = ComponentType & {
  /**
   * Starts (or joins) the chunk download; later mounts then render without suspending.
   * `background` marks a speculative fetch whose failure must never disturb the page.
   */
  preload: (options?: { background?: boolean }) => Promise<void>
}

let backgroundLoads = 0

/** True while a speculative page prefetch is in flight (its chunk errors are not the reader's). */
export function isBackgroundLoadActive() {
  return backgroundLoads > 0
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
        Suspending = makeSuspending()
        throw error
      },
    )
    return pending
  }
  const makeSuspending = () => lazy(async () => ({ default: await fetchPage() }))
  // React.lazy remembers a rejection forever, so a failed load gets a fresh instance for later mounts.
  let Suspending = makeSuspending()
  function Page() {
    // Chosen once per mount, so a mounted page never swaps its component type.
    const [Component] = useState<ComponentType>(() => loaded ?? Suspending)
    return createElement(Component)
  }
  const preload = async (options: { background?: boolean } = {}) => {
    if (!options.background) {
      await fetchPage()
      return
    }
    backgroundLoads += 1
    try {
      await fetchPage()
    } finally {
      backgroundLoads -= 1
    }
  }
  return Object.assign(Page, { preload })
}

/** Runs once the browser is idle (or after a short delay), unless the user asked to save data. */
export function whenIdle(task: () => void, timeout = 2500) {
  if (typeof window === 'undefined') return
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection
  if (connection?.saveData || /(^|-)2g$/.test(connection?.effectiveType ?? '')) return
  if ('requestIdleCallback' in window) window.requestIdleCallback(task, { timeout })
  else globalThis.setTimeout(task, 1200)
}

const RELOAD_MARK = 'vacab.chunk-reload-at'
const RELOAD_COOLDOWN_MS = 30_000

/**
 * A lazy chunk failed to load (Vite dispatches `vite:preloadError`). Reload only when that is the
 * likely fix and safe: the reader asked for this page (not a background prefetch), the browser is
 * online (a reload offline lands on the browser's error page), and we did not just reload (a
 * missing chunk must not loop). Otherwise the import rejects and the route's error boundary
 * offers a retry, or a prefetch quietly gives up.
 */
export function shouldReloadForChunkError(context: {
  background: boolean
  online: boolean
  lastReloadAt: number | null
  now: number
}) {
  if (context.background || !context.online) return false
  return context.lastReloadAt === null || context.now - context.lastReloadAt > RELOAD_COOLDOWN_MS
}

export function handleChunkLoadError(event: Event) {
  let lastReloadAt: number | null = null
  try {
    const stored = Number(window.sessionStorage.getItem(RELOAD_MARK))
    lastReloadAt = Number.isFinite(stored) && stored > 0 ? stored : null
  } catch { /* storage blocked: no loop guard beyond the cooldown in this page */ }
  const now = Date.now()
  if (!shouldReloadForChunkError({ background: isBackgroundLoadActive(), online: navigator.onLine !== false, lastReloadAt, now })) return
  event.preventDefault()
  try { window.sessionStorage.setItem(RELOAD_MARK, String(now)) } catch { /* ignore */ }
  window.location.reload()
}
