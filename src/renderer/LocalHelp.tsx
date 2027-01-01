import type { JSX } from 'react'
import { XMarkIcon } from './icons'

interface Props {
  onClose: () => void
  onOpenModels: () => void
  onOpenPantry: () => void
}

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

export function LocalHelp({ onClose, onOpenModels, onOpenPantry }: Props): JSX.Element {
  return (
    <div className="pantry-overlay" onClick={onClose}>
      <aside className="pantry" role="dialog" aria-modal="true" aria-label="Help" onClick={(e) => e.stopPropagation()}>
        <header className="pantry-head">
          <h2>Help</h2>
          <button className="pantry-close" onClick={onClose} aria-label="Close" autoFocus><XMarkIcon /></button>
        </header>
        <div className="help-body">
          <h3 className="pantry-section">Getting started</h3>
          <ol className="help-card help-steps">
            <li className="help-row">
              <span>
                Choose a model
                <small>Connect to Lemonade or another local model server and pick a chat model.</small>
              </span>
              <button className="help-btn" onClick={onOpenModels}>Models</button>
            </li>
            <li className="help-row">
              <span>
                Enable tools
                <small>For file tasks, choose a folder the agent may access.</small>
              </span>
              <button className="help-btn" onClick={onOpenPantry}>Pantry</button>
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
        </div>
      </aside>
    </div>
  )
}
