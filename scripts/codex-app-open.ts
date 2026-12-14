// Whether the Codex desktop app is running now (#2501). The card for an app conversation says a reply waits until the app has
// fully quit (closing its window does not count), so the board starts no background turn while this says yes. The reading is
// the image path of a running process: the app's own install folder, never a name alone, so the Codex terminal program and
// this board's own helper are not taken for it. A reading that cannot be made says nothing (`undefined`); the receiver then
// waits as it does for an open app (review of #2508).
// A name of its own: the board bundle keeps it as written (#2501).
import { execFile as execFileForPaths } from 'node:child_process'

// The Windows Store package folder, and the macOS app bundle, of the desktop app.
const APP_IMAGE = /[\\/]WindowsApps[\\/]OpenAI\.Codex_|[\\/]Codex\.app[\\/]/i

export const isAppImage = (path: string): boolean => APP_IMAGE.test(path)

// One reading is reused for a few seconds: the receiver asks on every poll of every conversation. The list is read in the
// background, never with a synchronous run, since the board's server answers its page from the same thread (about 0.5 s a
// reading on Windows).
// `fresh` skips the reused reading: the last look before a run starts. A reading that has not settled by `limitMs` says
// nothing, so a list that hangs never holds the receiver's poll.
const REUSE_MS = 15000
const LIMIT_MS = 6000
export const appOpenReader = (list: () => Promise<string[] | undefined>, now: () => number = Date.now, limitMs = LIMIT_MS): ((fresh?: boolean) => Promise<boolean | undefined>) => {
  let at = Number.NEGATIVE_INFINITY, last: Promise<boolean | undefined> = Promise.resolve(undefined)
  return (fresh = false) => {
    if (!fresh && now() - at < REUSE_MS) return last
    at = now()
    let reading: Promise<string[] | undefined>
    try { reading = list() } catch { reading = Promise.resolve(undefined) }
    let timer: ReturnType<typeof setTimeout> | undefined
    const limit = new Promise<undefined>(resolve => { timer = setTimeout(resolve, limitMs, undefined) })
    last = Promise.race([reading.then(paths => paths === undefined ? undefined : paths.some(isAppImage), () => undefined), limit])
      .finally(() => clearTimeout(timer))
    return last
  }
}

const listImagePaths = (): Promise<string[] | undefined> => new Promise(resolve => {
  const done = (error: Error | null, stdout: string): void => resolve(error === null ? stdout.split(/\r?\n/) : undefined)
  if (process.platform === 'win32') execFileForPaths(`${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, ['-NoProfile', '-NonInteractive', '-Command', "Get-Process | ForEach-Object { $_.Path }"], { encoding: 'utf8', timeout: 4000, windowsHide: true }, done)
  else if (process.platform === 'darwin') execFileForPaths('ps', ['-axo', 'command='], { encoding: 'utf8', timeout: 4000 }, done)
  // No Codex desktop app runs on any other system: nothing to wait for.
  else resolve([])
})

export const isCodexAppOpen = appOpenReader(listImagePaths)
