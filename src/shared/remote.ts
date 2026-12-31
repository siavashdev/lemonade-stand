import type { ServerKind } from './servers'
import type { SessionCommand } from './session-protocol'
import type { DownloadJob, ModelInfo, Pitcher } from './types'

export interface RemoteDevice {
  id: string
  name: string
  createdAt: number
  lastSeen: number
}

export interface RemotePairing {
  code: string
  confirmation: string
  expiresAt: number
  requested: boolean
  approved: boolean
  setupUrl: string
  pairUrl: string
  setupQr: string
  pairQr: string
}

export interface RemoteState {
  enabled: boolean
  running: boolean
  keepAwake: boolean
  address?: string
  hostname?: string
  port: number
  setupPort: number
  fingerprint?: string
  devices: RemoteDevice[]
  pairing?: RemotePairing
  error?: string
  warning?: string
  networkPaused?: boolean
  interfaces?: { name: string; address: string }[]
}

export type RemoteCommand =
  | { type: 'enable'; enabled: boolean }
  | { type: 'keep-awake'; enabled: boolean }
  | { type: 'address'; address: string }
  | { type: 'pair' }
  | { type: 'approve' }
  | { type: 'cancel-pair' }
  | { type: 'revoke'; id: string }
  | { type: 'resume-network' }
  | { type: 'reset-certificate' }

export type RemoteSessionCommand = Extract<SessionCommand,
  { type: 'create' | 'select' | 'open' | 'send' | 'influence' | 'cancel' | 'patch' | 'answer' | 'compact' | 'breakdown' | 'retry_save' | 'rename' | 'claim_returned' }>

export interface RemoteStatus {
  paired: boolean
  hostname?: string
  online?: boolean
  /** The kind of model server; absent means Lemonade. */
  server?: ServerKind
  model?: string
  contextSize?: number
  tokensPerSecond?: number | null
  estimated?: boolean
  cpu?: number | null
  gpu?: number | null
  npu?: number | null
  downloads?: DownloadJob[]
  runningSessions?: number
  error?: string
}

export interface RemotePitchers { pitchers: Pitcher[]; runningIds: string[] }

export type ModelAction = 'load' | 'unload'

export type DownloadAction = 'download' | 'pause' | 'cancel'

export interface RemoteModels {
  /** The kind of model server; absent means Lemonade. */
  server?: ServerKind
  /** The server's whole catalogue; deleting stays on the computer. */
  models: Omit<ModelInfo, 'systemPrompt' | 'components'>[]
  /** Downloads under way, paused or failed. */
  downloads: DownloadJob[]
  /** A chat or Pitcher is running, so the model can't be changed yet. */
  busy: boolean
  changing?: { id: string; action: ModelAction }
  error?: string
}
