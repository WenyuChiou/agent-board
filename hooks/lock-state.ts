export const LOCAL_LOCK_STALE_MS = 30_000

export type OwnerRecord = { version?: unknown; pid?: unknown; started?: unknown; token?: unknown; run?: unknown }
export type LockOwnerState = 'alive' | 'dead' | 'unknown' | 'unreadable'

// A reset can leave the lock file at its original length with none of its data (#2134).
export const lockRecordOf = (text: string): OwnerRecord | null => {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null ? value as OwnerRecord : null
  } catch { return null }
}

// A PID outside this range cannot be passed to process.kill.
export const isLockPid = (pid: unknown): pid is number => typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff
export const isOwnerRecord = (owner: OwnerRecord | null): owner is { version: 1; pid: number; started?: number; token: string } =>
  owner !== null && owner.version === 1 && isLockPid(owner.pid)
  && (owner.started === undefined || typeof owner.started === 'number' && Number.isSafeInteger(owner.started) && owner.started > 0)
  && typeof owner.token === 'string' && /^[a-f0-9]{32}$/.test(owner.token)

export const lockOwnerOf = (text: string): { pid?: number; isReadable: boolean } => {
  const record = lockRecordOf(text)
  return { ...(isLockPid(record?.pid) ? { pid: record.pid } : {}), isReadable: isOwnerRecord(record) }
}

export const isSharedLockStuck = (owner: LockOwnerState, ageMs: number): boolean =>
  (owner === 'dead' || owner === 'unreadable') && ageMs >= LOCAL_LOCK_STALE_MS

// A lock whose owner is gone but that is younger than the stale time refuses every write until it ages out, and the
// first write after that clears it (#2309). The writers do not take it back at once: "owner gone" is not yet proven the
// same way by every lock reader (#2151: EPERM reads as dead in one and alive in others, and a pid from another pid
// namespace can read as gone while its writer runs), so for progress.md the age rule decides, with one exception: a lock whose
// program a hook has itself seen end (noteStoppedLock below). Doctor names this state instead of calling the lock OK, and its
// fix is to wait.
export const isSharedLockAging = (owner: LockOwnerState, ageMs: number): boolean =>
  owner === 'dead' && ageMs < LOCAL_LOCK_STALE_MS

// A lock whose owner line cannot be read, because its writer stopped between creating the file and filling it in, is refused by
// every write until it is stale, as a just-ended program's lock is (#2543). Younger than that it may also be a writer that is
// only now filling it in, so doctor leaves it like the writers do and says to wait; --fix clears it from the stale time on.
export const isSharedLockHalfWritten = (owner: LockOwnerState, ageMs: number): boolean =>
  owner === 'unreadable' && ageMs < LOCAL_LOCK_STALE_MS

// The word a hook gives the board script it starts, new for each run; the script writes it into every lock it makes (scripts/local-lock.ts).
export const LOCK_RUN_ENV = 'AGENT_BOARD_LOCK_RUN'

export const isLockRun = (run: unknown): run is string => typeof run === 'string' && /^[a-f0-9]{32}$/.test(run)

// Beside a lock, once its program is known to have ended: an empty file with the lock's own random token in its name.
export const stoppedLockOf = (lock: string, token: string): string => `${lock}.${token}.stopped`

// A hook that reaches its time limit stops its board script, also while that script holds the board's lock, which then refused every
// write for 30 seconds (#2882). The hook has seen its own script end, which no other program can tell this surely, so it says so: it
// leaves an empty file beside the lock (stoppedLockOf), and the next writer that meets this very lock takes it back at once, under
// the recovery gate as always (recover in scripts/local-lock.ts). The hook removes no lock itself. A token is never used twice, so the
// file speaks of one lock for good: one that comes too late or stays behind matches no other. The run word shows that the lock is that script's: a number alone can be
// another program's by now, or name one in WSL or a container. It never throws: without the file, the age rule above decides.
//
// It names nothing outside itself: the hook worker is generated source that embeds its text, as with `queuedNames` (hooks/pending-queue.ts).
export const noteStoppedLock = (fs: any, lock: string, stopped: { pid: number; run: string }): void => {
  try {
    // Opened without waiting, and read only when what was opened is a file: a named pipe there would hold the hook for good.
    const fd = fs.openSync(lock, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0))
    let own: any
    try { own = fs.fstatSync(fd).isFile() ? JSON.parse(fs.readFileSync(fd, 'utf8')) : null } finally { fs.closeSync(fd) }
    if (own?.version !== 1 || own.pid !== stopped.pid || own.run !== stopped.run || typeof own.token !== 'string' || !/^[a-f0-9]{32}$/.test(own.token)) return
    fs.writeFileSync(`${lock}.${own.token}.stopped`, '', { flag: 'wx', mode: 0o600 })
  } catch {}
}
