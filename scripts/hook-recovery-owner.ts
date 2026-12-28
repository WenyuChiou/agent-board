import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { join, resolve } from 'node:path'

export type HookRecoveryOwner = { token: string; previous: string; pid: number; created: number }

// As the job reads it (hooks/hook-recovery.ts): a claim may still have the name its own writer made it under, and no other.
// `own` is that name while it is there, for the caller to remove.
const secondName = (fd: number, claim: Stats, name: string | undefined): { isSafe: boolean; own?: string } => {
  if (claim.nlink !== 2 || name === undefined) return { isSafe: claim.nlink === 1 }
  const own = lstatSync(name, { throwIfNoEntry: false })
  // Gone since the claim was looked at: its writer or another reader removed it.
  if (own === undefined) return { isSafe: fstatSync(fd).nlink === 1 }
  return own.dev === claim.dev && own.ino === claim.ino ? { isSafe: true, own: name } : { isSafe: false }
}

// Called only while the selected board's existing native write lock is held.
// A second recovery gate would itself need crash recovery and can strand every job.
export const claimHookRecovery = (root: string, progress: string, request: HookRecoveryOwner): boolean => {
  const now = Date.now()
  if (!/^[a-f0-9]{32}$/.test(request.token) || !/^[a-f0-9]{32}$/.test(request.previous)
    || !Number.isSafeInteger(request.pid) || request.pid <= 0 || !Number.isSafeInteger(request.created)
    || request.created < 0 || request.created > now + 1000 || now - request.created > 8000) throw new Error('INVALID_RECOVERY_OWNER')
  const selected = resolve(progress)
  const file = join(root, `hook-recovery-${createHash('sha256').update(process.platform === 'win32' ? selected.toLowerCase() : selected).digest('hex')}.json`)
  let fd: number | undefined, temporary: string | undefined
  let isOwnClaim = false
  try {
    const before = lstatSync(file)
    if (!before.isFile() || before.nlink > 2 || before.size > 2048) throw new Error('UNSAFE_RECOVERY_CLAIM')
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    const actual = fstatSync(fd)
    if (!actual.isFile() || actual.nlink > 2 || actual.dev !== before.dev || actual.ino !== before.ino || actual.size > 2048) throw new Error('UNSAFE_RECOVERY_CLAIM')
    const bytes = Buffer.alloc(2049)
    const count = readSync(fd, bytes, 0, bytes.length, 0)
    if (count > 2048 || count !== actual.size) throw new Error('RECOVERY_CLAIM_CHANGED')
    const text = bytes.subarray(0, count).toString('utf8')
    let owner: { version?: unknown; pid?: unknown; token?: unknown; created?: unknown } | null | undefined
    try { owner = JSON.parse(text) } catch { owner = undefined }
    const isOwner = owner !== null && typeof owner === 'object' && owner.version === 1
      && typeof owner.pid === 'number' && Number.isSafeInteger(owner.pid) && owner.pid > 0
      && typeof owner.token === 'string' && /^[a-f0-9]{32}$/.test(owner.token)
      && typeof owner.created === 'number' && Number.isSafeInteger(owner.created) && owner.created >= 0
    const name = isOwner ? `${file}.${owner!.pid}.${owner!.token}.new` : undefined
    const second = secondName(fd, actual, name)
    if (!second.isSafe) throw new Error('UNSAFE_RECOVERY_CLAIM')
    if (second.own !== undefined) { try { unlinkSync(second.own) } catch {} }
    if (!isOwner) {
      // A torn claim names no holder: the takeover that read these very bytes replaces it, at any age.
      const fingerprint = createHash('sha256').update(bytes.subarray(0, count)).digest('hex').slice(0, 32)
      if (request.previous !== fingerprint || request.previous === request.token) return false
    } else {
      const held = owner as { pid: number; token: string; created: number }
      if (held.token === request.token && held.pid === request.pid && held.created === request.created) return true
      if (held.token !== request.previous) return false
      if (request.previous === request.token) {
        if (held.created !== request.created) return false
        isOwnClaim = true
      // Stale as the hook read it: the takeover carries the hook's clock, so the pass and the hook agree on the same claim.
      } else if (held.created <= request.created && request.created - held.created <= 10000) return false
    }
    const current = lstatSync(file)
    const checked = Buffer.alloc(2049)
    const checkedCount = readSync(fd, checked, 0, checked.length, 0)
    if (!current.isFile() || !secondName(fd, current, name).isSafe || current.dev !== actual.dev || current.ino !== actual.ino
      || checkedCount !== count || !checked.subarray(0, checkedCount).equals(bytes.subarray(0, count))) throw new Error('RECOVERY_CLAIM_CHANGED')
    closeSync(fd)
    fd = undefined
    temporary = `${file}.${process.pid}.${request.token}.tmp`
    writeFileSync(temporary, JSON.stringify({ version: 1, pid: request.pid, token: request.token, created: request.created }), { flag: 'wx', mode: 0o600 })
    try { renameSync(temporary, file) } catch (error) {
      // Windows answers EPERM while another program, such as a virus scanner, has one of the two files open. The claim that stays is
      // this job's too, as the hook that started it made it: only its pid, that hook's, is another one (#2893). The caller tries EBUSY again.
      if (isOwnClaim && (error as NodeJS.ErrnoException).code === 'EPERM') return true
      throw error
    }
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
