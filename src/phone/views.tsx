import type { JSX } from 'react'
import type { Napkin, TranscriptEntry } from '@shared/types'
import type { RemotePitchers, RemoteStatus } from '@shared/remote'
import { SERVER_NAMES } from '@shared/servers'
import type { SessionCommand } from '@shared/session-protocol'
import { needsInput, type SessionRuntime, type SessionStatus } from '@shared/sessions'
import {
  ChevronRightIcon, DocumentTextIcon, LightBulbIcon, PaperClipIcon, PitcherIcon, PlayIcon,
  ShieldExclamationIcon, StopIcon
} from '../renderer/icons'
import { ApprovalDiff, PlanSteps, ReasoningLine, ReplyContent, ToolLine } from '../ui/transcript'
import { post } from './api'
import { fileName } from './models'
import { setThemeChoice, useThemeChoice, type ThemeChoice } from './theme'

export interface ChatItem { id: string; title: string; status: SessionStatus; onPhone: boolean }

const STATUS_LABEL: Record<SessionStatus, string> = { 'needs-input': 'Needs you', running: 'Running', unseen: 'New result', idle: 'Recent' }

export function ChatsView({ chats, locked, query, onQuery, onOpen }: {
  chats: ChatItem[]; locked: boolean; query: string; onQuery: (query: string) => void; onOpen: (id: string) => void
}): JSX.Element {
  return <section className="phone-view">
    <div className="phone-view-head"><h1>Chats</h1></div>
    <input className="phone-search" type="search" value={query} onChange={(e) => onQuery(e.target.value)} placeholder="Search conversations…" aria-label="Search chats" />
    {chats.length === 0 ? <p className="phone-muted">{query ? 'No chats match.' : 'No chats yet.'}</p> : <div className="help-card">
      {chats.map((item) => <button type="button" key={item.id} className="help-row phone-chat-row" disabled={locked && !item.onPhone} onClick={() => onOpen(item.id)}>
        <i className={`phone-dot ${item.status}`} />
        <span>{item.title}<small>{locked && !item.onPhone ? 'Not on this phone yet' : STATUS_LABEL[item.status]}</small></span>
        <ChevronRightIcon />
      </button>)}
    </div>}
  </section>
}

export function PitchersView({ pitchers, locked, onError }: { pitchers: RemotePitchers; locked: boolean; onError: (error: string) => void }): JSX.Element {
  const act = (id: string, action: 'run' | 'stop'): void => void post(`/api/pitchers/${id}/${action}`).catch((e) => onError(String(e)))
  return <section className="phone-view">
    <div className="phone-view-head"><h1>Pitchers</h1></div>
    {pitchers.pitchers.length === 0 && <p className="phone-muted">No scheduled tasks. Create them on the computer.</p>}
    {pitchers.pitchers.map((p) => {
      const running = pitchers.runningIds.includes(p.id)
      return <article key={p.id} className={`help-card phone-pitcher ${running ? 'running' : ''}`}>
        <div className="phone-pitcher-head">
          <PitcherIcon /><strong>{p.name}</strong>
          <button type="button" className="help-btn phone-with-icon" disabled={locked} onClick={() => act(p.id, running ? 'stop' : 'run')}>
            {running ? <><StopIcon />Stop</> : <><PlayIcon />Run now</>}
          </button>
        </div>
        <p>{p.prompt}</p>
      </article>
    })}
  </section>
}

function Meter({ label, value }: { label: string; value: number | null | undefined }): JSX.Element {
  return <div className="help-row phone-meter">
    <span>{label}</span>
    <span className="phone-bar"><i style={{ width: `${Math.min(100, Math.max(0, value ?? 0))}%` }} /></span>
    <span className="phone-value">{value == null ? '—' : `${Math.round(value)}%`}</span>
  </div>
}

function Toggle({ label, hint, checked, onChange }: { label: string; hint: string; checked: boolean; onChange: () => void }): JSX.Element {
  return <label className="help-row">
    <span>{label}<small>{hint}</small></span>
    <input type="checkbox" role="switch" className="switch" checked={checked} onChange={onChange} />
  </label>
}

