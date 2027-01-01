import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEV_DESKTOP_ID, linuxLoginEnabled, registerDevDesktopEntry, setLinuxLogin } from '../src/main/linux-desktop'

describe('registerDevDesktopEntry', () => {
  let dataHome: string
  let iconPath: string
  const previous = process.env.XDG_DATA_HOME

  beforeEach(() => {
    dataHome = mkdtempSync(join(tmpdir(), 'ls-desktop-'))
    iconPath = join(dataHome, 'icon.png')
    writeFileSync(iconPath, 'old-icon')
    process.env.XDG_DATA_HOME = dataHome
  })

  describe('Linux launch at login', () => {
    it('creates a per-user autostart entry and removes it when turned off', () => {
      const configHome = mkdtempSync(join(tmpdir(), 'ls-autostart-'))
      const desktopName = 'com.lemonadestand.app.desktop'
      const previous = process.env.XDG_CONFIG_HOME
      process.env.XDG_CONFIG_HOME = configHome
      try {
        expect(linuxLoginEnabled(desktopName)).toBe(false)
        setLinuxLogin(desktopName, true, '/apps/Lemonade Stand 100%.AppImage')
        const file = join(configHome, 'autostart', desktopName)
        expect(readFileSync(file, 'utf8')).toContain(
          'Exec="/apps/Lemonade Stand 100%%.AppImage" "--lemonade-started-at-login"'
        )
        expect(linuxLoginEnabled(desktopName)).toBe(true)
        setLinuxLogin(desktopName, false, '/apps/Lemonade Stand 100%.AppImage')
        expect(readdirSync(join(configHome, 'autostart'))).toEqual([])
        expect(linuxLoginEnabled(desktopName)).toBe(false)
      } finally {
        if (previous === undefined) delete process.env.XDG_CONFIG_HOME
        else process.env.XDG_CONFIG_HOME = previous
        rmSync(configHome, { recursive: true, force: true })
      }
    })
  })

  afterEach(() => {
    if (previous === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previous
    rmSync(dataHome, { recursive: true, force: true })
  })

  const register = (): string => {
    registerDevDesktopEntry({ execPath: '/usr/bin/electron', appPath: '/app', iconPath })
    return readFileSync(join(dataHome, 'applications', `${DEV_DESKTOP_ID}.desktop`), 'utf8')
  }
  const iconLine = (entry: string): string => entry.split('\n').find((line) => line.startsWith('Icon='))!

  it('points at a copy of the icon rather than the source file', () => {
    const line = iconLine(register())
    expect(line).not.toBe(`Icon=${iconPath}`)
    expect(line.replaceAll('\\', '/')).toMatch(new RegExp(`Icon=.*${DEV_DESKTOP_ID}/icon-\\d+\\.png$`))
  })

  it('changes the Icon path when the icon file changes, and drops the stale copy', () => {
    const first = iconLine(register())
    writeFileSync(iconPath, 'new-icon')
    const later = new Date(Date.now() + 60_000)
    utimesSync(iconPath, later, later)

    const second = iconLine(register())
    expect(second).not.toBe(first)
    expect(readdirSync(join(dataHome, DEV_DESKTOP_ID))).toHaveLength(1)
    expect(readFileSync(second.slice('Icon='.length), 'utf8')).toBe('new-icon')
  })
})
