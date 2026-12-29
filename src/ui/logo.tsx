import type { JSX } from 'react'

/** The "LS" tile with its awning, as in the desktop top bar and on the phone. */
export function BrandLogo(): JSX.Element {
  return (
    <svg className="brand-logo" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Lemonade Stand logo">
      <rect className="logo-base" x="4" y="4" width="56" height="56" rx="14" />
      <path d="M4 18 H60 V24 H4 Z" fill="#5aa14e" />
      <path d="M12 18 V24 M24 18 V24 M36 18 V24 M48 18 V24" stroke="#ffffff" strokeWidth="4" />
      <path d="M20 31 V50 H31" fill="none" stroke="#1a1a1e" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M46 35 C46 31 36 31 36 36 C36 40 46 40 46 45 C46 50 36 50 36 46" fill="none" stroke="#1a1a1e" strokeWidth="5" strokeLinecap="round" />
    </svg>
  )
}
