import { useEffect, useMemo, useState } from 'react'
import type { JSX } from 'react'
import DOMPurify from 'dompurify'
import { marked } from 'marked'
import type { Napkin } from '@shared/types'

export function NapkinContent({ napkin, theme }: { napkin: Napkin; theme: 'light' | 'dark' }): JSX.Element {
  if (napkin.kind === 'code') return <pre className="napkin-code"><code data-lang={napkin.language ?? 'text'}>{napkin.content}</code></pre>
  if (napkin.kind === 'image') {
    const mime = napkin.mimeType && /^image\/[a-z0-9.+-]+$/i.test(napkin.mimeType) ? napkin.mimeType : 'image/png'
    return <div className="napkin-img-wrap"><img className="napkin-img" src={`data:${mime};base64,${napkin.content.replace(/\s+/g, '')}`} alt={napkin.alt ?? napkin.title} /></div>
  }
  if (napkin.kind === 'mermaid') return <MermaidNapkin napkin={napkin} theme={theme} />
  if (napkin.kind === 'svg') return <SvgNapkin napkin={napkin} />
  return <MarkdownNapkin napkin={napkin} />
}

function MarkdownNapkin({ napkin }: { napkin: Napkin }): JSX.Element {
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(napkin.content, { async: false })), [napkin.content])
  return <div className="napkin-md" dangerouslySetInnerHTML={{ __html: html }} />
}

function SvgNapkin({ napkin }: { napkin: Napkin }): JSX.Element {
  const html = useMemo(() => DOMPurify.sanitize(napkin.content, { USE_PROFILES: { svg: true, svgFilters: true } }), [napkin.content])
  return <div className="napkin-svg" dangerouslySetInnerHTML={{ __html: html }} />
}

function MermaidNapkin({ napkin, theme }: { napkin: Napkin; theme: 'light' | 'dark' }): JSX.Element {
  const [svg, setSvg] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let cancelled = false
    setSvg(null)
    setError(null)
    void (async () => {
      try {
        const mermaid = (await import('mermaid')).default
        mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: theme === 'dark' ? 'dark' : 'default' })
        const rendered = await mermaid.render(`napkin-mermaid-${Math.random().toString(36).slice(2)}`, napkin.content)
        if (!cancelled) setSvg(rendered.svg)
      } catch (error) { if (!cancelled) setError(error instanceof Error ? error.message : String(error)) }
    })()
    return () => { cancelled = true }
  }, [napkin.content, theme])
  if (error) return <div className="napkin-mermaid-err"><p>Couldn&apos;t render the diagram: {error}</p><pre className="napkin-code"><code>{napkin.content}</code></pre></div>
  if (!svg) return <div className="napkin-empty">Rendering diagram…</div>
  return <div className="napkin-mermaid" dangerouslySetInnerHTML={{ __html: svg }} />
}
