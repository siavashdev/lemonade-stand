import { useState } from 'react'
import type { JSX } from 'react'
import type { DownloadAction, ModelAction, RemoteModels } from '@shared/remote'
import type { DownloadJob } from '@shared/types'
import { ChevronRightIcon } from '../renderer/icons'
import { groupModels } from '../renderer/model-list'

/** Some servers name a model by its file path. */
export const fileName = (id: string): string => (/\.gguf$/i.test(id) ? id.replace(/^.*[\\/]/, '') : id)

export const modelName = (id: string): string => fileName(id).replace(/-GGUF$/i, '')

/** How many downloadable models show before "Show all"; the catalogue is long. */
const FIRST = 8

type Model = RemoteModels['models'][number]

export function ModelsView({ data, locked, onBack, onChange }: {
  data: RemoteModels | null; locked: boolean; onBack: () => void
  onChange: (action: ModelAction | DownloadAction, id: string, question?: string) => void
}): JSX.Element {
  const [query, setQuery] = useState('')
  const [all, setAll] = useState(false)
  const models = data?.models ?? []
  const jobs = data?.downloads ?? []
  const fetching = new Set(jobs.map((job) => job.modelName))
  const { loaded, llms } = groupModels(models.filter((m) => m.downloaded))
  const rest = groupModels(models.filter((m) => !m.downloaded && !fetching.has(m.id)))
  const wanted = query.trim().toLowerCase()
  const found = [...rest.llms, ...rest.others].filter((m) => m.id.toLowerCase().includes(wanted))
  const offered = wanted || all ? found : found.slice(0, FIRST)
  const disabled = locked || !!data?.busy || !!data?.changing
  // Downloading is Lemonade's, and only it and Ollama can free a model.
  const kind = data?.server ?? 'lemonade'
  const lemonade = kind === 'lemonade'

  const details = (m: Model): string =>
    [m.sizeGb ? `${m.sizeGb.toFixed(1)} GB` : '', m.type === 'llm' ? (m.toolsUnknown ? 'tool use unknown' : m.agentReady ? '' : 'no tool use') : m.type].filter(Boolean).join(' · ')

  const row = (m: Model): JSX.Element => <div key={m.id} className="help-row phone-model">
    <span>{modelName(m.id)}{m.active && <b className={`phone-tag ${m.loaded ? 'on' : ''}`}>{m.loaded ? 'In use' : 'Selected'}</b>}<small>{details(m)}</small></span>
    <span className="phone-model-actions">
      {m.type === 'llm' && !(m.active && m.loaded) && <button type="button" className="help-btn primary" disabled={disabled} aria-label={`Use ${modelName(m.id)}`} onClick={() => onChange('load', m.id, `Switch to ${modelName(m.id)}? This also changes the model on the computer.`)}>Use</button>}
      {m.loaded && kind !== 'openai' && <button type="button" className="help-btn" disabled={disabled} aria-label={`Unload ${modelName(m.id)}`} onClick={() => onChange('unload', m.id, `Unload ${modelName(m.id)}? It stays on the computer and loads again when needed.`)}>Unload</button>}
    </span>
  </div>

  const download = (job: DownloadJob): JSX.Element => {
    const name = modelName(job.modelName)
    const running = job.status === 'downloading'
    const gb = (bytes: number): string => (bytes / 1e9).toFixed(1)
    return <div key={job.id} className="help-row phone-download">
      <span>{name}<small>{job.status === 'error' ? job.error ?? 'Download failed' : running ? 'Downloading' : 'Paused'}
        {job.bytesTotal > 0 && ` · ${gb(job.bytesDownloaded)} of ${gb(job.bytesTotal)} GB`} · {Math.round(job.percent)}%</small></span>
      <span className="phone-bar"><i style={{ width: `${Math.min(100, Math.max(0, job.percent))}%` }} /></span>
      <span className="phone-model-actions">
        {running
          ? <button type="button" className="help-btn" disabled={locked} aria-label={`Pause ${name}`} onClick={() => onChange('pause', job.modelName)}>Pause</button>
          : <button type="button" className="help-btn" disabled={locked} aria-label={`Resume ${name}`} onClick={() => onChange('download', job.modelName)}>{job.status === 'error' ? 'Retry' : 'Resume'}</button>}
        <button type="button" className="help-btn" disabled={locked} aria-label={`Cancel ${name}`} onClick={() => onChange('cancel', job.modelName, `Cancel the download of ${name}?`)}>Cancel</button>
      </span>
    </div>
  }

  return <section className="phone-view">
    <div className="phone-view-head phone-back-head">
      <button type="button" className="phone-icon-btn phone-back" aria-label="Back" onClick={onBack}><ChevronRightIcon /></button>
      <h1>Models</h1>
    </div>
    {!data && <p className="phone-muted">Loading…</p>}
    {data?.changing ? <div className="phone-banner phone-changing" role="status">
      <i className="phone-spinner" />
      <span>{data.changing.action === 'load' ? 'Loading' : 'Unloading'} {modelName(data.changing.id)}…{data.changing.action === 'load' && ' Large models take a while.'}</span>
    </div> : data?.busy && <p className="phone-muted">A chat or Pitcher is running. You can change models once it finishes.</p>}
    {data?.error && <p className="phone-error" role="alert">{data.error}</p>}
    {jobs.length > 0 && <><h3 className="pantry-section">Downloads</h3><div className="help-card">{jobs.map(download)}</div></>}
    {loaded.length > 0 && <><h3 className="pantry-section">In memory</h3><div className="help-card">{loaded.map(row)}</div></>}
    {llms.length > 0 && <><h3 className="pantry-section">{lemonade ? 'Downloaded' : 'Models'}</h3><div className="help-card">{llms.map(row)}</div></>}
    {data && !models.length && <p className="phone-muted">No models found. Check that {lemonade ? 'Lemonade' : kind === 'ollama' ? 'Ollama' : 'the model server'} is running on the computer.</p>}
    {(rest.llms.length > 0 || rest.others.length > 0) && <>
      <h3 className="pantry-section">Download more</h3>
      <input className="phone-search" type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search models…" aria-label="Search models" />
      {found.length === 0 ? <p className="phone-muted">No models match.</p> : <div className="help-card">
        {offered.map((m) => <div key={m.id} className="help-row phone-model">
          <span>{modelName(m.id)}<small>{details(m) || 'Size unknown'}</small></span>
          <span className="phone-model-actions">
            <button type="button" className="help-btn" disabled={locked} aria-label={`Download ${modelName(m.id)}`} onClick={() => onChange('download', m.id, `Download ${modelName(m.id)}${m.sizeGb ? ` (${m.sizeGb.toFixed(1)} GB)` : ''} to the computer?`)}>Download</button>
          </span>
        </div>)}
      </div>}
      {offered.length < found.length && <button type="button" className="help-btn" onClick={() => setAll(true)}>Show all {found.length}</button>}
    </>}
    {data && lemonade && <p className="phone-muted phone-draft-note">Delete models on the computer.</p>}
  </section>
}

