import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// EPERM: the number now belongs to another account's process, so the board itself has ended. Any other answer is
// read as still running, and the wait goes on.
const hasEnded = pid => {
  try { process.kill(pid, 0) } catch (error) { return error.code === 'ESRCH' || error.code === 'EPERM' }
  // A Linux process that ended and is not yet reaped still answers the signal.
  try { const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); return /^[ZX]$/.test(stat.slice(stat.lastIndexOf(')') + 2)[0] ?? '') } catch { return false }
}

// Windows reads a process as ended by signal 0 once its exit code is set, a few milliseconds before it closes the
// process's handles, its current folder among them; the board runs in its data folder, so a home removed in that gap
// fails with EBUSY (#2387). There a waiter that holds the board's process handle tells the end instead: it ends only once
// Windows signals the process, after its handles are closed. It starts outside the home before the board does and takes
// the board's number when it is known, so PowerShell's slow start overlaps the board's. Elsewhere signal 0 is enough.
export const endWaiter = () => {
  if (process.platform !== 'win32') return { watch: async pid => () => hasEnded(pid), drop: () => {} }
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const command = "$ErrorActionPreference = 'Stop'; $id = [Console]::In.ReadLine(); if (-not $id) { exit 2 }; $board = Get-Process -Id ([int]$id); $null = $board.Handle; [Console]::Out.WriteLine('watching'); $board.WaitForExit()"
  const waiter = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], { cwd: tmpdir(), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
  waiter.stdin.on('error', () => {})
  let isWatching = false, isEnded = false
  const watching = new Promise(done => {
    let out = ''
    waiter.stdout.on('data', chunk => { out += chunk; if (!isWatching && out.includes('watching')) { isWatching = true; done(true) } })
    // 'close' comes after the waiter's last output, so an end after 'watching' is the board's process signalled.
    waiter.once('close', code => { isEnded = isWatching && code === 0; done(false) })
    waiter.once('error', () => done(false))
  })
  const drop = () => { try { waiter.kill() } catch {} }
  return {
    // The board's end check, or null when nothing watches its process within 30 s.
    watch: async pid => {
      waiter.stdin.end(`${pid}\n`)
      let timer
      const isWatched = await Promise.race([watching, new Promise(done => { timer = setTimeout(() => done(false), 30_000) })])
      clearTimeout(timer)
      return isWatched ? () => isEnded : null
    },
    drop,
  }
}
