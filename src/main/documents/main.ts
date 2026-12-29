// Entry point of the bundled Documents server, run by the app on Electron's Node:
//   lemonade-documents <allowed folder>   (LEMONADE_OFFICECLI = engine binary)
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { Engine } from './engine'
import { createDocumentsServer, Documents } from './server'

const root = process.argv[2]
const binary = process.env.LEMONADE_OFFICECLI
if (!root || !binary) {
  console.error('[documents] needs the allowed folder as an argument and LEMONADE_OFFICECLI set')
  process.exit(1)
}

const temp = mkdtempSync(join(tmpdir(), 'lemonade-documents-'))
process.on('exit', () => rmSync(temp, { recursive: true, force: true }))
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => process.exit(0))

await createDocumentsServer(new Documents(root, new Engine(binary, temp), temp)).connect(new StdioServerTransport())
