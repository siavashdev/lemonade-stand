import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// GNOME and KDE take a window's dock/taskbar icon from the .desktop file whose
// name matches the window's app_id / WM_CLASS, not from the BrowserWindow icon.
// Released builds ship that file (electron-builder, see linux.syncDesktopName),
// but `npm run dev` runs the stock electron binary with no .desktop file, so the
// desktop shows a generic gear. This registers a hidden per-user entry for dev.
export const DEV_DESKTOP_ID = 'lemonade-stand-dev'

export function buildDevDesktopEntry(opts: { execPath: string; appPath: string; iconPath: string }): string {
  const quote = (value: string): string => `"${value.replace(/(["`$\\])/g, '\\$1')}"`
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Lemonade Stand (dev)',
    `Exec=${quote(opts.execPath)} ${quote(opts.appPath)}`,
    `Icon=${opts.iconPath}`,
    `StartupWMClass=${DEV_DESKTOP_ID}`,
    // Only here so the shell can resolve the icon; don't clutter the app grid.
    'NoDisplay=true',
    ''
  ].join('\n')
}

// Best-effort: a failure only leaves the generic icon in place.
export function registerDevDesktopEntry(opts: { execPath: string; appPath: string; iconPath: string }): void {
  try {
    if (!existsSync(opts.iconPath)) return
    const dir = join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'applications')
    const file = join(dir, `${DEV_DESKTOP_ID}.desktop`)
    const content = buildDevDesktopEntry(opts)
    if (existsSync(file) && readFileSync(file, 'utf8') === content) return
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, content)
  } catch (err) {
    console.warn('[icon] could not register the dev desktop entry:', err)
  }
}
