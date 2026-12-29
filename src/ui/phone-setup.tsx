import type { JSX, ReactNode } from 'react'

export type PhoneKind = 'iphone' | 'android'

interface Step { title: ReactNode; detail?: ReactNode }

/** Why the phone is asked to install anything at all. */
export function WhyCertificate(): JSX.Element {
  return <p className="help-note">Why a certificate? This certificate encrypts communication between your phone and this computer, helping protect your messages and voice from being read or changed on your private network. Installing it lets your phone verify that it has reached this specific computer.</p>
}

/** iPhone / Android switch, shared by the desktop panel and the phone's setup page. */
export function PhoneKindTabs({ value, onChange }: { value: PhoneKind; onChange: (kind: PhoneKind) => void }): JSX.Element {
  return <span className="help-seg" role="group" aria-label="Phone type">
    {([['iphone', 'iPhone'], ['android', 'Android']] as const).map(([kind, label]) =>
      <button key={kind} type="button" className={value === kind ? 'on' : ''} aria-pressed={value === kind} onClick={() => onChange(kind)}>{label}</button>)}
  </span>
}

/** How to trust the certificate and pair. `download` and `pair` differ between the two
 * screens; everything a user does in the phone's own settings is written once, here. */
export function PhoneSetupSteps({ phone, download, pair }: { phone: PhoneKind; download: Step; pair: Step }): JSX.Element {
  const steps: Step[] = phone === 'iphone' ? [
    download,
    { title: 'Install the profile', detail: 'Settings → Profile Downloaded (or General → VPN & Device Management) → Install.' },
    { title: 'Compare the fingerprint', detail: 'General → VPN & Device Management → the profile → More Details → the certificate. Its SHA-256 fingerprint must match the one on the computer. If it differs, remove the profile.' },
    { title: 'Turn on full trust', detail: 'Settings → General → About → Certificate Trust Settings → switch on the Lemonade Stand certificate.' },
    pair,
    { title: 'Add to Home Screen', detail: 'In Safari, Share → Add to Home Screen.' }
  ] : [
    download,
    { title: 'Install it as a CA certificate', detail: 'Settings → Security & privacy → More security settings → Encryption & credentials → Install a certificate → CA certificate. Names vary by phone; searching Settings for “CA certificate” also finds it. Android may warn that the network can be monitored: this certificate only covers this computer and private network addresses.' },
    { title: 'Compare the fingerprint', detail: 'Encryption & credentials → Trusted credentials → User → the certificate. Its SHA-256 fingerprint must match the one on the computer. If it differs, remove the certificate.' },
    pair,
    { title: 'Add to Home screen', detail: 'In Chrome, menu (⋮) → Add to Home screen.' }
  ]
  return <ol className="help-card help-steps">
    {steps.map((step, i) => <li className="help-row" key={`${phone}-${i}`}>
      <span>{step.title}{step.detail && <small>{step.detail}</small>}</span>
    </li>)}
  </ol>
}
