import { afterEach, describe, expect, it, vi } from 'vitest'
import { isCompactSearchLayout, matchShortcut, meaningChoiceShortcutIndex, usesOnScreenKeyboard } from './keyboard'

describe('meaningChoiceShortcutIndex', () => {
  it('maps number and letter keys onto the four options', () => {
    expect([1, 2, 3, 4].map((key) => meaningChoiceShortcutIndex(String(key)))).toEqual([0, 1, 2, 3])
    expect(['a', 'B', 'c', 'D'].map(meaningChoiceShortcutIndex)).toEqual([0, 1, 2, 3])
  })

  it('ignores unrelated keys', () => {
    expect(meaningChoiceShortcutIndex('e')).toBeNull()
    expect(meaningChoiceShortcutIndex('enter')).toBeNull()
    expect(meaningChoiceShortcutIndex('0')).toBeNull()
  })
})


function stubMatchMedia(matches: (query: string) => boolean) {
  vi.stubGlobal('window', {
    matchMedia: (query: string) => ({
      matches: matches(query),
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }),
  })
}

describe('isCompactSearchLayout', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('is true at the mobile search breakpoint', () => {
    stubMatchMedia((query) => query.includes('max-width: 640px'))
    expect(isCompactSearchLayout()).toBe(true)
  })
})

describe('usesOnScreenKeyboard', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('is false on a fine pointer (desktop mouse)', () => {
    stubMatchMedia(() => false)
    expect(usesOnScreenKeyboard()).toBe(false)
  })

  it('is true on a coarse pointer (phone or tablet)', () => {
    stubMatchMedia((query) => query.includes('(pointer: coarse)'))
    expect(usesOnScreenKeyboard()).toBe(true)
  })
})

describe('matchShortcut', () => {
  const keydown = (key: string, repeat = false) => {
    const event = { key, repeat, isComposing: false, altKey: false, shiftKey: false, ctrlKey: false, metaKey: false, target: null, defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
    return event as unknown as KeyboardEvent & { defaultPrevented: boolean }
  }

  it('runs a held key once: auto-repeats are swallowed, not acted on (review P1-5)', () => {
    vi.stubGlobal('HTMLElement', class {})
    const known = vi.fn()
    const shortcuts = [{ key: '3', action: known }]
    expect(matchShortcut(keydown('3'), shortcuts)).toBe(true)
    for (let index = 0; index < 10; index += 1) {
      const repeat = keydown('3', true)
      expect(matchShortcut(repeat, shortcuts)).toBe(true)
      expect(repeat.defaultPrevented).toBe(true)
    }
    expect(known).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
  })
})
