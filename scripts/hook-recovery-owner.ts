import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { processStarted, START_DRIFT_MS } from './local-lock.ts'

export type HookRecoveryOwner = { token: string; previous: string; pid: number; created: number; started?: number }

// Called only while the selected board's existing native write lock is held.
// A second recovery gate would itself need crash recovery and can strand every job.
export const claimHookRecovery = (root: string, progress: string, request: HookRecoveryOwner): boolean => {
  const now = Date.now()
  if (!/^[a-f0-9]{32}$/.test(request.token) || !/^[a-f0-9]{32}$/.test(request.previous)
    || !Number.isSafeInteger(request.pid) || request.pid <= 0 || !Number.isSafeInteger(request.created)
    || request.created < 0 || request.created > now + 1000 || now - request.created > 8000
    || request.started !== undefined && !(Number.isSafeInteger(request.started) && request.started >= 0)) throw new Error('INVALID_RECOVERY_OWNER')
  const selected = resolve(progress)
  const file = join(root, `hook-recovery-${createHash('sha256').update(process.platform === 'win32' ? selected.toLowerCase() : selected).digest('hex')}.json`)
  let fd: number | undefined, temporary: string | undefined
  try {
    const before = lstatSync(file)
    if (!before.isFile() || before.nlink !== 1 || before.size > 2048) throw new Error('UNSAFE_RECOVERY_CLAIM')
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    const actual = fstatSync(fd)
    if (!actual.isFile() || actual.nlink !== 1 || actual.dev !== before.dev || actual.ino !== before.ino || actual.size > 2048) throw new Error('UNSAFE_RECOVERY_CLAIM')
    const bytes = Buffer.alloc(2049)
    const count = readSync(fd, bytes, 0, bytes.length, 0)
    if (count > 2048 || count !== actual.size) throw new Error('RECOVERY_CLAIM_CHANGED')
    const text = bytes.subarray(0, count).toString('utf8')
    let owner: { version?: unknown; pid?: unknown; started?: unknown; token?: unknown; created?: unknown } | null | undefined
    try { owner = JSON.parse(text) } catch { owner = undefined }
    const isOwner = owner !== null && typeof owner === 'object' && owner.version === 1
      && typeof owner.pid === 'number' && Number.isSafeInteger(owner.pid) && owner.pid > 0
      && typeof owner.token === 'string' && /^[a-f0-9]{32}$/.test(owner.token)
      && typeof owner.created === 'number' && Number.isSafeInteger(owner.created) && owner.created >= 0 && owner.created <= now + 60000
      && (owner.started === undefined || typeof owner.started === 'number' && Number.isSafeInteger(owner.started) && owner.started >= 0)
    if (!isOwner || owner === null || owner === undefined) {
      // A torn claim names no holder. Only the recovery that read these very bytes, once the file is as old as a live claim
      // may be, replaces it; a recovery that read other bytes finds another claim has been written since (#2623).
      const fingerprint = createHash('sha256').update(bytes.subarray(0, count)).digest('hex').slice(0, 32)
      if (request.previous !== fingerprint || request.previous === request.token || now - actual.mtimeMs < 30000) return false
    } else {
      const held = owner as { pid: number; started?: number; token: string; created: number }
      if (held.token === request.token && held.pid === request.pid && held.created === request.created) return true
      if (held.token !== request.previous) return false
      if (request.previous === request.token) {
        if (held.created !== request.created) return false
      } else {
        if (now - held.created < 30000) return false
        let isDead = false
        try { process.kill(held.pid, 0) } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw new Error('RECOVERY_OWNER_UNVERIFIED')
          isDead = true
        }
        if (!isDead) {
          // A live pid may be another process that took the number after the holder ended: the start time tells. Without a
          // recorded start the claim's own creation stands in for it; a start that cannot be read keeps the holder (#2623).
          const actualStart = processStarted(held.pid, 2000)
          if (typeof actualStart !== 'number') return false
          if (!(held.started === undefined ? actualStart > held.created + START_DRIFT_MS : Math.abs(actualStart - held.started) > START_DRIFT_MS)) return false
        }
      }
    }
    const current = lstatSync(file)
    const checked = Buffer.alloc(2049)
    const checkedCount = readSync(fd, checked, 0, checked.length, 0)
    if (!current.isFile() || current.nlink !== 1 || current.dev !== actual.dev || current.ino !== actual.ino
      || checkedCount !== count || !checked.subarray(0, checkedCount).equals(bytes.subarray(0, count))) throw new Error('RECOVERY_CLAIM_CHANGED')
    closeSync(fd)
    fd = undefined
    temporary = `${file}.${process.pid}.${request.token}.tmp`
    writeFileSync(temporary, JSON.stringify({ version: 1, pid: request.pid, ...(request.started === undefined ? {} : { started: request.started }), token: request.token, created: request.created }), { flag: 'wx', mode: 0o600 })
    renameSync(temporary, file)
    temporary = undefined
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  } finally {
    if (fd !== undefined) closeSync(fd)
    if (temporary !== undefined) { try { unlinkSync(temporary) } catch {} }
  }
}
