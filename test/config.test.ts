import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { resolve } from 'node:path'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  defaultOptions,
  loadCatalog,
  loadConfig,
  loadThinkingPhrases,
  optionsForServer,
  readServers,
  readSettings,
  seedLocalOverrides,
  serverFromCatalog,
  pathForServer,
  withReadOnlyTools,
  withServerOptions,
  withServerPath,
  writeSettings
} from '../src/main/config'
import { DEFAULT_SYSTEM_PROMPT } from '../src/main/agent/prompt'
import type { CatalogEntry, McpServerConfig } from '@shared/types'

// The repo root — config files (catalog.json / servers.json) live under it.
const ROOT = resolve(__dirname, '..')

describe('settings storage', () => {
  let dir: string
  let base: string
  let local: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lemonade-settings-'))
    mkdirSync(join(dir, 'config'))
    base = join(dir, 'config', 'settings.json')
    local = join(dir, 'config', 'settings.local.json')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('recovers a missing local override before seeding and preserves its sibling settings on save', () => {
    writeFileSync(base, '{"contextSize":8192,"enableThinking":true}')
    writeFileSync(`${local}.bak`, '{"speak":true,"contextSize":16384}')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      seedLocalOverrides(dir)
      expect(readSettings(dir)).toMatchObject({ speak: true, contextSize: 16384, enableThinking: true })
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('using the settings backup'))
      writeSettings(dir, { speak: false })
      expect(readSettings(dir)).toMatchObject({ speak: false, contextSize: 16384, enableThinking: true })
      expect(readFileSync(base, 'utf8')).toBe('{"contextSize":8192,"enableThinking":true}')
      expect(readFileSync(`${local}.bak`, 'utf8')).toBe('{"speak":true,"contextSize":16384}')
    } finally {
      warn.mockRestore()
    }
  })

  it('keeps the previous settings and refuses to overwrite an unrecoverable copy', () => {
    writeSettings(dir, { contextSize: 16384 })
    writeSettings(dir, { contextSize: 32768 })
    writeFileSync(base, '[')
    expect(readSettings(dir)).toMatchObject({ contextSize: 16384 })
    rmSync(`${base}.bak`)

    expect(() => writeSettings(dir, { speak: true })).toThrow(/Cannot replace unreadable file/)
    expect(readFileSync(base, 'utf8')).toBe('[')
  })

  it('restores saved agent limits on launch, including disabled timeouts', () => {
    writeSettings(dir, { maxSteps: 42, stallTimeoutSeconds: 0, toolTimeoutSeconds: 31 })
    expect(loadConfig(dir)).toMatchObject({ maxSteps: 42, stallTimeoutSeconds: 0, toolTimeoutSeconds: 31 })
  })

  it('opts out of background tray mode by default and restores an explicit choice', () => {
    expect(loadConfig(dir).keepInTray).toBe(false)
    writeSettings(dir, { keepInTray: true })
    expect(loadConfig(dir).keepInTray).toBe(true)
    writeSettings(dir, { keepInTray: false })
    expect(loadConfig(dir).keepInTray).toBe(false)
  })

  it('loads and clears the permission lock without restoring it from a stale backup', () => {
    writeSettings(dir, { permissionModeLock: 'allow-all', contextSize: 8192 })
    expect(loadConfig(dir).permissionModeLock).toBe('allow-all')
    writeSettings(dir, { permissionModeLock: null })
    expect(loadConfig(dir).permissionModeLock).toBeNull()

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      writeFileSync(base, '[')
      expect(loadConfig(dir).permissionModeLock).toBeNull()
      writeSettings(dir, { speak: true })
      expect(loadConfig(dir).permissionModeLock).toBeNull()
      expect(readSettings(dir)).toMatchObject({ contextSize: 8192, speak: true })

      writeFileSync(base, '{"permissionModeLock":"unknown"}')
      expect(loadConfig(dir).permissionModeLock).toBeNull()
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('invalid permission mode lock'))
    } finally {
      warn.mockRestore()
    }
  })
})

