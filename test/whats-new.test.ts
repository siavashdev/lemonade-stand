import { beforeEach, describe, expect, it } from 'vitest'
import { hasUnseenWhatsNew, markWhatsNewSeen } from '../src/renderer/whats-new'

describe("What's new", () => {
  const saved = new Map<string, string>()
  const storage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => void saved.set(key, value)
  }
  const page = '<!-- how to curate -->\n<style>p { color: red; }</style>\n<p>Phone access</p>\n'

  beforeEach(() => saved.clear())

  it('shows on a first launch, then not again', () => {
    expect(hasUnseenWhatsNew(storage, page)).toBe(true)
    markWhatsNewSeen(storage, page)
    expect(hasUnseenWhatsNew(storage, page)).toBe(false)
  })

  it('shows again only when the page visibly changes', () => {
    markWhatsNewSeen(storage, page)
    const reformatted = page.replace('how to curate', 'new advice').replace(/\n/g, '\r\n  ')
    expect(hasUnseenWhatsNew(storage, reformatted)).toBe(false)
    expect(hasUnseenWhatsNew(storage, page.replace('Phone access', 'Word & Excel'))).toBe(true)
  })
})
