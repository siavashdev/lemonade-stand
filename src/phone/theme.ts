import { useSyncExternalStore } from 'react'

export type Theme = 'light' | 'dark'
export type ThemeChoice = Theme | 'system'

const KEY = 'phoneTheme'
const prefersLight = window.matchMedia('(prefers-color-scheme: light)')
const listeners = new Set<() => void>()

function themeChoice(): ThemeChoice {
  const saved = localStorage.getItem(KEY)
  return saved === 'light' || saved === 'dark' ? saved : 'system'
}

function currentTheme(): Theme {
  const choice = themeChoice()
  return choice === 'system' ? (prefersLight.matches ? 'light' : 'dark') : choice
}

/** The same `data-theme` attribute, and so the same colours, as the desktop app. */
export function applyTheme(): void {
  const theme = currentTheme()
  document.documentElement.dataset.theme = theme
  // Colours the phone's status bar to match the page.
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'light' ? '#f4f4f5' : '#0b0b0c')
  for (const listener of listeners) listener()
}

export function setThemeChoice(choice: ThemeChoice): void {
  if (choice === 'system') localStorage.removeItem(KEY)
  else localStorage.setItem(KEY, choice)
  applyTheme()
}

prefersLight.addEventListener('change', applyTheme)

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export const useTheme = (): Theme => useSyncExternalStore(subscribe, currentTheme)
export const useThemeChoice = (): ThemeChoice => useSyncExternalStore(subscribe, themeChoice)
