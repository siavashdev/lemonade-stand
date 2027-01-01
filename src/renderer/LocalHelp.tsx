import { useEffect, useState } from 'react'
import type { JSX } from 'react'
import { XMarkIcon } from './icons'
import type { AgentLimits } from '@shared/types'

interface Props {
  onClose: () => void
  textSize: number
  setTextSize: (size: number) => void
  reducedMotion: boolean
  setReducedMotion: (enabled: boolean) => void
  updateChecks: boolean
  setUpdateChecks: (enabled: boolean) => void
  releaseStatus: { update?: string; error?: string }
  onOpenModels: () => void
  onOpenPantry: () => void
  onOpenWhatsNew: () => void
}

const TABS = [
  ['start', 'Start'],
  ['preferences', 'Preferences'],
  ['advanced', 'Advanced'],
  ['instructions', 'Instructions'],
  ['data', 'Data & updates']
] as const

const TEXT_SIZES = [
  [16, 'Default'],
  [18, 'Large'],
  [20, 'Extra large']
] as const

const MOD_KEY = navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl'

const SHORTCUTS: [string, string[]][] = [
  ['New chat', [MOD_KEY, 'Shift', 'N']],
  ['Search History', [MOD_KEY, 'Shift', 'F']],
  ['Find in conversation', [MOD_KEY, 'F']],
  ['Stop the active turn', ['Esc']],
  ['Recall older messages (start with an empty composer)', ['↑']],
  ['Go to newer messages or clear recalled text', ['↓']],
  ['Free up context', ['/compact']],
  ['Open Models', ['/model']]
]

const LIMIT_FIELDS: { key: keyof AgentLimits; label: string; min: number }[] = [
  { key: 'maxSteps', label: 'Step limit per turn', min: 1 },
  { key: 'stallTimeoutSeconds', label: 'Model stall timeout (seconds)', min: 0 },
  { key: 'toolTimeoutSeconds', label: 'Tool timeout (seconds)', min: 0 }
]

function AdvancedSettings(): JSX.Element {
  const [values, setValues] = useState<Record<keyof AgentLimits, string> | null>(null)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    let current = true
    void window.api.getAgentLimits().then((limits) => {
      if (current) setValues({
        maxSteps: String(limits.maxSteps),
        stallTimeoutSeconds: String(limits.stallTimeoutSeconds),
        toolTimeoutSeconds: String(limits.toolTimeoutSeconds)
      })
    }).catch((err) => { if (current) setError(String(err)) })
    return () => { current = false }
  }, [])
  async function save(): Promise<void> {
    if (!values) return
    setError('')
    setStatus('')
    setSaving(true)
    try {
      await window.api.setAgentLimits({
        maxSteps: Number(values.maxSteps),
        stallTimeoutSeconds: Number(values.stallTimeoutSeconds),
        toolTimeoutSeconds: Number(values.toolTimeoutSeconds)
      })
      setStatus('Limits saved.')
    } catch (err) {
      setError(String(err))
    } finally {
      setSaving(false)
    }
  }
  return <>
    <h3 className="pantry-section">Agent limits</h3>
    <p>Changes apply to new turns. A timeout of 0 disables that timeout.</p>
    {values && <form className="help-card" onSubmit={(event) => { event.preventDefault(); void save() }}>
      {LIMIT_FIELDS.map(({ key, label, min }) => <label key={key} className="help-row">
        <span>{label}</span>
        <input className="advanced-limit" type="number" min={min} max={min === 0 ? 2147483 : undefined}
          step={1} required value={values[key]} disabled={saving}
          onChange={(event) => {
            setValues({ ...values, [key]: event.target.value })
            setStatus('')
          }} />
      </label>)}
      <div className="help-row"><button className="help-btn" disabled={saving}>Save limits</button></div>
    </form>}
    {!values && !error && <p role="status">Loading limits…</p>}
    {status && <p role="status">{status}</p>}
    {error && <p role="alert">{error}</p>}
  </>
}

function Switch(props: {
  label: string
  hint: string
  checked: boolean
  onChange: (checked: boolean) => void
}): JSX.Element {
  return (
    <label className="help-row">
      <span>
        {props.label}
        <small>{props.hint}</small>
      </span>
      <input
        type="checkbox"
        role="switch"
        className="switch"
        checked={props.checked}
        onChange={(e) => props.onChange(e.target.checked)}
      />
    </label>
  )
}

