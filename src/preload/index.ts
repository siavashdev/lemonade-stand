import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type {
  ChatMessage,
  ForceStopResult,
  LogEntry,
  MonitorSample,
  OptionValues,
  PitcherEvent,
  RendererApi,
  ServerActivity,
  ServerLogEvent
} from '@shared/types'

// The only bridge between the sandboxed renderer and the Node-privileged main
// process. Keep this surface small and explicit , the renderer can do nothing
// the methods below don't allow.
const api: RendererApi = {
  connectSessions: (initialId) => ipcRenderer.invoke('sessions:connect', initialId),
  sessionCommand: (command) => ipcRenderer.invoke('sessions:command', command),
  setPermissionModeLock: (mode) => ipcRenderer.invoke('developer:set-permission-mode-lock', mode),
  getAgentLimits: () => ipcRenderer.invoke('settings:get-agent-limits'),
  setAgentLimits: (limits) => ipcRenderer.invoke('settings:set-agent-limits', limits),
  getTrayMode: () => ipcRenderer.invoke('settings:get-tray-mode'),
  setTrayMode: (enabled) => ipcRenderer.invoke('settings:set-tray-mode', enabled),
  getDesktopStartup: () => ipcRenderer.invoke('settings:get-desktop-startup'),
  setLaunchAtLogin: (enabled) => ipcRenderer.invoke('settings:set-launch-at-login', enabled),
  setQuickAsk: (enabled) => ipcRenderer.invoke('settings:set-quick-ask', enabled),
  onQuickAsk(handler) {
    ipcRenderer.on('quick-ask', handler)
    return () => ipcRenderer.removeListener('quick-ask', handler)
  },
  takeQuickAsk: () => ipcRenderer.invoke('quick-ask:take'),
  onSessionBroadcast(handler) {
    const listener = (_event: unknown, update: Parameters<typeof handler>[0]): void => handler(update)
    ipcRenderer.on('sessions:update', listener)
    return () => ipcRenderer.removeListener('sessions:update', listener)
  },
  getRemoteState: () => ipcRenderer.invoke('remote:state'),
  remoteCommand: (command) => ipcRenderer.invoke('remote:command', command),
  onRemoteState(handler) {
    const listener = (_event: unknown, state: Parameters<typeof handler>[0]): void => handler(state)
    ipcRenderer.on('remote:update', listener)
    return () => ipcRenderer.removeListener('remote:update', listener)
  },
  quitApp: () => ipcRenderer.send('app:quit'),
  getInstructions: () => ipcRenderer.invoke('instructions:get'),
  saveInstructions: (root, global, project) => ipcRenderer.invoke('instructions:save', root, global, project),
  getDataFolder: () => ipcRenderer.invoke('app:data-folder'),
  checkForRelease: () => ipcRenderer.invoke('app:release-check'),
  openReleases: () => ipcRenderer.invoke('app:open-releases'),
  openLemonadeDownload: () => ipcRenderer.invoke('app:open-lemonade-download'),
  // Read from the --app-debug=<0|1> argument injected via webPreferences
  // additionalArguments, so the renderer knows the debug flag synchronously.
  debug: process.argv.some((a) => a === '--app-debug=1'),

  // The OS the app runs on, so the Pantry can show platform-specific defaults.
  platform: process.platform,

  getPathForFile(file: File): string {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  },

  listTools() {
    return ipcRenderer.invoke('agent:list-tools')
  },

  getThinkingPhrases() {
    return ipcRenderer.invoke('agent:thinking-phrases')
  },

  onServersChanged(handler: () => void): () => void {
    const listener = (): void => handler()
    ipcRenderer.on('servers:changed', listener)
    return () => ipcRenderer.removeListener('servers:changed', listener)
  },

  onModelsChanged(handler: () => void): () => void {
    const listener = (): void => handler()
    ipcRenderer.on('models:changed', listener)
    return () => ipcRenderer.removeListener('models:changed', listener)
  },

  undoFileChange(token: string): Promise<void> {
    return ipcRenderer.invoke('agent:undo-file-change', token)
  },

  setSpeak(enabled: boolean): Promise<boolean> {
    return ipcRenderer.invoke('agent:set-speak', enabled)
  },

  getSpeak(): Promise<boolean> {
    return ipcRenderer.invoke('agent:get-speak')
  },

  transcribe(audioBase64: string, mimeType: string): Promise<string> {
    return ipcRenderer.invoke('agent:transcribe', audioBase64, mimeType)
  },

  cancelTranscribe(): void {
    ipcRenderer.send('agent:cancel-transcribe')
  },

  getAppVersion(): Promise<string> {
    return ipcRenderer.invoke('app:version')
  },

  checkHealth(): Promise<boolean> {
    return ipcRenderer.invoke('agent:check-health')
  },

  getServerActivity(): Promise<ServerActivity> {
    return ipcRenderer.invoke('agent:server-activity')
  },

  forceStop(): Promise<ForceStopResult> {
    return ipcRenderer.invoke('agent:force-stop')
  },

  getConnection() {
    return ipcRenderer.invoke('agent:get-connection')
  },

  setConnection(opts) {
    return ipcRenderer.invoke('agent:set-connection', opts)
  },

  getServerInfo() {
    return ipcRenderer.invoke('agent:server-info')
  },

  getContextInfo() {
    return ipcRenderer.invoke('agent:context-info')
  },

  getContextBreakdown(history: ChatMessage[]) {
    return ipcRenderer.invoke('agent:context-breakdown', history)
  },

  compactHistory(history: ChatMessage[]) {
    return ipcRenderer.invoke('agent:compact', history)
  },

  setContextSize(ctxSize: number) {
    return ipcRenderer.invoke('agent:set-context', ctxSize)
  },

  setMaxCompletionTokens(tokens: number) {
    return ipcRenderer.invoke('agent:set-max-completion-tokens', tokens)
  },

  getThinking(): Promise<boolean> {
    return ipcRenderer.invoke('agent:get-thinking')
  },

  setThinking(enabled: boolean): Promise<boolean> {
    return ipcRenderer.invoke('agent:set-thinking', enabled)
  },

  listModels() {
    return ipcRenderer.invoke('agent:list-models')
  },

  loadModel(id: string, ctxSize?: number) {
    return ipcRenderer.invoke('agent:load-model', id, ctxSize)
  },

  unloadModel(id: string) {
    return ipcRenderer.invoke('agent:unload-model', id)
  },

  downloadModel(id: string) {
    return ipcRenderer.invoke('agent:download-model', id)
  },

  listDownloads() {
    return ipcRenderer.invoke('agent:list-downloads')
  },

  controlDownload(id: string, action: 'pause' | 'cancel' | 'remove') {
    return ipcRenderer.invoke('agent:control-download', id, action)
  },

  deleteModel(id, server) {
    return ipcRenderer.invoke('agent:delete-model', id, server)
  },

  listCatalog() {
    return ipcRenderer.invoke('catalog:list')
  },

  listServers() {
    return ipcRenderer.invoke('servers:list')
  },

  configureServer(
    id: string,
    opts: { enabled: boolean; path?: string; options?: OptionValues }
  ) {
    return ipcRenderer.invoke('servers:configure', id, opts)
  },

  removeServer(id: string) {
    return ipcRenderer.invoke('servers:remove', id)
  },

  pickPath(kind: 'folder' | 'file') {
    return ipcRenderer.invoke('dialog:pick-path', kind)
  },

  listSessions() {
    return ipcRenderer.invoke('history:list')
  },
  searchSessions(query) {
    return ipcRenderer.invoke('history:search', query)
  },
  exportSession(id) {
    return ipcRenderer.invoke('history:export', id)
  },

  listPitchers() {
    return ipcRenderer.invoke('pitcher:list')
  },

  savePitcher(pitcher) {
    return ipcRenderer.invoke('pitcher:save', pitcher)
  },

  deletePitcher(id: string) {
    return ipcRenderer.invoke('pitcher:delete', id)
  },

  runPitcher(id: string) {
    return ipcRenderer.invoke('pitcher:run', id)
  },
  retryPitcher: (id, sessionId) => ipcRenderer.invoke('pitcher:retry', id, sessionId),
  listPitcherApprovals: () => ipcRenderer.invoke('pitcher:approvals'),
  listPitcherWatchErrors: () => ipcRenderer.invoke('pitcher:watch-errors'),
  answerPitcherApproval: (id, approve) => ipcRenderer.invoke('pitcher:answer', id, approve),

  cancelPitcher(id: string) {
    return ipcRenderer.invoke('pitcher:cancel', id)
  },

  onPitcherEvent(handler: (event: PitcherEvent) => void): () => void {
    const listener = (_event: unknown, payload: PitcherEvent): void => handler(payload)
    ipcRenderer.on('pitcher:event', listener)
    return () => ipcRenderer.removeListener('pitcher:event', listener)
  },

  listRecipes() {
    return ipcRenderer.invoke('recipe:list')
  },

  saveRecipe(recipe) {
    return ipcRenderer.invoke('recipe:save', recipe)
  },

  deleteRecipe(id: string) {
    return ipcRenderer.invoke('recipe:delete', id)
  },

  setRecipeEnabled(id: string, enabled: boolean) {
    return ipcRenderer.invoke('recipe:set-enabled', id, enabled)
  },

  importRecipes() {
    return ipcRenderer.invoke('recipe:import')
  },

  exportRecipe(id: string) {
    return ipcRenderer.invoke('recipe:export', id)
  },

  minimizeWindow(): void {
    ipcRenderer.send('window:minimize')
  },

  toggleMaximizeWindow(): void {
    ipcRenderer.send('window:toggle-maximize')
  },

  closeWindow(): void {
    ipcRenderer.send('window:close')
  },

  async openFolderInExplorer(folderPath: string): Promise<void> {
    return await ipcRenderer.invoke('explorer:open-folder', folderPath)
  },

  getAppLogs() {
    return ipcRenderer.invoke('logs:app-get')
  },

  onAppLog(handler: (entry: LogEntry) => void): () => void {
    const listener = (_event: unknown, payload: LogEntry): void => handler(payload)
    ipcRenderer.on('logs:app-entry', listener)
    // The main process only forwards new lines while someone is listening, so
    // the app's own (chatty) logging costs nothing when no viewer is open.
    ipcRenderer.send('logs:app-subscribe')
    return () => {
      ipcRenderer.removeListener('logs:app-entry', listener)
      ipcRenderer.send('logs:app-unsubscribe')
    }
  },

  revealAppLogFile(): Promise<boolean> {
    return ipcRenderer.invoke('logs:reveal-app-file')
  },

  onServerLog(handler: (event: ServerLogEvent) => void): () => void {
    const listener = (_event: unknown, payload: ServerLogEvent): void => handler(payload)
    ipcRenderer.on('logs:server-event', listener)
    // Subscribing opens the server's log stream; closing the viewer closes it.
    ipcRenderer.send('logs:server-subscribe')
    return () => {
      ipcRenderer.removeListener('logs:server-event', listener)
      ipcRenderer.send('logs:server-unsubscribe')
    }
  },

  onMonitorSample(handler: (sample: MonitorSample) => void): () => void {
    const listener = (_event: unknown, payload: MonitorSample): void => handler(payload)
    ipcRenderer.on('monitor:sample', listener)
    // Polling only runs while the Monitor is open.
    ipcRenderer.send('monitor:subscribe')
    return () => {
      ipcRenderer.removeListener('monitor:sample', listener)
      ipcRenderer.send('monitor:unsubscribe')
    }
  },

  popOutMonitor(position?: { x: number; y: number }): Promise<void> {
    return ipcRenderer.invoke('monitor:pop-out', position)
  },

  focusMonitorWindow(): Promise<boolean> {
    return ipcRenderer.invoke('monitor:focus-window')
  }
}

contextBridge.exposeInMainWorld('api', api)
