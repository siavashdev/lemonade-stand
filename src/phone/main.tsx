import { StrictMode, useEffect, useState } from 'react'
import type { JSX, ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/inter/wght.css'
import '@fontsource-variable/jetbrains-mono/wght.css'
import '../renderer/styles.css'
import './styles.css'
import { Chat } from './Chat'
import { TopBar } from './chrome'
import { applyTheme } from './theme'
import { MonogramIcon } from '../renderer/icons'
import { PhoneKindTabs, PhoneSetupSteps, WhyCertificate, type PhoneKind } from '../ui/phone-setup'

interface Setup { certificate: string; profile: string }

async function post(path: string, body: object): Promise<Record<string, unknown>> {
  const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const value = await response.json() as Record<string, unknown>
  if (!response.ok) throw new Error(typeof value.error === 'string' ? value.error : `Request failed (${response.status}).`)
  return value
}

function Pair(): JSX.Element {
  const [code, setCode] = useState(new URLSearchParams(location.search).get('code') ?? '')
  const [request, setRequest] = useState<{ id: string; confirmation: string } | null>(null)
  const [error, setError] = useState('')
  const [paired, setPaired] = useState(false)

  async function pair(): Promise<void> {
    setError('')
    try {
      const result = await post('/api/pair', { code })
      setRequest({ id: String(result.requestId), confirmation: String(result.confirmation) })
    } catch (error) { setError(String(error)) }
  }

  useEffect(() => {
    if (code && location.pathname === '/pair') void pair()
  }, [])

  useEffect(() => {
    if (!request) return
    const timer = setInterval(() => {
      void post('/api/pair/status', { code, requestId: request.id }).then((result) => {
        if (result.status === 'approved') {
          setPaired(true)
          location.assign('/')
        }
      }).catch((error) => setError(String(error)))
    }, 1000)
    return () => clearInterval(timer)
  }, [request, code])

  return <section className="phone-card">
    <h1>Pair this phone</h1>
    <p>On your computer, open <strong>Phone access → Add a phone</strong>.</p>
    <label>Pairing code
      <input value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="8-character code" autoCapitalize="characters" />
    </label>
    <button onClick={() => void pair()} disabled={!code || !!request}>Pair</button>
    {request && <div className="phone-confirm"><span>Matching number</span><strong>{request.confirmation}</strong><p>Check it on the computer, then press <strong>Allow</strong>.</p></div>}
    {paired && <p>Paired. Opening your chats…</p>}
    {error && <p className="phone-error" role="alert">{error}</p>}
  </section>
}

function Setup(): JSX.Element {
  const [setup, setSetup] = useState<Setup | null>(null)
  const [error, setError] = useState('')
  const [phone, setPhone] = useState<PhoneKind>('iphone')
  useEffect(() => {
    void fetch('/api/setup').then(async (r) => {
      if (!r.ok) throw new Error(`Could not load certificate (${r.status}).`)
      setSetup(await r.json() as Setup)
    }).catch((error) => setError(String(error)))
  }, [])
  return <section className="phone-card">
    <h1>Trust this computer</h1>
    <WhyCertificate />
    <PhoneKindTabs value={phone} onChange={setPhone} />
    {setup && <PhoneSetupSteps phone={phone}
      download={{ title: phone === 'iphone'
        ? <a className="phone-button" href={setup.profile}>Install the certificate profile</a>
        : <a className="phone-button" href={setup.certificate}>Download the certificate</a> }}
      pair={{ title: 'Scan “2. Pair” on the computer', detail: 'Codes last two minutes; if yours expired during setup, press Add a phone again on the computer. Check that both screens show the same matching number, then press Allow this phone on the computer.' }} />}
    {error && <p className="phone-error" role="alert">{error}</p>}
  </section>
}

function Shell({ children }: { children: ReactNode }): JSX.Element {
  return <main className="phone-app"><TopBar />{children}</main>
}

function Home(): JSX.Element {
  const [paired, setPaired] = useState<boolean | null>(null)
  useEffect(() => {
    void fetch('/api/status').then((r) => r.json()).then((v) => setPaired(v.paired === true)).catch(() => setPaired(false))
  }, [])
  if (paired === null) return <Shell><p className="phone-loading"><MonogramIcon className="thinking-mark" />Connecting…</p></Shell>
  if (!paired) return <Shell><Pair /></Shell>
  // Chat fills the screen with its own header.
  return <Chat />
}

function App(): JSX.Element {
  if (location.pathname === '/setup') return <Shell><Setup /></Shell>
  if (location.pathname === '/pair') return <Shell><Pair /></Shell>
  return <Home />
}

const root = document.getElementById('root')
if (!root) throw new Error('Missing phone root')
applyTheme()
createRoot(root).render(<StrictMode><App /></StrictMode>)
if (location.protocol === 'https:' && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('/sw.js').catch((error) => console.error('Could not register the phone app:', error))
}
