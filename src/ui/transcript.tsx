import { useEffect, useMemo, useRef, useState } from 'react'
import type { JSX, ReactNode, UIEvent } from 'react'
import DOMPurify from 'dompurify'
import { marked } from 'marked'
import type { PlanStep, TranscriptEntry } from '@shared/types'
import { CopyIcon } from '../renderer/icons'
import { displayIpcError } from './ipc-error'

export function PlanSteps({ steps, className = '' }: { steps: PlanStep[]; className?: string }): JSX.Element {
  return <ul className={`plan-list ${className}`}>
    {steps.map((step, i) => <li key={i} className={`plan-step ${step.status}`}>
      <span className="plan-mark" aria-hidden="true" /><span className="plan-step-text">{step.title}</span>
    </li>)}
  </ul>
}

export function useCopyText(): { copy: (text: string) => Promise<void>; status: string } {
  const [status, setStatus] = useState('')
  async function copy(text: string): Promise<void> {
    try { await navigator.clipboard.writeText(text); setStatus('Copied') }
    catch (error) { setStatus(`Copy failed: ${String(error)}`) }
  }
  return { copy, status }
}

export function ReplyContent({ entry, actions }: { entry: Extract<TranscriptEntry, { kind: 'assistant' }>; actions?: ReactNode }): JSX.Element {
  const contentRef = useRef<HTMLDivElement>(null)
  const { copy, status } = useCopyText()
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(entry.text, { async: false })), [entry.text])
  const [blocks, setBlocks] = useState<string[]>([])
  useEffect(() => {
    if (!entry.streaming) setBlocks(Array.from(contentRef.current?.querySelectorAll('pre code') ?? [], (code) => code.textContent ?? ''))
  }, [entry.streaming, html])
  const stats = entry.stats
  return <>
    <div ref={contentRef} dangerouslySetInnerHTML={{ __html: html }} />
    {!entry.streaming && <div className="reply-footer">
      <button className="continue-chip message-action" title="Copy reply" aria-label="Copy reply"
        onClick={() => void copy(entry.text)}><CopyIcon /></button>
      {blocks.map((text, i) => <button key={i} className="continue-chip" onClick={() => void copy(text)}>
        {blocks.length === 1 ? 'Copy code' : `Copy code ${i + 1}`}
      </button>)}
      {actions}
      {stats && <span>{(stats.durationMs / 1000).toFixed(1)}s · {stats.steps} steps · {stats.toolCalls} tool calls · {stats.modelRetries} retries</span>}
      {stats?.receipt && (stats.receipt.files.length > 0 || stats.receipt.pages.length > 0 || stats.receipt.failures.length > 0) &&
        <details className="turn-receipt">
          <summary>Receipt · {stats.receipt.files.length} files · {stats.receipt.pages.length} pages · {stats.receipt.failures.length} issues</summary>
          {stats.receipt.files.length > 0 && <div><strong>Files changed</strong><ul>
            {stats.receipt.files.map((path) => <li key={path}><code>{path}</code></li>)}
          </ul></div>}
          {stats.receipt.pages.length > 0 && <div><strong>Pages visited</strong><ul>
            {stats.receipt.pages.map((url) => <li key={url}><code>{url}</code></li>)}
          </ul></div>}
          {stats.receipt.failures.length > 0 && <div><strong>Calls that did not complete</strong><ul>
            {stats.receipt.failures.map((failure, index) => <li key={`${failure}-${index}`}>{failure}</li>)}
          </ul></div>}
          {stats.receipt.truncated && <div>Some receipt items were omitted.</div>}
        </details>}
      {status && <span role="status">{status}</span>}
    </div>}
  </>
}

