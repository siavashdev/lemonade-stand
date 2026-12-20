import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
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

// GNOME Shell caches an icon by path and only re-reads it when the .desktop file
// changes, so an edited resources/icon.png would keep showing the old image. The
// entry therefore points at a copy named after the icon's mtime: editing the icon
// changes the entry too. Returns the copy's path, or the original if copying fails.
export function versionedDevIcon(iconPath: string, dataHome: string): string {
  try {
    const dir = join(dataHome, DEV_DESKTOP_ID)
    const name = `icon-${Math.round(statSync(iconPath).mtimeMs)}.png`
    mkdirSync(dir, { recursive: true })
    const copy = join(dir, name)
    if (!existsSync(copy)) copyFileSync(iconPath, copy)
    for (const old of readdirSync(dir)) {
      if (old !== name && /^icon-\d+\.png$/.test(old)) unlinkSync(join(dir, old))
    }
    return copy
  } catch {
    return iconPath
  }
}

// Best-effort: a failure only leaves the generic icon in place.
export function registerDevDesktopEntry(opts: { execPath: string; appPath: string; iconPath: string }): void {
  try {
    if (!existsSync(opts.iconPath)) return
    const dataHome = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share')
    const dir = join(dataHome, 'applications')
    const file = join(dir, `${DEV_DESKTOP_ID}.desktop`)
    const content = buildDevDesktopEntry({ ...opts, iconPath: versionedDevIcon(opts.iconPath, dataHome) })
    if (existsSync(file) && readFileSync(file, 'utf8') === content) return
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, content)
  } catch (err) {
    console.warn('[icon] could not register the dev desktop entry:', err)
  }
}
