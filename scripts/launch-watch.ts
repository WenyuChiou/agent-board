// Watches one launcher process and says what it came to (#2141). It listens to the process, sets a
// timer, stops the process and writes to it, so it lives here and not in hooks/, whose modules are
// pure; the results and the order of the steps are in hooks/board-dock.ts. The clock is handed in,
// so a test fires the limit itself.
import { exitResult } from '../hooks/board-dock.ts'
import type { LaunchResult } from '../hooks/board-dock.ts'

export type LaunchTimers = { set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void }
type Launcher = {
  kill: () => unknown
  unref?: () => unknown
  once: (event: string, listener: (...values: never[]) => void) => unknown
  stdout?: { on: (event: 'data', listener: (chunk: Buffer) => void) => unknown } | null
  stdin?: { on: (event: 'error', listener: () => void) => unknown; end: (text: string) => unknown } | null
}

// A launch PowerShell started with the browser's arguments on its command line (the app window with
// no dock, the Windows default browser): from the moment it runs, a browser can have started, so a
// stop at the limit is 'unknown'.
export const watchStartLaunch = (child: Launcher, done: (result: LaunchResult) => void, { timers, limitMs = 5000 }: { timers: LaunchTimers; limitMs?: number }): void => {
  let isSettled = false
  const finish = (result: LaunchResult): void => {
    if (isSettled) return
    isSettled = true
    timers.clear(timer)
    done(result)
  }
  const timer = timers.set(() => {
    child.kill()
    finish('unknown')
  }, limitMs)
  child.once('error', () => finish('failed'))
  child.once('exit', (code: number | null) => finish(exitResult(code)))
  child.once('spawn', () => child.unref?.())
}

// The dock's launch PowerShell (dockCommand): it prints the screens' line, gets the browser's
// arguments back from answer(line) on stdin, and prints the started browser's process id. Before
// the arguments went out no browser can have started, so a stop at the limit is 'failed' and the next
// step runs; after a process id came back it is 'started'; in between it is 'unknown'.
export const watchDockLaunch = (child: Launcher, answer: (probeLine: string) => string, done: (result: LaunchResult) => void, { timers, limitMs = 12000 }: { timers: LaunchTimers; limitMs?: number }): void => {
  let isAnswered = false
  let isSent = false
  let isStarted = false
  let isSettled = false
  const finish = (result: LaunchResult): void => {
    if (isSettled) return
    isSettled = true
    timers.clear(timer)
    done(result)
  }
  // PowerShell's start, the screen probe, optional WMI job-escape hop, and the browser's grace.
  const sofar = (): LaunchResult => isStarted ? 'started' : isSent ? 'unknown' : 'failed'
  const timer = timers.set(() => {
    child.kill()
    finish(sofar())
  }, limitMs)
  child.once('error', () => finish(sofar()))
  child.once('exit', (code: number | null) => finish(isStarted ? 'started' : exitResult(code)))
  child.stdin?.on('error', () => {})
  let output = ''
  child.stdout?.on('data', chunk => {
    output += chunk.toString('utf8')
    const end = output.indexOf('\n')
    if (end < 0) return
    if (!isAnswered) {
      isAnswered = true
      child.stdin?.end(answer(output.slice(0, end)))
      isSent = true
    }
    if (/^\d+\s*$/m.test(output.slice(end + 1))) isStarted = true
  })
}
