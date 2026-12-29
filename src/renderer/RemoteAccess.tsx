import { useEffect, useState } from 'react'
import type { JSX } from 'react'
import type { RemoteCommand, RemoteState } from '@shared/remote'
import { PhoneKindTabs, PhoneSetupSteps, WhyCertificate, type PhoneKind } from '../ui/phone-setup'
import { DevicePhoneMobileIcon, XMarkIcon } from './icons'

export function RemoteAccess({ onClose }: { onClose: () => void }): JSX.Element {
  const [state, setState] = useState<RemoteState | null>(null)
  const [error, setError] = useState('')
  const [phone, setPhone] = useState<PhoneKind>('iphone')

  useEffect(() => {
    const off = window.api.onRemoteState(setState)
    window.api.getRemoteState().then(setState).catch((e) => setError(String(e)))
    return off
  }, [])

  function command(command: RemoteCommand): void {
    setError('')
    void window.api.remoteCommand(command).then(setState).catch((e) => setError(String(e)))
  }

  return <div className="pantry-overlay history-overlay" onClick={onClose}>
    <aside className="pantry history-panel remote-panel" role="dialog" aria-modal="true" aria-label="Phone access" onClick={(e) => e.stopPropagation()}>
      <header className="pantry-head">
        <div><h2><DevicePhoneMobileIcon /> Phone access</h2><p className="pantry-sub">Reach your chats from iPhone or Android on this network only.</p></div>
        <button className="pantry-close" onClick={onClose} aria-label="Close" title="Close"><XMarkIcon /></button>
      </header>
      <div className="help-body">
        {(error || state?.error) && <p className="remote-error" role="alert">{error || state?.error}</p>}
        {!state ? <p className="help-note">Loading…</p> : <>
          <h3 className="pantry-section">Access</h3>
          <div className="help-card">
            <label className="help-row">
              <span>Phone access<small>{state.running ? 'On' : state.enabled ? 'Starting or paused' : 'Off'}. Nothing leaves your network: no account or cloud relay.</small></span>
              <input type="checkbox" role="switch" className="switch" checked={state.enabled} onChange={(e) => command({ type: 'enable', enabled: e.target.checked })} />
            </label>
            <label className="help-row">
              <span>Keep this computer awake<small>While Phone access is on</small></span>
              <input type="checkbox" role="switch" className="switch" checked={state.keepAwake} onChange={(e) => command({ type: 'keep-awake', enabled: e.target.checked })} />
            </label>
            <label className="help-row">
              <span>Network{state.running && <small>{state.address}:{state.port}</small>}</span>
              <select className="remote-select" value={state.address ?? ''} onChange={(e) => command({ type: 'address', address: e.target.value })}>
                <option value="" disabled>Choose a private network</option>
                {state.address && !state.interfaces?.some((i) => i.address === state.address) && <option value={state.address}>{state.address} (unavailable)</option>}
                {state.interfaces?.map((i) => <option key={i.address} value={i.address}>{i.name} — {i.address}</option>)}
              </select>
            </label>
          </div>
          {state.warning && <p className="remote-warning" role="status">{state.warning}</p>}
          {state.networkPaused && <button className="help-btn primary remote-resume" onClick={() => command({ type: 'resume-network' })}>Use the current network</button>}

          <h3 className="pantry-section">Add a phone</h3>
          {!state.pairing ? <div className="help-card">
            <div className="help-row">
              <span>Pair a new phone<small>{state.running ? 'Shows two QR codes to scan with the phone.' : 'Turn on Phone access first.'}</small></span>
              <button className="help-btn primary" disabled={!state.running} onClick={() => command({ type: 'pair' })}>Add a phone</button>
            </div>
          </div> : <section className="help-card remote-pair">
            <div className="remote-qrs">
              <div><strong>1. Trust this computer</strong><img src={state.pairing.setupQr} alt="QR code to install the certificate" /><a href={state.pairing.setupUrl}>{state.pairing.setupUrl}</a></div>
              <div><strong>2. Pair</strong><img src={state.pairing.pairQr} alt="QR code to pair the phone" /><a href={state.pairing.pairUrl}>{state.pairing.pairUrl}</a></div>
            </div>
            <p>Typed code: <strong>{state.pairing.code}</strong> · Matching number: <strong>{state.pairing.confirmation}</strong></p>
            <div className="remote-actions">
              {!state.pairing.approved && <button className="help-btn primary" disabled={!state.pairing.requested} onClick={() => command({ type: 'approve' })}>{state.pairing.requested ? 'Allow this phone' : 'Waiting for the phone…'}</button>}
              <button className="help-btn" onClick={() => command({ type: 'cancel-pair' })}>{state.pairing.approved ? 'Done' : 'Cancel'}</button>
            </div>
          </section>}

          <h3 className="pantry-section">How to set up your phone</h3>
          <WhyCertificate />
          <div className="remote-setup-head">
            <span className="help-note">Same Wi-Fi as this computer, phone VPN off.</span>
            <PhoneKindTabs value={phone} onChange={setPhone} />
          </div>
          <PhoneSetupSteps phone={phone}
            download={{ title: 'Scan “1. Trust this computer”', detail: phone === 'iphone' ? 'Use the Camera, open the page in Safari and tap Install the certificate profile.' : 'Open the page in Chrome and tap Download the certificate.' }}
            pair={{ title: 'Scan “2. Pair”', detail: 'Codes last two minutes; if yours expired during setup, press Add a phone again. Check that both screens show the same matching number, then press Allow this phone here.' }} />
          {state.fingerprint && <div className="help-card remote-fingerprint"><div className="help-row">
            <span>This computer’s certificate fingerprint (SHA-256)<code>{state.fingerprint}</code></span>
          </div></div>}
          <p className="help-note">Page will not load? Allow TCP ports 8443 and 18443 through this computer’s firewall and avoid guest Wi-Fi. If this computer’s IP address changes, pair the phone again; reserving the address in your router prevents that.</p>

          <h3 className="pantry-section">Paired phones</h3>
          <div className="help-card">
            {state.devices.length === 0 ? <div className="help-row"><span><small>No phones paired.</small></span></div> : state.devices.map((d) => <div key={d.id} className="help-row">
              <span>{d.name}</span><button className="help-btn" onClick={() => command({ type: 'revoke', id: d.id })}>Revoke</button>
            </div>)}
          </div>
          <button className="help-btn remote-reset" onClick={() => { if (confirm('Reset the certificate? Every phone will need to pair again.')) command({ type: 'reset-certificate' }) }}>Reset certificate (unpairs phones)</button>
        </>}
      </div>
    </aside>
  </div>
}