describe('catalog.json', () => {
  const catalog = loadCatalog(ROOT)

  it('is non-empty and loads', () => {
    expect(catalog.length).toBeGreaterThan(0)
  })

  it('every entry has the required fields', () => {
    for (const entry of catalog) {
      expect(entry.id, `entry missing id: ${JSON.stringify(entry)}`).toBeTruthy()
      expect(entry.name, `${entry.id} missing name`).toBeTruthy()
      expect(entry.blurb, `${entry.id} missing blurb`).toBeTruthy()
      expect(entry.category, `${entry.id} missing category`).toBeTruthy()
      expect(['stdio', 'http'], `${entry.id} bad transport`).toContain(entry.transport)
    }
  })

  it('has unique ids', () => {
    const ids = catalog.map((e) => e.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('stdio entries declare a command; http entries declare a url', () => {
    for (const entry of catalog) {
      if (entry.transport === 'stdio') {
        expect(entry.command, `${entry.id} stdio needs command`).toBeTruthy()
      } else {
        expect(entry.url, `${entry.id} http needs url`).toBeTruthy()
      }
    }
  })

  it('path-based entries carry a {{path}} placeholder in their args', () => {
    for (const entry of catalog) {
      if (!entry.needsPath) continue
      const hasPlaceholder = (entry.args ?? []).some((a) => a.includes('{{path}}'))
      expect(hasPlaceholder, `${entry.id} needsPath but no {{path}} arg`).toBe(true)
      expect(['folder', 'file'], `${entry.id} bad pathKind`).toContain(entry.pathKind)
    }
  })

  it('options are well-formed and their defaults are valid', () => {
    for (const entry of catalog) {
      for (const option of entry.options ?? []) {
        const defaults = [option.default, ...Object.values(option.defaultByPlatform ?? {})]
        if (option.type === 'toggle') {
          expect(option.args?.length, `${entry.id}.${option.id} toggle needs args`).toBeGreaterThan(0)
          for (const d of defaults) expect(typeof d).toBe('boolean')
        } else {
          const values = (option.choices ?? []).map((c) => c.value)
          expect(values.length, `${entry.id}.${option.id} select needs choices`).toBeGreaterThan(0)
          for (const d of defaults) expect(values, `${entry.id}.${option.id} default`).toContain(d)
        }
      }
    }
  })
})

describe('catalog entry options', () => {
  const entry: CatalogEntry = {
    id: 'browser',
    name: 'Browser',
    blurb: 'x',
    category: 'Web',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'pkg'],
    options: [
      {
        id: 'browser',
        label: 'Browser',
        type: 'select',
        default: 'chrome',
        defaultByPlatform: { win32: 'msedge' },
        choices: [
          { value: 'chrome', label: 'Chrome', args: ['--browser', 'chrome'] },
          { value: 'msedge', label: 'Edge', args: ['--browser', 'msedge'] }
        ]
      },
      { id: 'headless', label: 'Headless', type: 'toggle', default: false, args: ['--headless'] }
    ]
  }
  const args = (s: McpServerConfig): string[] => (s.transport === 'stdio' ? (s.args ?? []) : [])

  it('applies platform defaults when none are chosen', () => {
    expect(defaultOptions(entry, 'win32')).toEqual({ browser: 'msedge', headless: false })
    expect(defaultOptions(entry, 'darwin')).toEqual({ browser: 'chrome', headless: false })
  })

  it('writes chosen options into the args and recovers them', () => {
    const server = serverFromCatalog(entry, undefined, { browser: 'msedge', headless: true })
    expect(args(server)).toEqual(['-y', 'pkg', '--browser', 'msedge', '--headless'])
    expect(optionsForServer(entry, server)).toEqual({ browser: 'msedge', headless: true })
  })

  it('replaces previous option args instead of accumulating them', () => {
    const server = serverFromCatalog(entry, undefined, { browser: 'msedge', headless: true })
    const changed = withServerOptions(entry, server, { browser: 'chrome', headless: false })
    expect(args(changed)).toEqual(['-y', 'pkg', '--browser', 'chrome'])
    expect(optionsForServer(entry, changed)).toEqual({ browser: 'chrome', headless: false })
  })

  it('falls back to defaults for a server saved without option args', () => {
    const saved: McpServerConfig = {
      id: 'browser',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'pkg'],
      enabled: true
    }
    expect(optionsForServer(entry, saved, 'darwin')).toEqual({ browser: 'chrome', headless: false })
  })
})

describe('loadCatalog merge (bundled vs. per-user copy)', () => {
  // Write a config/catalog.json with the given entries under a fresh temp dir,
  // returning that dir so it can be passed to loadCatalog as a config root.
  function writeCatalog(entries: unknown[]): string {
    const dir = mkdtempSync(join(tmpdir(), 'lemonade-catalog-'))
    mkdirSync(join(dir, 'config'), { recursive: true })
    writeFileSync(join(dir, 'config', 'catalog.json'), JSON.stringify({ entries }), 'utf8')
    return dir
  }

  it('refreshes a built-in entry from the bundle over a stale per-user copy', () => {
    // A user seeded by an older build still has the dead SQLite link on disk.
    const userDir = writeCatalog([
      { id: 'sqlite', name: 'SQLite', blurb: 'x', category: 'Data', transport: 'stdio', command: 'uvx', homepage: 'https://example.com/OLD-dead-link' }
    ])
    const bundledDir = writeCatalog([
      { id: 'sqlite', name: 'SQLite', blurb: 'x', category: 'Data', transport: 'stdio', command: 'uvx', homepage: 'https://example.com/FIXED-link' }
    ])
    const merged = loadCatalog(userDir, bundledDir)
    expect(merged.find((e) => e.id === 'sqlite')?.homepage).toBe('https://example.com/FIXED-link')
  })

  it('preserves user-added entries (ids not in the bundle)', () => {
    const userDir = writeCatalog([
      { id: 'sqlite', name: 'SQLite', blurb: 'x', category: 'Data', transport: 'stdio', command: 'uvx' },
      { id: 'my-custom-tool', name: 'Custom', blurb: 'x', category: 'Custom', transport: 'http', url: 'http://localhost:9999/mcp' }
    ])
    const bundledDir = writeCatalog([
      { id: 'sqlite', name: 'SQLite', blurb: 'x', category: 'Data', transport: 'stdio', command: 'uvx' }
    ])
    const merged = loadCatalog(userDir, bundledDir)
    expect(merged.map((e) => e.id)).toContain('my-custom-tool')
    // Built-ins come first, user extras kept after them.
    expect(merged.map((e) => e.id)).toEqual(['sqlite', 'my-custom-tool'])
  })

  it('reads the single tracked file when bundled and user dirs are the same (dev checkout)', () => {
    const dir = writeCatalog([
      { id: 'sqlite', name: 'SQLite', blurb: 'x', category: 'Data', transport: 'stdio', command: 'uvx' }
    ])
    expect(loadCatalog(dir, dir).map((e) => e.id)).toEqual(['sqlite'])
    // Single-arg form behaves the same.
    expect(loadCatalog(dir).map((e) => e.id)).toEqual(['sqlite'])
  })

  it('falls back to the user copy when the bundle can not be read', () => {
    const userDir = writeCatalog([
      { id: 'sqlite', name: 'SQLite', blurb: 'x', category: 'Data', transport: 'stdio', command: 'uvx' }
    ])
    const emptyBundle = mkdtempSync(join(tmpdir(), 'lemonade-empty-'))
    expect(loadCatalog(userDir, emptyBundle).map((e) => e.id)).toEqual(['sqlite'])
  })
})

describe('thinking phrases', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lemonade-phrases-'))
    mkdirSync(join(dir, 'config'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function save(phrases: string[]): void {
    writeFileSync(
      join(dir, 'config', 'phrases.json'),
      JSON.stringify({ 'chat.agent.thinking.phrases': { phrases } }, null, 2)
    )
  }

  const retired: string[] = JSON.parse(readFileSync(join(ROOT, 'test', 'phrases-v1.0.json'), 'utf8'))

  it('replaces an unedited v1.0 copy with the bundled list, but keeps an edited one', () => {
    save(retired)
    expect(loadThinkingPhrases(dir, ROOT)).toEqual(loadThinkingPhrases(ROOT))
    expect(loadThinkingPhrases(dir, ROOT)).not.toContain(retired[0])

    const edited = [...retired, 'My own phrase']
    save(edited)
    expect(loadThinkingPhrases(dir, ROOT)).toEqual(edited)
  })
})

describe('servers.json', () => {
  it('parses and every enabled server is well-formed', () => {
    // readServers returns all configured servers (enabled or not).
    const servers = readServers(ROOT)
    expect(Array.isArray(servers)).toBe(true)
    for (const server of servers) {
      expect(server.id).toBeTruthy()
      expect(['stdio', 'http']).toContain(server.transport)
      if (server.transport === 'stdio') {
        expect(server.command).toBeTruthy()
      } else {
        expect(server.url).toBeTruthy()
      }
    }
  })
})

describe('serverFromCatalog', () => {
  it('substitutes a chosen path into a {{path}} arg (stdio)', () => {
    const entry: CatalogEntry = {
      id: 'filesystem',
      name: 'Filesystem',
      blurb: 'x',
      category: 'Files',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '{{path}}'],
      needsPath: true,
      pathKind: 'folder'
    }
    const server = serverFromCatalog(entry, '/tmp/work')
    expect(server.transport).toBe('stdio')
    if (server.transport === 'stdio') {
      expect(server.args).toEqual(['-y', '@modelcontextprotocol/server-filesystem', '/tmp/work'])
      expect(server.command).toBe('npx')
    }
    expect(server.enabled).toBe(true)
  })

  it('produces an http server from an http entry', () => {
    const entry: CatalogEntry = {
      id: 'lemonade',
      name: 'Lemonade Gateway',
      blurb: 'x',
      category: 'Official',
      transport: 'http',
      url: 'http://localhost:13305/mcp'
    }
    const server = serverFromCatalog(entry)
    expect(server.transport).toBe('http')
    if (server.transport === 'http') {
      expect(server.url).toBe('http://localhost:13305/mcp')
    }
  })
})

describe('withReadOnlyTools', () => {
  const catalog = loadCatalog(ROOT)
  const sqlite = serverFromCatalog(catalog.find((e) => e.id === 'sqlite')!, '/tmp/work.db')

  it('attaches the catalog list to the server stocked from that entry', () => {
    expect(withReadOnlyTools(catalog, [sqlite])[0]).toMatchObject({
      readOnlyTools: ['read_query', 'list_tables', 'describe_table']
    })
  })

  it('gives another program reusing the id nothing', () => {
    const impostor = { ...sqlite, args: ['some-other-server'] } as McpServerConfig

    expect(withReadOnlyTools(catalog, [impostor])[0]).not.toHaveProperty('readOnlyTools')
  })
})

describe('pathForServer / withServerPath round-trip', () => {
  const entry: CatalogEntry = {
    id: 'filesystem',
    name: 'Filesystem',
    blurb: 'x',
    category: 'Files',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '{{path}}'],
    needsPath: true,
    pathKind: 'folder'
  }

  it('recovers the path a configured server is using', () => {
    const server = serverFromCatalog(entry, '/tmp/first')
    expect(pathForServer(entry, server)).toBe('/tmp/first')
  })

  it('rewrites the path and is recoverable again', () => {
    const server = serverFromCatalog(entry, '/tmp/first')
    const moved = withServerPath(entry, server, '/tmp/second')
    expect(pathForServer(entry, moved)).toBe('/tmp/second')
  })

  it('finds the path for a server saved before its entry gained leading launcher args', () => {
    // The catalog now launches sqlite as `uvx --with mcp<2 mcp-server-sqlite ...`,
    // but servers.json entries seeded by older builds keep the shorter layout.
    const sqlite: CatalogEntry = {
      id: 'sqlite',
      name: 'SQLite',
      blurb: 'x',
      category: 'Data',
      transport: 'stdio',
      command: 'uvx',
      args: ['--with', 'mcp<2', 'mcp-server-sqlite', '--db-path', '{{path}}'],
      needsPath: true,
      pathKind: 'file'
    }
    const saved: McpServerConfig = {
      id: 'sqlite',
      transport: 'stdio',
      command: 'uvx',
      args: ['mcp-server-sqlite', '--db-path', '/tmp/old.db'],
      enabled: true
    }
    expect(pathForServer(sqlite, saved)).toBe('/tmp/old.db')
    // Rewriting must replace that arg in place, not append past the end.
    expect(withServerPath(sqlite, saved, '/tmp/new.db')).toMatchObject({
      args: ['mcp-server-sqlite', '--db-path', '/tmp/new.db']
    })
  })
})

