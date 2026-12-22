import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { isLockPid, isOwnerRecord, LOCAL_LOCK_STALE_MS, lockRecordOf } from '../hooks/lock-state.ts'
import type { OwnerRecord } from '../hooks/lock-state.ts'

type Claim = { fd: number; text: string; device: number; inode: number }
// reclaimGone: a lock younger than staleMs is still taken back when its record is complete and its pid names no
// running process (ESRCH). An empty or torn record, a running pid or an EPERM answer keeps the age rule (#2251).
type Bounds = { waitMs?: number; staleMs?: number; isRecoveryDisabled?: boolean; reclaimGone?: boolean }
type Synchronous<T> = T extends PromiseLike<unknown> ? never : T
// A process's start time in epoch ms; 'inaccessible' when its start time cannot be
// read, null when the lookup failed or timed out.
export type ProcessStart = number | 'inaccessible' | null

// Reused process IDs after a crash or reboot start at a different epoch time than the lock owner (#1089).
const START_DRIFT_MS = 3000
const FRESH_OWNER_MS = 5000

const isBusy = (error: unknown): boolean => {
  const code = (error as { code?: string }).code
  return code === 'EEXIST' || process.platform === 'win32' && code === 'EPERM'
}

// On Windows a file whose delete is still in flight refuses a create, a stat and an open with EPERM until the
// last handle closes, and it is gone a moment later (#241). To a caller that is a lock in its last moments, not a refusal.
const isVanishing = (error: unknown): boolean => process.platform === 'win32' && (error as { code?: string }).code === 'EPERM'

// EPERM with no lock file there, or with a lock file that cannot be stat-ed, can be that same race, so a few more tries
// (each after a pause of at most 10 ms) must show the refusal repeating before it is reported as a refusal.
const DENIED_RETRIES = 5

const pause = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

const claim = (file: string, busy?: (code: string) => void): Claim | null => {
  const text = JSON.stringify({ version: 1, pid: process.pid, started: Math.round(performance.timeOrigin), token: randomBytes(16).toString('hex') })
  let fd: number
  try { fd = openSync(file, 'wx', 0o600) } catch (error) {
    if (isBusy(error)) {
      busy?.((error as { code: string }).code)
      return null
    }
    throw error
  }
  let identity: Stats | undefined
  try {
    writeFileSync(fd, text)
    identity = fstatSync(fd)
    return { fd, text, device: identity.dev, inode: identity.ino }
  } catch (error) {
    // A failed first write can still identify its descriptor; when fstat itself
    // fails, a complete random ownership token can identify the created file.
    // If neither identity is available, retain the unknown lock rather than guess.
    try {
      if (identity === undefined) {
        try { identity = fstatSync(fd) } catch {}
      }
    } finally {
      closeSync(fd)
    }
    const current = lstatSync(file)
    const isSameFile = current.isFile() && (identity === undefined
      ? readFileSync(file, 'utf8') === text
      : current.dev === identity.dev && current.ino === identity.ino)
    if (isSameFile) unlinkSync(file)
    throw error
  }
}

const release = (file: string, owner: Claim): void => {
  closeSync(owner.fd)
  const current = lstatSync(file)
  if (!current.isFile() || current.dev !== owner.device || current.ino !== owner.inode || readFileSync(file, 'utf8') !== owner.text) {
    throw new Error('LOCK_OWNERSHIP_LOST')
  }
  unlinkSync(file)
}

const linuxStatTicks = (path: string): number | null => {
  const stat = readFileSync(path, 'utf8')
  const close = stat.lastIndexOf(')')
  if (close < 0) return null
  const ticks = Number(stat.slice(close + 2).trim().split(/\s+/)[19])
  return Number.isSafeInteger(ticks) && ticks >= 0 ? ticks : null
}

