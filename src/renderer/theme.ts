import { useSyncExternalStore } from 'react'

export type Theme = 'light' | 'dark'
export type ThemeChoice = Theme | 'system'

const KEY = 'theme'
const prefersLight = window.matchMedia('(prefers-color-scheme: light)')
const listeners = new Set<() => void>()

function getThemeChoice(): ThemeChoice {
  const saved = localStorage.getItem(KEY)
  return saved === 'light' || saved === 'dark' ? saved : 'system'
}

function getTheme(): Theme {
  const choice = getThemeChoice()
  return choice === 'system' ? (prefersLight.matches ? 'light' : 'dark') : choice
}

export function applyTheme(): void {
  document.documentElement.dataset.theme = getTheme()
  for (const listener of listeners) listener()
}

export function setThemeChoice(choice: ThemeChoice): void {
  if (choice === 'system') localStorage.removeItem(KEY)
  else localStorage.setItem(KEY, choice)
  applyTheme()
}

prefersLight.addEventListener('change', applyTheme)
window.addEventListener('storage', (event) => {
  if ((event.key === KEY || event.key === null) && event.storageArea === localStorage) applyTheme()
})

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export const useTheme = (): Theme => useSyncExternalStore(subscribe, getTheme)
export const useThemeChoice = (): ThemeChoice => useSyncExternalStore(subscribe, getThemeChoice)
