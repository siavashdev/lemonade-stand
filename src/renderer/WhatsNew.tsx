import { useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import { XMarkIcon } from './icons'
import { markWhatsNewSeen, WHATS_NEW_HTML } from './whats-new'

export function WhatsNew({ onClose }: { onClose: () => void }): JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null)
  const page = useRef<HTMLDivElement>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    const panel = dialog.current
    panel?.showModal()
    // Focus the page rather than the first button: keys scroll it, and nothing looks selected.
    page.current?.focus()
    markWhatsNewSeen()
    return () => panel?.close()
  }, [])

  // A shadow root keeps the page's styles and the app's apart. Theme variables
  // still reach it, so it follows light and dark.
  useEffect(() => {
    const host = page.current
    if (!host) return
    const root = host.shadowRoot ?? host.attachShadow({ mode: 'open' })
    root.innerHTML = WHATS_NEW_HTML
    // It is for reading: a link in it must not navigate the app window away.
    root.querySelectorAll('a[href], area[href]').forEach((link) => link.removeAttribute('href'))
  }, [])

  return (
    <dialog
      ref={dialog}
      className="whats-new"
      aria-labelledby="whats-new-title"
      onCancel={(event) => { event.preventDefault(); onClose() }}
      // Only the backdrop's clicks target the dialog itself.
      onClick={(event) => { if (event.target === event.currentTarget) onClose() }}
    >
      <header className="pantry-head">
        <h2 id="whats-new-title">What&apos;s new</h2>
        <button className="pantry-close" onClick={onClose} aria-label="Close" title="Close">
          <XMarkIcon />
        </button>
      </header>
      <div className="whats-new-body" ref={page} tabIndex={-1} />
      <footer className="whats-new-foot">
        {error && <small role="status">{error}</small>}
        <button
          className="help-btn"
          title="Earlier features are listed on the releases page"
          onClick={() => void window.api.openReleases().catch((reason) => setError(String(reason)))}
        >
          All releases
        </button>
        <button className="help-btn primary" onClick={onClose}>Got it</button>
      </footer>
    </dialog>
  )
}
