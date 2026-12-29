import { describe, expect, it } from 'vitest'
import { followsOutput } from '../src/renderer/follow-output'

// A 500px viewport over 2000px of transcript: the bottom is scrollTop 1500.
const at = (scrollTop: number, scrollHeight = 2000) => ({
  scrollTop,
  scrollHeight,
  clientHeight: 500
})

describe('followsOutput', () => {
  it('lets go on any upward scroll, even a few pixels from the bottom', () => {
    expect(followsOutput(true, 1500, at(1490))).toBe(false)
  })

  it('stays off while scrolled up and picks up again near the bottom', () => {
    expect(followsOutput(false, 900, at(1000))).toBe(false)
    expect(followsOutput(false, 1400, at(1480))).toBe(true)
  })

  it('keeps following when output grows before the scroll event arrives', () => {
    expect(followsOutput(true, 1500, at(1500, 2400))).toBe(true)
  })

  it('keeps following when shrinking content moves the viewport up to the end', () => {
    expect(followsOutput(true, 1500, at(1300, 1800))).toBe(true)
  })
})