// A process's start time in epoch ms, for pid-reuse checks (#1089, #1092). On
// Linux it reads /proc (no spawn); elsewhere it asks the system (ps, PowerShell),
// bounded by `timeoutMs`. A failure returns null; an unreadable start time returns
// 'inaccessible'. The caller's own pid answers from `performance.timeOrigin`.
export const processStarted = (pid: number, timeoutMs: number): ProcessStart => {
  if (pid === process.pid) return Math.round(performance.timeOrigin)
  if (process.platform === 'linux') {
    try {
      const selfTicks = linuxStatTicks('/proc/self/stat')
      const pidTicks = linuxStatTicks(`/proc/${pid}/stat`)
      if (selfTicks === null || pidTicks === null) return null
      return Math.round(performance.timeOrigin + (pidTicks - selfTicks) * 10)
    } catch (error) {
      const code = (error as { code?: string }).code
      return code === 'EACCES' || code === 'EPERM' ? 'inaccessible' : null
    }
  }
  const timeout = Math.floor(timeoutMs)
  if (timeout <= 0) return null
  if (process.platform !== 'win32') {
    try {
      const out = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      }).trim()
      if (!out) return null
      const started = Date.parse(`${out} UTC`)
      return Number.isFinite(started) && started > 0 ? started : null
    } catch { return null }
  }
  const ps = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  try {
    const out = execFileSync(ps, [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$p = Get-Process -Id ${pid} -ErrorAction Stop; if ($null -eq $p.StartTime) { 'INACCESSIBLE' } else { $p.StartTime.ToFileTimeUtc() }`,
    ], {
      encoding: 'utf8',
      timeout,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (out === 'INACCESSIBLE') return 'inaccessible'
    if (/^\d+$/.test(out)) return Number(BigInt(out) / 10000n - 11644473600000n)
    return null
  } catch { return null }
}

// A process's start time, looked up once per pid and cached in the board process
// (#1092, PM Q5): a live pid's start time is checked once, never once per poll.
export const cachedProcessStarted = (pid: number, cache: Map<number, ProcessStart>, timeoutMs: number): ProcessStart => {
  if (cache.has(pid)) return cache.get(pid) ?? null
  const value = processStarted(pid, timeoutMs)
  if (value !== null || Math.floor(timeoutMs) > 0) cache.set(pid, value)
  return value
}

// Start times for several pids in one lookup (#1092): on Windows a PowerShell
// spawn costs ~250 ms, so one spawn per live session would make a ten-session
// poll cost ~2.5 s. One spawn for every live pid keeps the poll bounded, and a
// pid that died meanwhile is simply absent from the result (null, so alive).
// Linux reads /proc and macOS ps are cheap, so they keep the per-pid path.
export const processStartedMany = (pids: readonly number[], timeoutMs: number): Map<number, ProcessStart> => {
  const out = new Map<number, ProcessStart>()
  if (pids.length === 0) return out
  if (process.platform !== 'win32') {
    for (const pid of pids) out.set(pid, processStarted(pid, timeoutMs))
    return out
  }
  const timeout = Math.floor(timeoutMs)
  if (timeout <= 0) {
    for (const pid of pids) out.set(pid, null)
    return out
  }
  for (const pid of pids) if (pid === process.pid) out.set(pid, Math.round(performance.timeOrigin))
  const rest = pids.filter(pid => pid !== process.pid)
  if (rest.length === 0) return out
  const ps = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  try {
    const ids = rest.map(pid => String(pid)).join(',')
    const text = execFileSync(ps, [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$ps = Get-Process -Id ${ids} -ErrorAction SilentlyContinue; foreach ($p in $ps) { if ($null -eq $p.StartTime) { "$($p.Id):INACCESSIBLE" } else { "$($p.Id):$($p.StartTime.ToFileTimeUtc())" } }`,
    ], {
      encoding: 'utf8',
      timeout,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    for (const line of text.split('\n')) {
      const match = /^(\d+):(\d+|INACCESSIBLE)$/.exec(line.trim())
      if (match === null) continue
      const pid = Number(match[1])
      out.set(pid, match[2] === 'INACCESSIBLE' ? 'inaccessible' : Number(BigInt(match[2]) / 10000n - 11644473600000n))
    }
  } catch { /* a failed batch leaves every pid unlooked-up (null) */ }
  for (const pid of rest) if (!out.has(pid)) out.set(pid, null)
  return out
}

// The batched lookup, cached in the board process: pids already looked up are
// never looked up again, and the rest are fetched in one call.
export const cachedProcessStartedMany = (pids: readonly number[], cache: Map<number, ProcessStart>, timeoutMs: number): Map<number, ProcessStart> => {
  const missing = pids.filter(pid => !cache.has(pid))
  if (missing.length > 0) {
    const found = processStartedMany(missing, timeoutMs)
    for (const [pid, value] of found) cache.set(pid, value)
  }
  const out = new Map<number, ProcessStart>()
  for (const pid of pids) out.set(pid, cache.get(pid) ?? null)
  return out
}

// A complete owner record whose pid names no running process. Only ESRCH counts: EPERM is a process that runs.
const isGoneOwner = (text: string): boolean => {
  const owner = lockRecordOf(text)
  if (
    owner === null ||
    owner.version !== 1 ||
    !isLockPid(owner.pid) ||
    typeof owner.token !== 'string' ||
    !/^[a-f0-9]{32}$/.test(owner.token)
  ) return false
  try { process.kill(owner.pid, 0) } catch (error) { return (error as { code?: string }).code === 'ESRCH' }
  return false
}

// A writer fills in its record a moment after it creates the lock, so a record this version cannot read, kept
// past the stale bound (and never under FRESH_OWNER_MS, so a writer between its create and its write keeps it),
// was left by a writer that died first: kept, it would block every writer for good (#2134). One that still
// names a process, as a newer release's record may, is kept while that process is there.
const isDeadUnreadable = (owner: OwnerRecord | null, mtimeMs: number, staleMs: number): boolean => {
  if (Date.now() - mtimeMs < Math.max(staleMs, FRESH_OWNER_MS)) return false
  const pid = owner?.pid
  if (!isLockPid(pid)) return true
  try { process.kill(pid, 0) } catch (error) {
    const code = (error as { code?: string }).code
    return code === 'ESRCH' || code === 'EPERM'
  }
  return false
}

const isDeadOwner = (
  text: string,
  mtimeMs: number,
  staleMs: number,
  startedCache: Map<number, ProcessStart>,
  timeoutMs: number,
): boolean => {
  const owner = lockRecordOf(text)
  if (!isOwnerRecord(owner)) return isDeadUnreadable(owner, mtimeMs, staleMs)
  try {
    try { process.kill(owner.pid, 0) } catch (error) {
      const code = (error as { code?: string }).code
      return code === 'ESRCH' || code === 'EPERM'
    }
    const now = Date.now()
    if (owner.started === undefined) {
      if (now - mtimeMs < FRESH_OWNER_MS) return false
      const actual = cachedProcessStarted(owner.pid, startedCache, timeoutMs)
      if (actual === 'inaccessible') return true
      if (typeof actual === 'number') return actual > mtimeMs + START_DRIFT_MS
      try { process.kill(owner.pid, 0) } catch (error) {
        return (error as { code?: string }).code === 'ESRCH'
      }
      return false
    }
    if (now - owner.started < Math.max(staleMs, FRESH_OWNER_MS)) return false
    const actual = cachedProcessStarted(owner.pid, startedCache, timeoutMs)
    if (actual === 'inaccessible') return true
    if (typeof actual === 'number') return Math.abs(actual - owner.started) > START_DRIFT_MS
    try { process.kill(owner.pid, 0) } catch (error) {
      return (error as { code?: string }).code === 'ESRCH'
    }
  } catch {}
  return false
}

type Found = { stat: Stats; text: string }
type Judge = { isWanted: (stat: Stats) => boolean; isAbandoned: (found: Found, timeoutMs: number) => boolean }

// A claim is given up when its owner is gone and it is older than staleMs, or, with reclaimGone, as soon as its owner
// is gone. The lock, its recovery gate and a right to clear that gate are all judged by this one rule.
const judgeOf = (staleMs: number, startedCache: Map<number, ProcessStart>, reclaimGone: boolean): Judge => {
  const isYoung = (stat: Stats): boolean => Date.now() - stat.mtimeMs < staleMs
  return {
    isWanted: stat => reclaimGone || !isYoung(stat),
    isAbandoned: ({ stat, text }, timeoutMs) => isYoung(stat) ? reclaimGone && isGoneOwner(text) : isDeadOwner(text, stat.mtimeMs, staleMs, startedCache, timeoutMs),
  }
}

// The claim at `file` now. Null when nothing is there, when it is no regular file, or when `isWanted` turns it down.
const claimAt = (file: string, isWanted: (stat: Stats) => boolean = () => true): Found | null => {
  try {
    const stat = lstatSync(file)
    return stat.isFile() && isWanted(stat) ? { stat, text: readFileSync(file, 'utf8') } : null
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT' || isVanishing(error)) return null
    throw error
  }
}

const isUnchanged = (file: string, { stat, text }: Found): boolean => {
  const now = claimAt(file)
  return now !== null && now.stat.dev === stat.dev && now.stat.ino === stat.ino && now.stat.mtimeMs === stat.mtimeMs && now.text === text
}

// The judging of an owner (a probe of its pid, sometimes a process-start lookup) takes time, and the owner may have
// released the lock and a new owner taken the path meanwhile. So the lock is read again after the probe and removed only
// if it is still the same file with the same text. That is enough because of three facts: the text holds a random
// token, so the same text is the same claim; it was judged after the probe, so its owner was gone at that point; and
// only an owner (in release) or the holder of the gate removes a lock, so nothing changes the path before the unlink.
// A lock that is no longer there needs no removal. A gate is removed the same way under the right to clear it.
const unlinkIfUnchanged = (file: string, judged: Found): void => {
  if (isUnchanged(file, judged)) unlinkSync(file)
}

// A process killed while it held the gate leaves it behind, and no writer could then take a dead lock back (#2256).
// Two processes that both find the gate abandoned must not both remove it: the slower one would remove the gate the
// faster one has taken since. So one abandoned claim is removed only under the right to it, a claim file of its own,
// named after the claim's text (with its random token) and time. A new gate has another text, so whoever gets the
// right late finds the gate changed and leaves it.
const rightTo = (gate: string, { stat, text }: Found): string =>
  `${gate}.${createHash('sha256').update(`${Math.trunc(stat.mtimeMs)}\n${text}`).digest('hex').slice(0, 32)}`

// A process can be killed while it holds a right too. That right is then an abandoned claim like the gate, cleared under
// the right to it. Each level needs one more such kill, so few levels are enough.
const RIGHT_LEVELS = 4

const clearAbandoned = (gate: string, file: string, judge: Judge, timeoutMs: number, level = 0): void => {
  const found = claimAt(file, judge.isWanted)
  // A gate with no readable owner is judged by age alone, which a sleeping computer passes too: doctor --fix moves it.
  if (found === null || file === gate && !isOwnerRecord(lockRecordOf(found.text)) || !judge.isAbandoned(found, timeoutMs)) return
  const right = rightTo(gate, found)
  let owner = claim(right)
  if (owner === null && level < RIGHT_LEVELS) {
    clearAbandoned(gate, right, judge, timeoutMs, level + 1)
    owner = claim(right)
  }
  if (owner === null) return
  try { unlinkIfUnchanged(file, found) } finally { release(right, owner) }
}

// Runs `action` while no other process may clear the gate, for doctor --fix, which moves an abandoned gate aside instead.
// `isSame` says whether the gate is still the one this right is for.
export const withRightToGate = <T>(gate: string, action: (isSame: () => boolean) => T & Synchronous<T>): T => {
  const found = claimAt(gate)
  if (found === null) throw new Error('LOCK_BUSY')
  const right = rightTo(gate, found)
  clearAbandoned(gate, right, judgeOf(LOCAL_LOCK_STALE_MS, new Map(), true), 0)
  return withLocalLock(right, () => action(() => isUnchanged(gate, found)), { isRecoveryDisabled: true })
}

const recover = (file: string, staleMs: number, startedCache: Map<number, ProcessStart>, timeoutMs: number, reclaimGone = false): void => {
  const judge = judgeOf(staleMs, startedCache, reclaimGone)
  const begun = performance.now()
  // Probe outside the gate so an external timeout or SIGKILL during a process-start lookup never leaves an abandoned
  // .recover file behind.
  const observed = claimAt(file, judge.isWanted)
  if (observed === null || !judge.isAbandoned(observed, timeoutMs)) return
  // A single recovery owner rereads the lock after taking this gate. A reclaimer
  // that waited for another must never act on its earlier observation.
  const gate = `${file}.recover`
  let owner = claim(gate)
  if (owner === null) {
    clearAbandoned(gate, gate, judge, Math.max(0, timeoutMs - (performance.now() - begun)))
    owner = claim(gate)
  }
  if (owner === null) return
  try {
    const current = claimAt(file, judge.isWanted)
    // Every cooperating reclaimer holds the gate; a dead owner cannot resume its
    // release. Ordinary acquisition cannot replace the still-existing lock.
    if (current !== null && judge.isAbandoned(current, 0)) unlinkIfUnchanged(file, current)
  } finally {
    release(gate, owner)
  }
}

// The entire action must be synchronous in this native process. A lease around
// asynchronous engine writes would let a paused owner write after replacement.
export const withLocalLock = <T>(file: string, action: () => T & Synchronous<T>, bounds: Bounds = {}): T => {
  const waitMs = bounds.waitMs ?? 2000
  const staleMs = bounds.staleMs ?? LOCAL_LOCK_STALE_MS
  if (!Number.isFinite(waitMs) || waitMs < 0 || !Number.isFinite(staleMs) || staleMs < 0) throw new Error('INVALID_LOCK_BOUNDS')
  mkdirSync(dirname(file), { recursive: true })
  const started = performance.now()
  const startedCache = new Map<number, ProcessStart>()
  let owner: Claim | null = null
  let lastCode = ''
  let absent = 0
  const busy = (code: string): void => { lastCode = code }
  for (;;) {
    owner = claim(file, busy)
    if (owner !== null) break
    if (!bounds.isRecoveryDisabled) recover(file, staleMs, startedCache, Math.max(0, waitMs - (performance.now() - started)), bounds.reclaimGone === true)
    owner = claim(file, busy)
    if (owner !== null) break
    if (performance.now() - started >= waitMs) {
      // A disappearing owner can cause EPERM during the wait. Classify only the final
      // failed create, and do not infer absence from an unreadable directory entry.
      if (lastCode === 'EPERM') {
        try { lstatSync(file) } catch (error) {
          const isAbsent = (error as { code?: string }).code === 'ENOENT'
          if (!isAbsent && !isVanishing(error)) throw error
          // One such refusal is the owner's release racing this create: try again. A real refusal repeats, and
          // only then is it reported: LOCK_DENIED when no file is there, the stat error when one cannot be read.
          if (absent < DENIED_RETRIES) {
            absent += 1
            pause(10)
            continue
          }
          if (isAbsent) throw new Error('LOCK_DENIED')
          throw error
        }
      }
      throw new Error('LOCK_BUSY')
    }
    pause(Math.max(0, Math.min(10, waitMs - (performance.now() - started))))
  }
  try { return action() } finally { release(file, owner) }
}
