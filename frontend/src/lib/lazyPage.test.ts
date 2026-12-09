import { createElement, Suspense } from 'react'
import { renderToString } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { isBackgroundLoadActive, lazyPage, shouldReloadForChunkError } from './lazyPage'

const Ready = () => createElement('p', null, 'page ready')

describe('lazyPage', () => {
  it('downloads once however many times it is preloaded or rendered', async () => {
    const load = vi.fn(async () => Ready)
    const Page = lazyPage(load)
    await Promise.all([Page.preload(), Page.preload()])
    renderToString(createElement(Page))
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('renders a preloaded page directly instead of through the Suspense fallback', async () => {
    const Page = lazyPage(async () => Ready)
    const fallback = createElement('p', null, 'loading')
    expect(renderToString(createElement(Suspense, { fallback }, createElement(Page)))).toContain('loading')
    await Page.preload()
    const html = renderToString(createElement(Suspense, { fallback }, createElement(Page)))
    expect(html).toContain('page ready')
    expect(html).not.toContain('loading')
  })

  it('retries a chunk that failed to load', async () => {
    const load = vi.fn<() => Promise<typeof Ready>>()
      .mockRejectedValueOnce(new Error('chunk missing'))
      .mockResolvedValueOnce(Ready)
    const Page = lazyPage(load)
    await expect(Page.preload()).rejects.toThrow('chunk missing')
    await expect(Page.preload()).resolves.toBeUndefined()
    expect(load).toHaveBeenCalledTimes(2)
  })
})

describe('chunk load failures (review P1-4, P2-8)', () => {
  it('reloads only for a page the reader asked for, online, and not in a loop', () => {
    const now = 1_000_000
    expect(shouldReloadForChunkError({ background: false, online: true, lastReloadAt: null, now })).toBe(true)
    expect(shouldReloadForChunkError({ background: true, online: true, lastReloadAt: null, now })).toBe(false)
    expect(shouldReloadForChunkError({ background: false, online: false, lastReloadAt: null, now })).toBe(false)
    expect(shouldReloadForChunkError({ background: false, online: true, lastReloadAt: now - 5_000, now })).toBe(false)
    expect(shouldReloadForChunkError({ background: false, online: true, lastReloadAt: now - 60_000, now })).toBe(true)
  })

  it('marks a background prefetch while it is in flight', async () => {
    let finish: (value: typeof Ready) => void = () => undefined
    const Page = lazyPage(() => new Promise((resolve) => { finish = resolve }))
    const pending = Page.preload({ background: true })
    expect(isBackgroundLoadActive()).toBe(true)
    finish(Ready)
    await pending
    expect(isBackgroundLoadActive()).toBe(false)
  })

  it('renders after a failed first load instead of keeping the rejection', async () => {
    const load = vi.fn<() => Promise<typeof Ready>>()
      .mockRejectedValueOnce(new Error('chunk missing'))
      .mockResolvedValue(Ready)
    const Page = lazyPage(load)
    const fallback = createElement('p', null, 'loading')
    // First mount suspends on the failing load.
    expect(renderToString(createElement(Suspense, { fallback }, createElement(Page)))).toContain('loading')
    await new Promise((resolve) => setTimeout(resolve, 0))
    // A later mount (retry) loads again and renders.
    renderToString(createElement(Suspense, { fallback }, createElement(Page)))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(renderToString(createElement(Suspense, { fallback }, createElement(Page)))).toContain('page ready')
    expect(load).toHaveBeenCalledTimes(2)
  })
})