export function StatusView({ status, offline, onModels, onForceStop }: {
  status: RemoteStatus | null; offline: boolean; onModels: () => void; onForceStop: () => void
}): JSX.Element {
  const fact = (label: string, value: string | number): JSX.Element =>
    <div className="help-row"><span>{label}</span><span className="phone-value">{value}</span></div>
  const speed = status?.tokensPerSecond
  const server = status?.server ?? 'lemonade'
  // What was last heard stays readable, but faded: it may no longer be true.
  const card = offline ? 'help-card phone-stale' : 'help-card'
  return <section className="phone-view">
    <div className="phone-view-head"><h1>Status</h1></div>
    <h3 className="pantry-section">Server</h3>
    <div className={card}>
      <div className="help-row"><span>{SERVER_NAMES[server]} server</span>
        <span className={`phone-pill ${status && !status.online ? 'offline' : ''}`}><i className="phone-dot" />{offline ? 'Unknown' : !status ? 'Checking…' : status.online ? 'Online' : 'Offline'}</span>
      </div>
      <button type="button" className="help-row phone-link-row" onClick={onModels}>
        <span>Model</span><span className="phone-value">{status?.model ? fileName(status.model) : 'Unknown'}</span><ChevronRightIcon />
      </button>
      {fact('Context', status?.contextSize?.toLocaleString() ?? 'Unknown')}
      {fact('Tokens per second', speed == null ? '—' : `${status?.estimated ? '~' : ''}${speed.toFixed(1)}`)}
      {fact('Running chats', status?.runningSessions ?? 0)}
    </div>
    {server === 'lemonade' && <>
      <h3 className="pantry-section">Hardware</h3>
      <div className={card}>
        <Meter label="CPU" value={status?.cpu} />
        <Meter label="GPU" value={status?.gpu} />
        <Meter label="NPU" value={status?.npu} />
      </div>
    </>}
    {!!status?.downloads?.length && <>
      <h3 className="pantry-section">Downloads</h3>
      <div className="help-card">{status.downloads.map((d) => <Meter key={d.id} label={d.modelName} value={d.percent ?? 0} />)}</div>
    </>}
    {status?.error && <p className="phone-error">{status.error}</p>}
    <button type="button" className="help-btn phone-danger phone-with-icon" disabled={offline} onClick={onForceStop}><StopIcon />Force stop all inference</button>
  </section>
}

export function SettingsView({ keepScreen, soundOn, onKeepScreen, onSound, onNotifications }: {
  keepScreen: boolean; soundOn: boolean; onKeepScreen: () => void; onSound: () => void; onNotifications: () => void
}): JSX.Element {
  const theme = useThemeChoice()
  return <section className="phone-view">
    <div className="phone-view-head"><h1>Settings</h1></div>
    <h3 className="pantry-section">This phone</h3>
    <div className="help-card">
      <div className="help-row"><span>Theme</span>
        <span className="help-seg" role="group" aria-label="Theme">
          {([['system', 'System'], ['light', 'Light'], ['dark', 'Dark']] as [ThemeChoice, string][]).map(([value, label]) =>
            <button type="button" key={value} className={theme === value ? 'on' : ''} aria-pressed={theme === value} onClick={() => setThemeChoice(value)}>{label}</button>)}
        </span>
      </div>
      <Toggle label="Keep screen on" hint="While this page is open" checked={keepScreen} onChange={onKeepScreen} />
      <Toggle label="Sound and vibration" hint="When a chat needs you or finishes" checked={soundOn} onChange={onSound} />
      <div className="help-row"><span>Notifications</span><button type="button" className="help-btn" onClick={onNotifications}>Allow</button></div>
    </div>
  </section>
}

export function PhoneEntry({ entry, locked, onNapkin }: { entry: TranscriptEntry; locked: boolean; onNapkin: (n: Napkin) => void }): JSX.Element | null {
  if (entry.kind === 'assistant') return <div className="line assistant"><div className="bubble chat-markdown"><ReplyContent entry={entry} /></div></div>
  if (entry.kind === 'user') return <div className="line user"><div className="bubble">{entry.text}
    {entry.attachments?.map((a, i) => a.dataUrl
      ? <img key={i} className="phone-attachment" src={a.dataUrl} alt={a.name} />
      : <span key={i} className="attachment"><PaperClipIcon />{a.name}</span>)}
  </div></div>
  if (entry.kind === 'tool') return <ToolLine entry={entry} undoDisabled={locked} onUndo={(token) => post('/api/undo', { token }).then(() => undefined)} />
  if (entry.kind === 'reasoning') return <ReasoningLine entry={entry} icon={<LightBulbIcon className="reasoning-icon" />} />
  if (entry.kind === 'plan') return <div className="line plan"><PlanSteps steps={entry.steps} /></div>
  if (entry.kind === 'napkin') return <button type="button" className="help-btn phone-with-icon phone-napkin-chip" onClick={() => onNapkin(entry.napkin)}><DocumentTextIcon />{entry.napkin.title}</button>
  return <div className={`line ${entry.kind}`}>{entry.text}</div>
}

