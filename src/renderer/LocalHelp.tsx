import { useEffect, useState } from 'react'
import type { JSX } from 'react'

interface Props {
  onClose: () => void
  textSize: number
  setTextSize: (size: number) => void
  reducedMotion: boolean
  setReducedMotion: (enabled: boolean) => void
  updateChecks: boolean
  setUpdateChecks: (enabled: boolean) => void
  releaseStatus: { update?: string; error?: string }
}

export function LocalHelp(props: Props): JSX.Element {
  const [folder, setFolder] = useState('')
  const [instructions, setInstructions] = useState<Awaited<ReturnType<typeof window.api.getInstructions>>>()
  const [status, setStatus] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    let active = true
    Promise.all([window.api.getDataFolder(), window.api.getInstructions()])
      .then(([path, saved]) => {
        if (!active) return
        setFolder(path)
        setInstructions(saved)
      })
      .catch((error) => { if (active) setStatus(String(error)) })
    return () => { active = false }
  }, [])
  async function save(): Promise<void> {
    if (!instructions) return
    setSaving(true)
    try {
      await window.api.saveInstructions(instructions.root, instructions.global, instructions.project)
      setStatus('Instructions saved for future turns.')
    } catch (error) {
      setStatus(String(error))
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="pantry-overlay" onClick={props.onClose}>
      <aside className="pantry local-help" role="dialog" aria-modal="true" aria-label="Help and preferences" onClick={(e) => e.stopPropagation()}>
        <header className="pantry-head">
          <h2>Help &amp; preferences</h2>
          <button className="pantry-close" onClick={props.onClose} aria-label="Close" autoFocus>×</button>
        </header>
        <div className="local-help-body">
          <section>
            <h3>Getting started</h3>
            <ol>
              <li>Connect to Lemonade and choose a downloaded chat model in Models.</li>
              <li>Enable tools in the Pantry. For file tasks, choose a folder the agent may access.</li>
              <li>Try a starter prompt. Review approval cards before letting a tool make changes.</li>
            </ol>
            <p>Use Ctrl or Command + Shift + N for a new chat, + Shift + F for History search, and Escape to stop an active turn. Up Arrow recalls your last message from an empty composer. Type <code>/compact</code> to free context or <code>/model</code> to open Models.</p>
          </section>
          <section>
            <h3>Display</h3>
            <label>Chat text size{' '}
              <select value={props.textSize} onChange={(e) => props.setTextSize(Number(e.target.value))}>
                <option value={16}>Default</option><option value={18}>Large</option><option value={20}>Extra large</option>
              </select>
            </label>
            <label><input type="checkbox" checked={props.reducedMotion} onChange={(e) => props.setReducedMotion(e.target.checked)} /> Reduce motion (also follows your system setting)</label>
          </section>
          <section>
            <h3>Agent instructions</h3>
            {instructions && (
              <>
                <label>Global instructions<textarea rows={4} maxLength={8000} disabled={saving} value={instructions.global}
                  onChange={(e) => setInstructions({ ...instructions, global: e.target.value })} /></label>
                {instructions.root ? (
                  <label>Project instructions for <code>{instructions.root}</code><textarea rows={4} maxLength={8000} disabled={saving} value={instructions.project}
                    onChange={(e) => setInstructions({ ...instructions, project: e.target.value })} /></label>
                ) : <p>Enable Filesystem and choose a folder to add project instructions.</p>}
                <p>The agent also reads an <code>AGENTS.md</code> at the project's root, if present. Only use folders you trust.</p>
                <button className="continue-chip" disabled={saving} onClick={() => void save()}>Save instructions</button>
              </>
            )}
            {status && <p role="status">{status}</p>}
          </section>
          <section>
            <h3>Where your data lives</h3>
            <p>Chats, preferences, and recipes are stored on this computer. Filesystem tools use the folder you choose in the Pantry.</p>
            {folder && <p>App data folder: <code>{folder}</code></p>}
          </section>
          <section>
            <h3>Updates</h3>
            <label><input type="checkbox" checked={props.updateChecks} onChange={(e) => props.setUpdateChecks(e.target.checked)} /> Check GitHub for a new version on startup (off by default; sends no chat or project data)</label>
            {props.releaseStatus.error && <p role="status">Could not check for updates: {props.releaseStatus.error}</p>}
            {props.releaseStatus.update && <p role="status">Version {props.releaseStatus.update} is available.</p>}
            <button className="continue-chip" onClick={() => void window.api.openReleases().catch((error) => setStatus(String(error)))}>Open release page</button>
          </section>
        </div>
      </aside>
    </div>
  )
}
