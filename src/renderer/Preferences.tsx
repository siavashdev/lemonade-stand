import { useEffect, useState } from 'react'
import type { JSX } from 'react'
import { XMarkIcon } from './icons'
import { setThemeChoice, useThemeChoice, type ThemeChoice } from './theme'
import type { AgentLimits } from '@shared/types'
import { displayIpcError } from '../ui/ipc-error'

interface Props {
  onClose: () => void
  initialTab: PreferencesTab
  textSize: number
  setTextSize: (size: number) => void
  reducedMotion: boolean
  setReducedMotion: (enabled: boolean) => void
  updateChecks: boolean
  setUpdateChecks: (enabled: boolean) => void
  releaseStatus: { update?: string; error?: string }
  onOpenWhatsNew: () => void
}

const TABS = [
  ['display', 'Display'],
  ['advanced', 'Advanced'],
  ['instructions', 'Instructions'],
  ['data', 'Data & updates']
] as const
type PreferencesTab = (typeof TABS)[number][0]

const TEXT_SIZES = [
  [16, 'Default'],
  [18, 'Large'],
  [20, 'Extra large']
] as const

const THEMES: [ThemeChoice, string][] = [
  ['system', 'System'],
  ['light', 'Light'],
  ['dark', 'Dark']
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
  disabled?: boolean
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
        disabled={props.disabled}
        onChange={(e) => props.onChange(e.target.checked)}
      />
    </label>
  )
}

function BackgroundSettings(): JSX.Element | null {
  const [trayMode, setTrayMode] = useState<Awaited<ReturnType<typeof window.api.getTrayMode>>>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    void window.api.getTrayMode().then((mode) => {
      if (active) setTrayMode(mode)
    }).catch((err) => { if (active) setError(String(err)) })
    return () => { active = false }
  }, [])
  async function change(enabled: boolean): Promise<void> {
    setError('')
    setSaving(true)
    try {
      await window.api.setTrayMode(enabled)
      setTrayMode({ enabled, unavailable: false })
    } catch (err) {
      setError(String(err))
    } finally {
      setSaving(false)
    }
  }
  if (!trayMode && !error) return null
  return <>
    <h3 className="pantry-section">Background</h3>
    {trayMode && <div className="help-card">
      <Switch label="Keep running in the tray"
        hint="Keep Pitchers running after closing the window, even when Phone access is off. Use Quit to stop the app."
        checked={trayMode.enabled} disabled={saving} onChange={(enabled) => void change(enabled)} />
    </div>}
    {(error || trayMode?.unavailable) && <p role="alert">{error ||
      'The system tray is unavailable. Keep the window open if you want Pitchers to keep running.'}</p>}
  </>
}

function StartupSettings(): JSX.Element {
  const [state, setState] = useState<Awaited<ReturnType<typeof window.api.getDesktopStartup>>>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    void window.api.getDesktopStartup().then((value) => {
      if (active) setState(value)
    }).catch((err) => { if (active) setError(String(err)) })
    return () => { active = false }
  }, [])
  async function change(setting: 'login' | 'shortcut', enabled: boolean): Promise<void> {
    if (!state) return
    setError('')
    setSaving(true)
    try {
      if (setting === 'login') {
        const login = await window.api.setLaunchAtLogin(enabled)
        setState({ ...state, login })
      } else {
        await window.api.setQuickAsk(enabled)
        setState({ ...state, quickAsk: enabled, quickAskError: undefined })
      }
    } catch (err) {
      setError(displayIpcError(err))
    } finally {
      setSaving(false)
    }
  }
  return <>
    <h3 className="pantry-section">Startup and shortcuts</h3>
    {state && <div className="help-card">
      {state.login && <Switch label="Launch at login"
        hint="Start Pitcher schedules when you sign in. With tray mode on, the window stays closed."
        checked={state.login.enabled} disabled={saving} onChange={(enabled) => void change('login', enabled)} />}
      <Switch label="Global quick ask"
        hint={`${state.quickAskLabel} opens a new chat while the app is running.${state.linuxWayland ? ' Your desktop may need to approve the shortcut or assign a different key.' : ''}`}
        checked={state.quickAsk} disabled={saving} onChange={(enabled) => void change('shortcut', enabled)} />
    </div>}
    {state?.login?.error && <p role="alert">{state.login.error}</p>}
    {state?.quickAskError && <p role="alert">{state.quickAskError}</p>}
    {error && <p role="alert">{error}</p>}
  </>
}

export function Preferences(props: Props): JSX.Element {
  const [tab, setTab] = useState(props.initialTab)
  const themeChoice = useThemeChoice()
  const [folder, setFolder] = useState('')
  const [instructions, setInstructions] = useState<Awaited<ReturnType<typeof window.api.getInstructions>>>()
  const [status, setStatus] = useState('')
  const [releaseError, setReleaseError] = useState('')
  const [appVersion, setAppVersion] = useState<{ value?: string; error?: string }>({})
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
    void window.api.getAppVersion()
      .then((value) => { if (active) setAppVersion({ value }) })
      .catch((error) => { if (active) setAppVersion({ error: String(error) }) })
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
      <aside className="pantry" role="dialog" aria-modal="true" aria-label="Preferences" onClick={(e) => e.stopPropagation()}>
        <header className="pantry-head">
          <h2>Preferences</h2>
          <button className="pantry-close" onClick={props.onClose} aria-label="Close" autoFocus><XMarkIcon /></button>
        </header>
        <div className="models-tabs" role="tablist" aria-label="Preferences sections">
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
          {tab === 'advanced' && <><BackgroundSettings /><StartupSettings /><AdvancedSettings /></>}
          {tab === 'display' && (
            <>
              <h3 className="pantry-section">Display</h3>
              <div className="help-card">
                <div className="help-row">
                  <span>Theme</span>
                  <span className="help-seg" role="group" aria-label="Theme">
                    {THEMES.map(([choice, label]) => (
                      <button
                        key={choice}
                        className={themeChoice === choice ? 'on' : ''}
                        aria-pressed={themeChoice === choice}
                        onClick={() => setThemeChoice(choice)}
                      >
                        {label}
                      </button>
                    ))}
                  </span>
                </div>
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
                <div className="help-row">
                  <span>Installed version</span>
                  <span role="status">{appVersion.error ? `Could not read version: ${appVersion.error}` : (appVersion.value ?? 'Loading…')}</span>
                </div>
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
