import { createElement, Suspense } from 'react'
import { renderToString } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { lazyPage } from './lazyPage'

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
