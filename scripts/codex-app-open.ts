// Whether the Codex desktop app is running now (#2501). The card for an app conversation says a reply waits until the app has
// fully quit (closing its window does not count), so the board starts no background turn while this says yes. The reading is
// the image path of a running process: the app's own install folder, never a name alone, so the Codex terminal program and
// this board's own helper are not taken for it. A reading that cannot be made says nothing (`undefined`), and then a try
// still goes to Codex, which refuses a second writer on its own.
import { spawnSync } from 'node:child_process'

// The Windows Store package folder, and the macOS app bundle, of the desktop app.
const APP_IMAGE = /[\\/]WindowsApps[\\/]OpenAI\.Codex_|[\\/]Codex\.app[\\/]/i

export const isAppImage = (path: string): boolean => APP_IMAGE.test(path)

// One reading is reused for a few seconds: the receiver asks on every poll of every conversation.
const REUSE_MS = 15000
export const appOpenReader = (list: () => string[] | undefined, now: () => number = Date.now): (() => boolean | undefined) => {
  let at = Number.NEGATIVE_INFINITY, last: boolean | undefined
  return () => {
    if (now() - at < REUSE_MS) return last
    at = now()
    try {
      const paths = list()
      last = paths === undefined ? undefined : paths.some(isAppImage)
    } catch { last = undefined }
    return last
  }
}

const listImagePaths = (): string[] | undefined => {
  const result = process.platform === 'win32'
    ? spawnSync(`${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, ['-NoProfile', '-NonInteractive', '-Command', "Get-Process | ForEach-Object { $_.Path }"], { encoding: 'utf8', timeout: 4000, windowsHide: true })
    : process.platform === 'darwin' ? spawnSync('ps', ['-axo', 'command='], { encoding: 'utf8', timeout: 4000 }) : null
  if (result === null || result.error !== undefined || result.status !== 0) return undefined
  return result.stdout.split(/\r?\n/)
}

export const isCodexAppOpen = appOpenReader(listImagePaths)