export function ToolLine({ entry, onUndo, undoDisabled = false, undone = false }: { entry: Extract<TranscriptEntry, { kind: 'tool' }>; onUndo?: (token: string) => Promise<void>; undoDisabled?: boolean; undone?: boolean }): JSX.Element {
  const [undoing, setUndoing] = useState(false)
  const [undoStatus, setUndoStatus] = useState('')
  async function undo(): Promise<void> {
    if (!entry.undoToken || !onUndo || undoing || undone) return
    setUndoing(true)
    setUndoStatus('')
    try { await onUndo(entry.undoToken); setUndoStatus('Undone') }
    catch (error) { setUndoStatus(displayIpcError(error)) }
    finally { setUndoing(false) }
  }
  const status = entry.ok === false ? 'Failed' : entry.ok ? 'Succeeded' : entry.callId ? 'Running' : 'Call'
  const input = entry.input ?? (entry.ok === undefined ? entry.detail : undefined)
  return <details className={`line tool ${entry.ok === false ? 'tool-err' : ''}`}>
    <summary>
      <span className="tool-label">{entry.label}</span>
      <span className="tool-status">{status}{entry.durationMs !== undefined && ` · ${(entry.durationMs / 1000).toFixed(2)}s`}
        {entry.undoToken && onUndo && !undoDisabled && !undoing && !undone && undoStatus !== 'Undone' && ' · Undo available'}
      </span>
    </summary>
    {input !== undefined && <div>Input<pre className="file-diff">{input || '(unavailable)'}</pre></div>}
    {entry.ok !== undefined && <div>Output<pre className="file-diff">{entry.detail || '(empty)'}</pre></div>}
    {entry.fileDiff && <details className="tool-file-diff"><summary>View file diff</summary><pre className="file-diff">{entry.fileDiff}</pre></details>}
    {entry.undoToken && onUndo && <div className="tool-undo">
      <button type="button" disabled={undoDisabled || undoing || undone || undoStatus === 'Undone'} onClick={() => void undo()}>
        {undoing ? 'Undoing…' : undone || undoStatus === 'Undone' ? 'Undone' : 'Undo'}
      </button>
      {undoStatus && undoStatus !== 'Undone' && <span role="alert">{undoStatus}</span>}
    </div>}
  </details>
}

export function ReasoningLine({ entry, icon }: { entry: Extract<TranscriptEntry, { kind: 'reasoning' }>; icon?: ReactNode }): JSX.Element {
  const streaming = entry.streaming ?? false
  const [open, setOpen] = useState(streaming)
  const bodyRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  useEffect(() => { setOpen(streaming) }, [streaming])
  useEffect(() => { const body = bodyRef.current; if (open && body && stickRef.current) body.scrollTop = body.scrollHeight }, [entry.text, open])
  function scroll(e: UIEvent<HTMLDivElement>): void {
    const el = e.currentTarget
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8
  }
  return <details className={`line reasoning ${streaming ? 'streaming' : ''}`} open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
    <summary className="reasoning-summary">{icon}<span className="reasoning-gist">{streaming ? 'Thinking…' : reasoningSummary(entry.text)}</span></summary>
    <div className="reasoning-body" ref={bodyRef} onScroll={scroll}>{entry.text}</div>
  </details>
}

function reasoningSummary(text: string): string {
  const firstLine = text.trim().split(/\n+/)[0] ?? ''
  const firstSentence = (firstLine.split(/(?<=[.!?])\s/)[0] ?? firstLine).trim()
  let gist = firstSentence.replace(/^(i'?m|i am|i've|i have|i'?ll|i will|i need to|i should|i want to|let me|let's|first,?|now,?|okay,?|ok,?|so,?|looking at|checking|considering)\s+/i, '').trim()
  if (!gist) gist = firstSentence
  if (gist.length > 72) gist = gist.slice(0, 72)
  gist = gist.replace(/[\s.,;:…]+$/, '')
  if (!gist) return 'Reasoned it through…'
  return `Reasoned ${gist.charAt(0).toLowerCase()}${gist.slice(1)}…`
}

export function ApprovalDiff({ preview, warning }: { preview?: { path: string; diff: string; warning?: string }; warning?: string }): JSX.Element | null {
  if (!preview && !warning) return null
  return <>
    {preview && <details className="approval-file-preview" open><summary>Review changes to {preview.path}</summary><pre className="file-diff">{preview.diff}</pre>{preview.warning && <div className="approval-hint">{preview.warning}</div>}</details>}
    {!preview && warning && <div className="approval-hint">{warning}</div>}
  </>
}
