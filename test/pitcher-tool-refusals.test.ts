import { expect, it } from 'vitest'
import { pitcherToolRefusalError } from '../src/main/pitcher/tool-refusals'

it('reports a denied one-time approval without suggesting an allow-list edit', () => {
  expect(pitcherToolRefusalError(new Set(['write_file']), new Set()))
    .toBe('Approval denied for "write_file".')
})

it('keeps the allow-list instructions when a different tool was also blocked', () => {
  const message = pitcherToolRefusalError(new Set(['write_file']), new Set(['edit_file']))
  expect(message).toContain('Approval denied for "write_file".')
  expect(message).toContain('"edit_file" but that tool is not in its allowed tools. Edit the Pitcher')
})
