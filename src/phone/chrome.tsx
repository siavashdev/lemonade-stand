import type { JSX, ReactNode } from 'react'
import { ChartBarIcon, ClockIcon, MoonIcon, PitcherIcon, PlusIcon, SunIcon } from '../renderer/icons'
import { BrandLogo } from '../ui/logo'
import { setThemeChoice, useTheme } from './theme'

export type Tab = 'chats' | 'chat' | 'status' | 'pitchers'

export function TopBar({ offline = false }: { offline?: boolean }): JSX.Element {
  const theme = useTheme()
  const other = theme === 'dark' ? 'light' : 'dark'
  return <header className="phone-top">
    <span className="phone-brand"><BrandLogo />Lemonade Stand</span>
    <span className="phone-top-right">
      <span className={`phone-pill ${offline ? 'offline' : ''}`}><i className="phone-dot" />{offline ? 'Offline' : 'Local network'}</span>
      <button type="button" className="phone-icon-btn" aria-label={`Switch to ${other} theme`} onClick={() => setThemeChoice(other)}>
        {theme === 'dark' ? <SunIcon /> : <MoonIcon />}
      </button>
    </span>
  </header>
}

export function TabBar({ tab, fresh, waiting, onTab, onNew }: { tab: Tab; fresh: boolean; waiting: number; onTab: (tab: Tab) => void; onNew: () => void }): JSX.Element {
  const item = (label: string, icon: ReactNode, selected: boolean, onClick: () => void, badge = 0): JSX.Element =>
    <button type="button" aria-pressed={selected} onClick={onClick}>
      {icon}<span>{label}</span>{badge > 0 && <b className="phone-badge">{badge}</b>}
    </button>
  return <nav className="phone-tabbar">
    {item('Chats', <ClockIcon />, tab === 'chats' || (tab === 'chat' && !fresh), () => onTab('chats'), waiting)}
    {item('New', <PlusIcon />, tab === 'chat' && fresh, onNew)}
    {item('Pitchers', <PitcherIcon />, tab === 'pitchers', () => onTab('pitchers'))}
    {item('Status', <ChartBarIcon />, tab === 'status', () => onTab('status'))}
  </nav>
}
