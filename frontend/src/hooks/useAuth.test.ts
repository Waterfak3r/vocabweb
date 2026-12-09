import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { completeLogout, readSignedInUiHint, setSignedInUiHint } from './useAuth'

function memoryStorage() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  }
}

beforeEach(() => {
  vi.stubGlobal('window', { localStorage: memoryStorage() })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('signed-in UI hint storage', () => {
  it('persists and clears the boolean hint safely', () => {
    expect(readSignedInUiHint()).toBe(false)
    setSignedInUiHint(true)
    expect(readSignedInUiHint()).toBe(true)
    setSignedInUiHint(false)
    expect(readSignedInUiHint()).toBe(false)
  })

  it('degrades safely when window.localStorage throws SecurityError', () => {
    const blockedWindow = {}
    Object.defineProperty(blockedWindow, 'localStorage', {
      get() { throw new DOMException('Blocked', 'SecurityError') },
    })
    vi.stubGlobal('window', blockedWindow)
    expect(() => setSignedInUiHint(true)).not.toThrow()
    expect(readSignedInUiHint()).toBe(false)
  })
})

describe('completeLogout', () => {
  it('rotates the anonymous data id and clears the UI hint only after the server ends the session', async () => {
    setSignedInUiHint(true)
    expect(readSignedInUiHint()).toBe(true)
    const order: string[] = []
    const endServerSession = vi.fn(async () => { order.push('server') })
    const clearCache = vi.fn(() => { order.push('clear') })
    const rotate = vi.fn(() => { order.push('rotate') })
    const reload = vi.fn(() => { order.push('reload') })

    const deliver = vi.fn(async () => { order.push('deliver queued answers') })

    await completeLogout(endServerSession, rotate, reload, clearCache, deliver)

    // Queued study answers go out while the session can still send them (review P1-2).
    expect(order).toEqual(['deliver queued answers', 'server', 'clear', 'rotate', 'reload'])
    expect(readSignedInUiHint()).toBe(false)
  })

  it('keeps the current identity, UI hint, and page when the server logout fails', async () => {
    setSignedInUiHint(true)
    expect(readSignedInUiHint()).toBe(true)
    const failure = new Error('offline')
    const rotate = vi.fn()
    const reload = vi.fn()

    await expect(completeLogout(async () => { throw failure }, rotate, reload, undefined, async () => undefined)).rejects.toBe(failure)
    expect(rotate).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
    expect(readSignedInUiHint()).toBe(true)
  })
})
