export const LOCAL_LOCK_STALE_MS = 30_000

export type OwnerRecord = { version?: unknown; pid?: unknown; started?: unknown; token?: unknown }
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
// namespace can read as gone while its writer runs), so the age rule stays the only proof for progress.md. Doctor names
// this state instead of calling the lock OK, and its fix is to wait.
export const isSharedLockAging = (owner: LockOwnerState, ageMs: number): boolean =>
  owner === 'dead' && ageMs < LOCAL_LOCK_STALE_MS

// A lock whose owner line cannot be read, because its writer stopped between creating the file and filling it in, is refused by
// every write until it is stale, as a just-ended program's lock is (#2543). Younger than that it may also be a writer that is
// only now filling it in, so doctor leaves it like the writers do and says to wait; --fix clears it from the stale time on.
export const isSharedLockHalfWritten = (owner: LockOwnerState, ageMs: number): boolean =>
  owner === 'unreadable' && ageMs < LOCAL_LOCK_STALE_MS
