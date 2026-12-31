import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { isLockPid, isLockRun, isOwnerRecord, LOCAL_LOCK_STALE_MS, lockRecordOf, LOCK_RUN_ENV, stoppedLockOf } from '../hooks/lock-state.ts'
import type { OwnerRecord } from '../hooks/lock-state.ts'

type Claim = { fd: number | null; text: string; device: number; inode: number }
// reclaimGone: a lock younger than staleMs is still taken back when its record is complete and its pid names no
// running process (ESRCH). An empty or torn record, a running pid or an EPERM answer keeps the age rule (#2251), so such a
// caller makes its own lock whole (claimWhole).
// proof: what a lock past staleMs is taken back on, for the guard of a recovery gate (#2256). 'gone': only such a record.
// 'gone-or-unread': also a file that holds no whole record and names no running process. Without it, isDeadOwner decides.
type Bounds = { waitMs?: number; staleMs?: number; isRecoveryDisabled?: boolean; reclaimGone?: boolean; proof?: 'gone' | 'gone-or-unread' }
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

export const pause = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

// Until its record is in, a new lock is an empty file, which another program may take back once it is old enough: this one
// may have been stopped that long. A stat only, so no other program that has the file open can make it fail.
const isStillAt = (file: string, own: { dev: bigint; ino: bigint }): boolean => {
  try {
    const current = lstatSync(file, { bigint: true })
    return current.dev === own.dev && current.ino === own.ino
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT' || isVanishing(error)) return false
    throw error
  }
}

const hasRecord = (file: string, text: string): boolean => {
  try { return readFileSync(file, 'utf8') === text } catch { return false }
}

// The word of the hook that started this program (noteStoppedLock in hooks/lock-state.ts). Taken out of the environment as this
// file loads, so no program started from here writes it into a lock of its own.
const run = process.env[LOCK_RUN_ENV]
delete process.env[LOCK_RUN_ENV]

const newRecord = (): string => JSON.stringify({ version: 1, pid: process.pid, started: Math.round(performance.timeOrigin), token: randomBytes(16).toString('hex'), ...(isLockRun(run) ? { run } : {}) })