export function LocalHelp(props: Props): JSX.Element {
  const [tab, setTab] = useState<(typeof TABS)[number][0]>('start')
  const [folder, setFolder] = useState('')
  const [instructions, setInstructions] = useState<Awaited<ReturnType<typeof window.api.getInstructions>>>()
  const [status, setStatus] = useState('')
  const [releaseError, setReleaseError] = useState('')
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
      <aside className="pantry" role="dialog" aria-modal="true" aria-label="Help and preferences" onClick={(e) => e.stopPropagation()}>
        <header className="pantry-head">
          <h2>Help &amp; preferences</h2>
          <button className="pantry-close" onClick={props.onClose} aria-label="Close" autoFocus><XMarkIcon /></button>
        </header>
        <div className="models-tabs" role="tablist" aria-label="Help and preferences sections">
          {TABS.map(([id, label]) => (
            <button
              key={id}
              className={`models-tab ${tab === id ? 'on' : ''}`}
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
            >
              {label}
              {id === 'data' && props.releaseStatus.update && ' •'}
            </button>
          ))}
        </div>
        <div className="help-body" role="tabpanel">
          {tab === 'advanced' && <AdvancedSettings />}
          {tab === 'start' && (
            <>
              <h3 className="pantry-section">Getting started</h3>
              <ol className="help-card help-steps">
                <li className="help-row">
                  <span>
                    Choose a model
                    <small>Connect to Lemonade or another local model server and pick a chat model.</small>
                  </span>
                  <button className="help-btn" onClick={props.onOpenModels}>Models</button>
                </li>
                <li className="help-row">
                  <span>
                    Enable tools
                    <small>For file tasks, choose a folder the agent may access.</small>
                  </span>
                  <button className="help-btn" onClick={props.onOpenPantry}>Pantry</button>
                </li>
                <li className="help-row">
                  <span>
                    Try a task
                    <small>Review approval cards before a tool makes changes.</small>
                  </span>
                </li>
              </ol>
              <h3 className="pantry-section">Shortcuts</h3>
              <div className="help-card">
                {SHORTCUTS.map(([name, keys]) => (
                  <div className="help-row" key={name}>
                    <span>{name}</span>
                    <span className="help-keys">
                      {keys.map((key) => <kbd key={key}>{key}</kbd>)}
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}
          {tab === 'preferences' && (
            <>
              <h3 className="pantry-section">Display</h3>
              <div className="help-card">
                <div className="help-row">
                  <span>Chat text size</span>
                  <span className="help-seg" role="group" aria-label="Chat text size">
                    {TEXT_SIZES.map(([size, label]) => (
                      <button
                        key={size}
                        className={props.textSize === size ? 'on' : ''}
                        aria-pressed={props.textSize === size}
                        onClick={() => props.setTextSize(size)}
                      >
                        {label}
                      </button>
                    ))}
                  </span>
                </div>
                <Switch
                  label="Reduce motion"
                  hint="Also follows your system setting."
                  checked={props.reducedMotion}
                  onChange={props.setReducedMotion}
                />
              </div>
            </>
          )}
          {tab === 'instructions' && (
            <>
              <h3 className="pantry-section">Agent instructions</h3>
              {instructions && (
                <>
                  <label className="help-field">
                    Global
                    <small>Applies to every chat.</small>
                    <textarea rows={6} maxLength={8000} disabled={saving} value={instructions.global}
                      placeholder="For example: keep answers short and use metric units."
                      onChange={(e) => setInstructions({ ...instructions, global: e.target.value })} />
                  </label>
                  {instructions.root ? (
                    <label className="help-field">
                      This project
                      <small><code>{instructions.root}</code></small>
                      <textarea rows={6} maxLength={8000} disabled={saving} value={instructions.project}
                        placeholder="For example: run the tests before saying you're done."
                        onChange={(e) => setInstructions({ ...instructions, project: e.target.value })} />
                    </label>
                  ) : <p className="help-note">Enable Filesystem and choose a folder to add project instructions.</p>}
                  <div className="help-save">
                    <p className="help-note">The agent also reads an <code>AGENTS.md</code> at the project&apos;s root, if present. Only use folders you trust.</p>
                    <button className="help-btn primary" disabled={saving} onClick={() => void save()}>Save</button>
                  </div>
                </>
              )}
              {status && <p className="help-note" role="status">{status}</p>}
            </>
          )}
          {tab === 'data' && (
            <>
              <h3 className="pantry-section">Updates</h3>
              <div className="help-card">
                <Switch
                  label="Check for new versions on startup"
                  hint="Asks GitHub only. Sends no chat or project data."
                  checked={props.updateChecks}
                  onChange={props.setUpdateChecks}
                />
                <div className="help-row">
                  <span>
                    What&apos;s new
                    <small>The latest features at a glance.</small>
                  </span>
                  <button className="help-btn" onClick={props.onOpenWhatsNew}>Show</button>
                </div>
                <div className="help-row">
                  <span>
                    Release notes and downloads
                    {props.releaseStatus.update && <small role="status">Version {props.releaseStatus.update} is available.</small>}
                    {props.releaseStatus.error && <small role="status">Could not check for updates: {props.releaseStatus.error}</small>}
                    {releaseError && <small role="status">{releaseError}</small>}
                  </span>
                  <button className="help-btn" onClick={() => void window.api.openReleases().catch((error) => setReleaseError(String(error)))}>
                    Open release page
                  </button>
                </div>
              </div>
              <h3 className="pantry-section">Your data</h3>
              <div className="help-card">
                <div className="help-row">
                  <span>
                    Stored on this computer
                    <small>Chats, preferences and recipes. Filesystem tools use the folder you choose in the Pantry.</small>
                    {folder && <small><code>{folder}</code></small>}
                  </span>
                </div>
              </div>
            </>
          )}
        </div>
      </aside>
    </div>
  )
}
