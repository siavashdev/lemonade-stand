/// <reference types="vite/client" />
// The What's new page (releases/whats-new.html, curated for each release) and whether
// this version of it has been shown.
import page from '../../releases/whats-new.html?raw'

export const WHATS_NEW_HTML = page

const SEEN_KEY = 'whatsNewSeen'

/** Fingerprint of the page. Comments and whitespace are ignored, so only a visible
 * edit shows it again. scripts/check-release.mjs compares releases the same way. */
export function whatsNewKey(html: string): string {
  const text = html.replace(/<!--[\s\S]*?-->/g, '').replace(/\s+/g, ' ').trim()
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193)
  return (hash >>> 0).toString(16)
}

/** True on a new install, and after an upgrade that brings a different page. */
export function hasUnseenWhatsNew(storage: Pick<Storage, 'getItem'> = localStorage, html = page): boolean {
  return storage.getItem(SEEN_KEY) !== whatsNewKey(html)
}

export function markWhatsNewSeen(storage: Pick<Storage, 'setItem'> = localStorage, html = page): void {
  storage.setItem(SEEN_KEY, whatsNewKey(html))
}