// The record is written to a file of its own, and a hard link then gives that file the lock's name, which fails when the
// name is taken. So a program killed at any point leaves no lock or one that names it, and never the empty file that names
// nobody and blocks every writer for staleMs (#2250). Undefined where that cannot be done, such as on a disk without hard
// links: the caller then makes the lock the ordinary way, which also says what is wrong.
const claimWhole = (file: string, busy?: (code: string) => void): Claim | null | undefined => {
  const text = newRecord()
  const own = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.board-tmp`
  let fd: number
  try { fd = openSync(own, 'wx', 0o600) } catch { return undefined }
  try {
    let identity: Stats
    try {
      writeFileSync(fd, text)
      identity = fstatSync(fd)
    } finally { closeSync(fd) }
    try { linkSync(own, file) } catch (error) {
      // A network disk can lose the answer to a link it made: this program then has the lock. Its own random record in it is
      // the only proof, the one a release goes by too: a second name or a file number used again can be another program's.
      if (!isStillAt(file, lstatSync(own, { bigint: true })) || !hasRecord(file, text)) throw error
    }
    return { fd: null, text, device: identity.dev, inode: identity.ino }
  } catch (error) {
    if ((error as { code?: string }).code !== 'EEXIST') return undefined
    busy?.('EEXIST')
    return null
  } finally {
    // Closed by now, so on Windows too the name is gone at once.
    try { unlinkSync(own) } catch {}
  }
}

const claim = (file: string, busy?: (code: string) => void, isWhole = false): Claim | null => {
  const whole = isWhole ? claimWhole(file, busy) : undefined
  if (whole !== undefined) return whole
  const text = newRecord()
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
    if (isStillAt(file, fstatSync(fd, { bigint: true }))) return { fd, text, device: identity.dev, inode: identity.ino }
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
  // Taken back before its record was in (#2256): whatever is at the path now is another program's, or nothing is.
  closeSync(fd)
  busy?.('EEXIST')
  return null
}

const release = (file: string, owner: Claim): void => {
  if (owner.fd !== null) closeSync(owner.fd)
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

// Only ESRCH counts: EPERM is a process that runs.
const isGonePid = (pid: number): boolean => {
  try { process.kill(pid, 0) } catch (error) { return (error as { code?: string }).code === 'ESRCH' }
  return false
}

// A complete owner record whose pid names no running process.
const isGoneOwner = (text: string): boolean => {
  const owner = lockRecordOf(text)
  if (
    owner === null ||
    owner.version !== 1 ||
    !isLockPid(owner.pid) ||
    typeof owner.token !== 'string' ||
    !/^[a-f0-9]{32}$/.test(owner.token)
  ) return false
  return isGonePid(owner.pid)
}

// A file that holds no whole record and names no running process: its writer was killed before the record was in.
const isUnreadGone = (text: string): boolean => {
  const owner = lockRecordOf(text)
  return !isOwnerRecord(owner) && (!isLockPid(owner?.pid) || isGonePid(owner.pid))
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

// The judging of an owner (a probe of its pid, sometimes a process-start lookup) takes time, and the owner may have
// released the lock and a new owner taken the path meanwhile. So the lock is read again after the probe and removed only
// if it is still the same file with the same text. That is enough because of three facts: the text holds a random
// token, so the same text is the same claim; it was judged after the probe, so its owner was gone at that point; and
// only an owner (in release) or the holder of the gate removes a lock, so nothing changes the path before the unlink.
// A lock that is no longer there needs no removal.
const unlinkIfUnchanged = (file: string, judged: Stats, text: string): void => {
  try {
    const again = lstatSync(file)
    if (!again.isFile() || again.dev !== judged.dev || again.ino !== judged.ino || readFileSync(file, 'utf8') !== text) return
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT' || isVanishing(error)) return
    throw error
  }
  unlinkSync(file)
}

// The lock an abandoned recovery gate is taken away under: by a writer here, and by doctor --fix, a released one too.
export const gateGuardOf = (gate: string): string => join(dirname(gate), `.${basename(gate)}.doctor-lock`)

// A process killed while it held the gate leaves it behind, and no writer could then take a dead lock back (#2256).
// A gate must never be taken from a holder that lives: paused just before it removes the dead lock, it would remove the
// next owner's. So the proof is stricter than the lock's own: a whole record, older than staleMs, whose pid names no
// process. Any other gate, and one that cannot be read, stays for doctor --fix. A guard left by a crash is cleared by the
// same proof, under the guard's own gate, so each further file needs one more process killed at this step.
// Returned: what failed, when the guard could not be taken or let go or the gate not removed. It stops nothing here: the
// next try may work, and the caller reports it if the gate is still in the way when its wait is over. A gate that is gone
// meanwhile and one that cannot be read are no failure: the lock is busy. Nor is a guard that is held, but it does not undo
// `earlier`, what the last try met at this gate: where no file can be removed, the guard held is the one that try left.
const clearAbandonedGate = (gate: string, staleMs: number, earlier: unknown): unknown => {
  const abandoned = (): string | null => {
    try {
      const stat = lstatSync(gate)
      if (!stat.isFile() || Date.now() - stat.mtimeMs < staleMs) return null
      const text = readFileSync(gate, 'utf8')
      return isGoneOwner(text) ? text : null
    } catch { return null }
  }
  if (abandoned() === null) return undefined
  try {
    // Read twice under the guard, as unlinkIfUnchanged does for the lock: the same random token is the same claim.
    withLocalLock(gateGuardOf(gate), () => {
      const text = abandoned()
      if (text !== null && abandoned() === text) unlinkSync(gate)
    }, { waitMs: 0, staleMs, proof: 'gone' })
  } catch (error) {
    if ((error as Error).message === 'LOCK_BUSY') return earlier
    if ((error as { code?: string }).code !== 'ENOENT') return error
  }
  return undefined
}

// Returned: what kept an abandoned gate in the way (clearAbandonedGate), if anything failed there.
const recover = (file: string, staleMs: number, startedCache: Map<number, ProcessStart>, timeoutMs: number, { reclaimGone = false, proof }: Bounds, earlier: unknown): unknown => {
  const isYoung = (stat: Stats): boolean => Date.now() - stat.mtimeMs < staleMs
  // The empty file that a hook leaves beside this very lock once it has seen the lock's program end (noteStoppedLock): the lock's age
  // does not matter then, nor what its number means here. Only a lock with a run word can have one. An entry of that name that is
  // not an empty file is not the hook's: it frees nothing, and it stays.
  const noteOf = (text: string): string | undefined => {
    const record = lockRecordOf(text)
    if (!isOwnerRecord(record) || !isLockRun((record as OwnerRecord).run)) return undefined
    const note = stoppedLockOf(file, record.token)
    try {
      const entry = lstatSync(note)
      return entry.isFile() && entry.size === 0 ? note : undefined
    } catch { return undefined }
  }
  // Without a note a young lock is simply busy, so one that cannot be read is too.
  const textOf = (stat: Stats): string | undefined => {
    try { return readFileSync(file, 'utf8') } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT' || isVanishing(error) || isYoung(stat) && !reclaimGone) return undefined
      throw error
    }
  }
  const isTakeable = (stat: Stats, text: string, timeout: number): boolean => {
    if (proof === undefined && noteOf(text) !== undefined) return true
    if (isYoung(stat) && !reclaimGone) return false
    if (isYoung(stat) || proof !== undefined) return isGoneOwner(text) || !isYoung(stat) && proof === 'gone-or-unread' && isUnreadGone(text)
    return isDeadOwner(text, stat.mtimeMs, staleMs, startedCache, timeout)
  }
  // Probe outside the gate so an external timeout or SIGKILL during
  // a process-start lookup never leaves an abandoned .recover file behind.
  let observed
  try { observed = lstatSync(file) } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT' || isVanishing(error)) return
    throw error
  }
  if (!observed.isFile()) return
  const observedText = textOf(observed)
  if (observedText === undefined || !isTakeable(observed, observedText, timeoutMs)) return
  // A single recovery owner rereads the lock after taking this gate. A reclaimer
  // that waited for another must never act on its earlier observation.
  const gate = `${file}.recover`
  let owner = claim(gate), failure: unknown
  if (owner === null) {
    failure = clearAbandonedGate(gate, staleMs, earlier)
    owner = claim(gate)
  }
  if (owner === null) return failure
  try {
    let current
    try { current = lstatSync(file) } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT' || isVanishing(error)) return
      throw error
    }
    if (!current.isFile()) return
    const text = textOf(current)
    if (text === undefined || !isTakeable(current, text, 0)) return
    // Every cooperating reclaimer holds the gate; a dead owner cannot resume its
    // release. Ordinary acquisition cannot replace the still-existing lock.
    unlinkIfUnchanged(file, current, text)
    const note = noteOf(text)
    if (note !== undefined) try { unlinkSync(note) } catch {}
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
  let failure: unknown
  const busy = (code: string): void => { lastCode = code }
  for (;;) {
    owner = claim(file, busy, bounds.reclaimGone)
    if (owner !== null) break
    if (!bounds.isRecoveryDisabled) failure = recover(file, staleMs, startedCache, Math.max(0, waitMs - (performance.now() - started)), bounds, failure)
    owner = claim(file, busy, bounds.reclaimGone)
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
      throw failure ?? new Error('LOCK_BUSY')
    }
    pause(Math.max(0, Math.min(10, waitMs - (performance.now() - started))))
  }
  try { return action() } finally { release(file, owner) }
}