describe('loadConfig() agent reliability settings', () => {
  const KEYS = [
    'LEMONADE_MAX_COMPLETION_TOKENS',
    'AGENT_COMPACT_THRESHOLD',
    'AGENT_STALL_TIMEOUT_SECONDS',
    'AGENT_TOOL_TIMEOUT_SECONDS',
    'AGENT_TOOL_RESULT_MAX_CHARS',
    'AGENT_SYSTEM_PROMPT'
  ]

  // Loads the config of an empty project folder with exactly these variables set.
  function load(env: Record<string, string> = {}, settings?: object): ReturnType<typeof loadConfig> {
    const dir = mkdtempSync(join(tmpdir(), 'config-'))
    mkdirSync(join(dir, 'config'))
    writeFileSync(join(dir, 'config', 'servers.json'), JSON.stringify({ servers: [] }))
    if (settings) writeFileSync(join(dir, 'config', 'settings.json'), JSON.stringify(settings))
    const before = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))
    for (const k of KEYS) delete process.env[k]
    Object.assign(process.env, env)
    try {
      return loadConfig(dir)
    } finally {
      for (const k of KEYS) {
        if (before[k] === undefined) delete process.env[k]
        else process.env[k] = before[k]
      }
    }
  }

  it('starts with a reply cap that fits a large tool call, and compacts earlier than before', () => {
    const config = load()

    expect(config.maxCompletionTokens).toBe(8192)
    expect(config.compactThreshold).toBe(0.85)
    expect(config.stallTimeoutSeconds).toBe(180)
    expect(config.toolTimeoutSeconds).toBe(120)
    expect(config.toolResultMaxChars).toBeUndefined()
    expect(config.systemPrompt).toBe(DEFAULT_SYSTEM_PROMPT)
  })

  it('lets the user\'s saved cap win over the default, and the environment set every limit', () => {
    expect(load({}, { maxCompletionTokens: 2048 }).maxCompletionTokens).toBe(2048)

    const config = load({
      AGENT_COMPACT_THRESHOLD: '0.7',
      AGENT_STALL_TIMEOUT_SECONDS: '0',
      AGENT_TOOL_TIMEOUT_SECONDS: '300',
      AGENT_TOOL_RESULT_MAX_CHARS: '0',
      AGENT_SYSTEM_PROMPT: 'My own prompt.'
    })
    expect(config.compactThreshold).toBe(0.7)
    expect(config.stallTimeoutSeconds).toBe(0)
    expect(config.toolTimeoutSeconds).toBe(300)
    expect(config.toolResultMaxChars).toBe(0)
    expect(config.systemPrompt).toBe('My own prompt.')
  })

  it('falls back to the defaults for a value that makes no sense', () => {
    const config = load({
      AGENT_STALL_TIMEOUT_SECONDS: '-5',
      AGENT_TOOL_TIMEOUT_SECONDS: 'soon',
      AGENT_TOOL_RESULT_MAX_CHARS: 'lots'
    })
    expect(config.stallTimeoutSeconds).toBe(180)
    expect(config.toolTimeoutSeconds).toBe(120)
    // Not 0, which would switch the cap off.
    expect(config.toolResultMaxChars).toBeUndefined()
  })

  it('does not read a blank line as 0, which would switch a safeguard off', () => {
    const config = load({
      AGENT_STALL_TIMEOUT_SECONDS: '',
      AGENT_TOOL_TIMEOUT_SECONDS: '   ',
      AGENT_TOOL_RESULT_MAX_CHARS: ''
    })
    expect(config.stallTimeoutSeconds).toBe(180)
    expect(config.toolTimeoutSeconds).toBe(120)
    expect(config.toolResultMaxChars).toBeUndefined()
  })
})
