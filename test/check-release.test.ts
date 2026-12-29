import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

// The release gate's What's new rule, run against a throwaway repository.
describe('check-release: the What\'s new page', () => {
  let repo: string
  let env: NodeJS.ProcessEnv

  const write = (path: string, text: string): void => writeFileSync(join(repo, path), text)
  const git = (...args: string[]): void => void execFileSync('git', args, { cwd: repo, env, stdio: 'ignore' })

  function release(version: string): void {
    git('add', '-A')
    git('commit', '-m', `v${version}`)
    git('tag', `v${version}`)
  }

  function gate(version: string, page?: string): { ok: boolean; output: string } {
    write('package.json', JSON.stringify({ version }))
    write(`releases/v${version.replace(/\.\d+$/, '')}.md`, '# notes\n')
    if (page !== undefined) write('releases/whats-new.html', page)
    const run = spawnSync(process.execPath, ['scripts/check-release.mjs'], { cwd: repo, env, encoding: 'utf8' })
    return { ok: run.status === 0, output: run.stdout + run.stderr }
  }

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'lemonade-gate-'))
    // Keep the developer's git config (signing, hooks) and CI's step outputs out.
    env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: join(repo, 'gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GITHUB_OUTPUT: '',
      RELEASE_TAG: ''
    }
    write('gitconfig', '')
    mkdirSync(join(repo, 'scripts'))
    mkdirSync(join(repo, 'releases'))
    copyFileSync(resolve(__dirname, '../scripts/check-release.mjs'), join(repo, 'scripts/check-release.mjs'))
    git('init')
  })

  afterEach(() => rmSync(repo, { recursive: true, force: true }))

  it('passes when the previous release had no page, and fails without one now', () => {
    write('package.json', '{ "version": "1.1.0" }')
    release('1.1.0')

    expect(gate('1.2.0').output).toContain('missing releases/whats-new.html')
    expect(gate('1.2.0', '<p>Phone access</p>')).toMatchObject({ ok: true })
  })

  it('needs visible changes for X.Y.0, but not for a patch', () => {
    write('releases/whats-new.html', '<p>Phone access</p>')
    release('1.2.0')

    expect(gate('1.2.1')).toMatchObject({ ok: true })
    const stale = gate('1.3.0', '<!-- 1.3 -->\n<p>Phone access</p>\n')
    expect(stale.ok).toBe(false)
    expect(stale.output).toContain('has not changed since v1.2.0')
    expect(gate('1.3.0', '<p>Voice chat</p>')).toMatchObject({ ok: true })
  })
})