export function Prompts({ active, locked, send }: { active: SessionRuntime; locked: boolean; send: (c: SessionCommand) => void }): JSX.Element {
  // A disabled fieldset disables every button inside it, while diffs stay readable.
  return <fieldset className="phone-prompts" disabled={locked}>
    {active.approvals.map((p) => <div key={p.id} className="phone-prompt">
      <strong><ShieldExclamationIcon />Allow {p.server} → {p.tool}?</strong>
      <ApprovalDiff preview={p.filePreview} warning={p.mutationWarning} />
      <pre>{JSON.stringify(p.args, null, 2)}</pre>
      {p.explicit && <p>This path may contain secrets. Approve on the computer, or deny here.</p>}
      <div className="phone-actions">
        {!p.explicit && <>
          <button type="button" className="help-btn primary" onClick={() => send({ type: 'answer', sessionId: active.id, kind: 'approval', id: p.id, decision: 'approve' })}>Allow once</button>
          <button type="button" className="help-btn" onClick={() => send({ type: 'answer', sessionId: active.id, kind: 'approval', id: p.id, decision: 'always' })}>Always in this chat</button>
        </>}
        <button type="button" className="help-btn" onClick={() => send({ type: 'answer', sessionId: active.id, kind: 'approval', id: p.id, decision: 'deny' })}>Deny</button>
      </div>
    </div>)}
    {active.stepLimit && <div className="phone-prompt">
      <strong>Keep going after {active.stepLimit.steps} {active.stepLimit.steps === 1 ? 'step' : 'steps'}?</strong>
      <div className="phone-actions">
        <button type="button" className="help-btn primary" onClick={() => send({ type: 'answer', sessionId: active.id, kind: 'limit', id: active.stepLimit!.id, decision: true })}>Continue</button>
        <button type="button" className="help-btn" onClick={() => send({ type: 'answer', sessionId: active.id, kind: 'limit', id: active.stepLimit!.id, decision: false })}>Stop</button>
      </div>
    </div>}
    {active.planApproval && <div className="phone-prompt">
      <strong>Run this plan?</strong><PlanSteps steps={active.planApproval.plan.steps} />
      <div className="phone-actions">
        <button type="button" className="help-btn primary" onClick={() => send({ type: 'answer', sessionId: active.id, kind: 'plan', id: active.planApproval!.id, decision: 'check-in' })}>Check in</button>
        <button type="button" className="help-btn" onClick={() => send({ type: 'answer', sessionId: active.id, kind: 'plan', id: active.planApproval!.id, decision: 'hands-free' })}>Hands-free</button>
        <button type="button" className="help-btn" onClick={() => send({ type: 'answer', sessionId: active.id, kind: 'plan', id: active.planApproval!.id, decision: null })}>Keep planning</button>
      </div>
    </div>}
    {active.napkinChoice && <div className="phone-prompt">
      <strong>{active.napkinChoice.title}</strong><p>{active.napkinChoice.prompt}</p>
      <div className="phone-actions">{active.napkinChoice.choices.map((c) =>
        <button type="button" key={c.id} className="help-btn" onClick={() => send({ type: 'answer', sessionId: active.id, kind: 'napkin', id: active.napkinChoice!.id, choice: c.id })}>{c.label}</button>)}
      </div>
    </div>}
    {active.pitcherProposal && <div className="phone-prompt">
      <strong><PitcherIcon />Scheduled task: {active.pitcherProposal.draft.name}</strong><p>Save it on the computer, or decline here.</p>
      <div className="phone-actions"><button type="button" className="help-btn" onClick={() => send({ type: 'answer', sessionId: active.id, kind: 'pitcher', id: active.pitcherProposal!.id, result: { saved: false, name: active.pitcherProposal!.draft.name } })}>Not now</button></div>
    </div>}
    {locked && needsInput(active) && <p className="phone-muted phone-draft-note">Reconnect to answer, or answer on the computer.</p>}
  </fieldset>
}
