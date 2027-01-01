import { StrictMode, useEffect } from 'react'
import type { JSX } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { MonitorPanel } from './MonitorPanel'
import { applyTheme } from './theme'
import '@fontsource-variable/inter/wght.css'
import '@fontsource-variable/inter/wght-italic.css'
import '@fontsource-variable/jetbrains-mono/wght.css'
import './styles.css'

const root = document.getElementById('root')
if (!root) throw new Error('Missing #root element')
applyTheme()

// The detached Monitoring window loads this same page with `#monitor`. It shows
// only the Monitoring view and follows the theme chosen in the main window.
function MonitorWindow(): JSX.Element {
  useEffect(() => {
    document.title = 'Lemonade Stand – Monitoring'
  }, [])
  return <MonitorPanel variant="windowed" />
}

createRoot(root).render(
  <StrictMode>{window.location.hash === '#monitor' ? <MonitorWindow /> : <App />}</StrictMode>
)
