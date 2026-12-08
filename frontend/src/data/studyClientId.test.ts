import { afterEach, describe, expect, it, vi } from 'vitest'
import { getStudyClientId, rotateStudyClientId, setStudyClientId } from './studyApi'

function memoryStorage() {
  const values = new Map<string, string>()
  return {
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { values.set(key, value) }),
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('study client id rotation', () => {
  it('replaces the account-compatible id with a fresh stable anonymous id', () => {
    const localStorage = memoryStorage()
    vi.stubGlobal('window', { localStorage })
    vi.stubGlobal('crypto', { randomUUID: vi.fn(() => 'anonymous-new') })
    setStudyClientId('account-data-home')

    expect(rotateStudyClientId()).toBe('anonymous-new')
    expect(getStudyClientId()).toBe('anonymous-new')
  })

  it('does not reuse the previous id even if the UUID source repeats once', () => {
    const localStorage = memoryStorage()
    vi.stubGlobal('window', { localStorage })
    vi.stubGlobal('crypto', {
      randomUUID: vi.fn()
        .mockReturnValueOnce('same-id')
        .mockReturnValueOnce('different-id'),
    })
    setStudyClientId('same-id')

    expect(rotateStudyClientId()).toBe('different-id')
    expect(getStudyClientId()).toBe('different-id')
  })

  it('retains a stable in-memory id when window.localStorage throws SecurityError', async () => {
    vi.resetModules()
    const blockedWindow = {}
    Object.defineProperty(blockedWindow, 'localStorage', {
      get() {
        throw new DOMException('Blocked', 'SecurityError')
      },
    })
    vi.stubGlobal('window', blockedWindow)
    const randomUUID = vi.fn()
      .mockReturnValueOnce('privacy-id-1')
      .mockReturnValueOnce('privacy-id-2')
    vi.stubGlobal('crypto', { randomUUID })

    const api = await import('./studyApi')
    expect(api.getStudyClientId()).toBe('privacy-id-1')
    expect(api.getStudyClientId()).toBe('privacy-id-1')

    api.setStudyClientId('account-in-memory')
    expect(api.getStudyClientId()).toBe('account-in-memory')
    expect(api.rotateStudyClientId()).toBe('privacy-id-2')
    expect(api.getStudyClientId()).toBe('privacy-id-2')
  })

  it('retains a stable in-memory id when setItem fails with QuotaExceededError', async () => {
    vi.resetModules()
    vi.stubGlobal('window', {
      localStorage: {
        getItem: vi.fn(() => null),
        setItem: vi.fn(() => {
          throw new DOMException('Quota exceeded', 'QuotaExceededError')
        }),
      },
    })
    const randomUUID = vi.fn()
      .mockReturnValueOnce('quota-id-1')
      .mockReturnValueOnce('quota-id-2')
    vi.stubGlobal('crypto', { randomUUID })

    const api = await import('./studyApi')
    expect(api.getStudyClientId()).toBe('quota-id-1')
    expect(api.getStudyClientId()).toBe('quota-id-1')
    expect(api.rotateStudyClientId()).toBe('quota-id-2')
    expect(api.getStudyClientId()).toBe('quota-id-2')
  })
})
