import { afterEach, beforeEach, expect, it, vi } from 'vitest'

let media: EventTarget & { matches: boolean }
const dataset: { theme?: string } = {}
const stored = new Map<string, string>()
const storage = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => stored.set(key, value),
  removeItem: (key: string) => stored.delete(key)
}
let desktopWindow: EventTarget

beforeEach(() => {
  vi.resetModules()
  stored.clear()
  media = Object.assign(new EventTarget(), { matches: true })
  desktopWindow = Object.assign(new EventTarget(), { matchMedia: () => media })
  vi.stubGlobal('window', desktopWindow)
  vi.stubGlobal('document', { documentElement: { dataset } })
  vi.stubGlobal('localStorage', storage)
})

afterEach(() => vi.unstubAllGlobals())

function changeSystemTheme(light: boolean): void {
  media.matches = light
  media.dispatchEvent(new Event('change'))
}

it('follows the system by default and resumes following it after an override', async () => {
  const { applyTheme, setThemeChoice } = await import('../src/renderer/theme')
  applyTheme()
  expect(dataset.theme).toBe('light')
  changeSystemTheme(false)
  expect(dataset.theme).toBe('dark')

  setThemeChoice('light')
  expect(storage.getItem('theme')).toBe('light')
  changeSystemTheme(true)
  changeSystemTheme(false)
  expect(dataset.theme).toBe('light')

  setThemeChoice('system')
  expect(storage.getItem('theme')).toBeNull()
  expect(dataset.theme).toBe('dark')
  changeSystemTheme(true)
  expect(dataset.theme).toBe('light')
})

it('honors an existing override and reflects changes from another window', async () => {
  storage.setItem('theme', 'dark')
  const { applyTheme } = await import('../src/renderer/theme')
  applyTheme()
  expect(dataset.theme).toBe('dark')

  storage.removeItem('theme')
  desktopWindow.dispatchEvent(Object.assign(new Event('storage'), { key: 'theme', storageArea: storage }))
  expect(dataset.theme).toBe('light')
})
