import { useEffect, useState } from 'react'
import type { JSX, ReactNode } from 'react'
import { ChartBarIcon, ClockIcon, Cog6ToothIcon, PitcherIcon, PlusIcon } from '../renderer/icons'
import { BrandLogo } from '../ui/logo'

export type Tab = 'chats' | 'chat' | 'status' | 'pitchers' | 'settings' | 'models'

export function TopBar({ offline = false }: { offline?: boolean }): JSX.Element {
  return <header className="phone-top">
    <span className="phone-brand"><BrandLogo />Lemonade Stand</span>
    <span className={`phone-pill ${offline ? 'offline' : ''}`}><i className="phone-dot" />{offline ? 'Offline' : 'Local network'}</span>
  </header>
}

/** The visible height while the on-screen keyboard is up, else 0. The keyboard covers
 * the page rather than shrinking it, so the app has to size itself to what is left. */
export function useKeyboardHeight(): number {
  const [height, setHeight] = useState(0)
  useEffect(() => {
    const view = window.visualViewport
    if (!view) return
    const measure = (): void => {
      // A pinch zoom also shrinks the visual viewport, so it doesn't count.
      const covered = view.scale < 1.1 && document.documentElement.clientHeight - view.height > 150
      setHeight(covered ? view.height : 0)
      // Safari pans the page to reveal the input; the resized app needs no panning.
      if (covered) window.scrollTo(0, 0)
    }
    view.addEventListener('resize', measure)
    view.addEventListener('scroll', measure)
    return () => {
      view.removeEventListener('resize', measure)
      view.removeEventListener('scroll', measure)
    }
  }, [])
  return height
}

export function TabBar({ tab, fresh, locked, waiting, onTab, onNew }: { tab: Tab; fresh: boolean; locked: boolean; waiting: number; onTab: (tab: Tab) => void; onNew: () => void }): JSX.Element {
  const item = (label: string, icon: ReactNode, selected: boolean, onClick: () => void, badge = 0): JSX.Element =>
    <button type="button" aria-pressed={selected} onClick={onClick}>
      {icon}<span>{label}</span>{badge > 0 && <b className="phone-badge">{badge}</b>}
    </button>
  return <nav className="phone-tabbar">
    {item('Chats', <ClockIcon />, tab === 'chats' || (tab === 'chat' && !fresh), () => onTab('chats'), waiting)}
    {item('Pitchers', <PitcherIcon />, tab === 'pitchers', () => onTab('pitchers'))}
    <button type="button" className="phone-new" aria-pressed={tab === 'chat' && fresh} disabled={locked} onClick={onNew}>
      <i><PlusIcon strokeWidth={2.2} /></i><span>New</span>
    </button>
    {item('Status', <ChartBarIcon />, tab === 'status', () => onTab('status'))}
    {item('Settings', <Cog6ToothIcon />, tab === 'settings', () => onTab('settings'))}
  </nav>
}
