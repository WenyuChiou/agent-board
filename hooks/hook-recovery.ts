import { LOCK_RUN_ENV } from './lock-state.ts'

// A queued lifecycle event needs one bounded follow-up even when no new prompt arrives.
// Generate this inside the existing worker so setup adds no service or receiving transport.
export const hookRecoverySource = (home: string, script: string, dataRoot?: string): string => String.raw`
const recoveryRoot = ${dataRoot === undefined ? `path.dirname(${JSON.stringify(script)})` : JSON.stringify(dataRoot)}
const recoveryProgress = value('--progress-file')
const recoveryToken = value('--recovery-token')
const recoveryPrevious = value('--recovery-previous') ?? recoveryToken
const recoveryName = () => {
  if (typeof recoveryProgress !== 'string' || !recoveryProgress || recoveryProgress.length > 4096) throw Error('RECOVERY_ARGUMENT')
  const normalized = path.resolve(recoveryProgress)
  return path.join(recoveryRoot, 'hook-recovery-' + createHash('sha256').update(process.platform === 'win32' ? normalized.toLowerCase() : normalized).digest('hex') + '.json')
}
const isRecoveryOwner = owner => owner !== null && typeof owner === 'object' && owner.version === 1 && Number.isSafeInteger(owner.pid) && owner.pid > 0 && typeof owner.token === 'string' && /^[a-f0-9]{32}$/.test(owner.token) && Number.isSafeInteger(owner.created) && owner.created >= 0
// The one rule (#2623): outside the board lock a claim is only created or removed by its own token. A hook starts no helper while
// it reads a claim that parses, is not dated ahead and is at most 10 s old (the 8 s job plus 2 s). The holder's pid is never read.
// Torn, invalid, dated ahead or older: stale, and replaced only by a helper's pass under the board lock (scripts/hook-recovery-owner.ts).
const isYoung = (created, now) => created <= now && now - created <= 10000
// A claim that is cut short or fails its field checks is not read as a claim: it comes back as unreadable with a fingerprint of its
// bytes, which names exactly this file to the takeover that replaces it. A claim with a second name is refused, unless that name is
// the one its own writer made: that one is removed on the way, and a claim whose name cannot be removed now is read all the same.
const readRecoveryClaim = file => {
  let fd
  try {
    const before = fs.lstatSync(file)
    if (!before.isFile() || before.size > 2048) throw Error('UNSAFE_RECOVERY_CLAIM')
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
    const actual = fs.fstatSync(fd)
    if (!actual.isFile() || actual.dev !== before.dev || actual.ino !== before.ino || actual.size > 2048) throw Error('UNSAFE_RECOVERY_CLAIM')
    const bytes = Buffer.alloc(2049), count = fs.readSync(fd, bytes, 0, bytes.length, 0)
    if (count > 2048 || count !== actual.size) throw Error('RECOVERY_CLAIM_CHANGED')
    const text = bytes.subarray(0, count).toString('utf8')
    let owner
    try { owner = JSON.parse(text) } catch {}
    const isOwner = isRecoveryOwner(owner)
    if (actual.nlink !== 1) {
      // Its writer has not removed its own name yet, or could not: it ended in between, or on Windows another program (a virus scanner, a
      // backup) holds the new file for a moment (#2743). Finishing that removal is safe, and so is leaving the name; any other link is not.
      let isOwn = false
      if (isOwner && actual.nlink === 2) {
        const name = file + '.' + owner.pid + '.' + owner.token + '.new'
        let own
        try { own = fs.lstatSync(name) } catch (error) { if (error.code !== 'ENOENT') throw error }
        // Gone since the claim was opened: its writer or another reader removed it.
        isOwn = own === undefined ? fs.fstatSync(fd).nlink === 1 : own.dev === actual.dev && own.ino === actual.ino
        if (own !== undefined && isOwn) { try { fs.unlinkSync(name) } catch {} }
      }
      if (!isOwn) throw Error('UNSAFE_RECOVERY_CLAIM')
    }
    const after = fs.lstatSync(file)
    if (!after.isFile() || after.dev !== actual.dev || after.ino !== actual.ino || after.size !== actual.size || after.mtimeMs !== actual.mtimeMs) throw Error('RECOVERY_CLAIM_CHANGED')
    if (!isOwner) return { unreadable: true, fingerprint: createHash('sha256').update(bytes.subarray(0, count)).digest('hex').slice(0, 32) }
    return { ...owner }
  } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  finally { if (fd !== undefined) fs.closeSync(fd) }
}
// The token names the holder, and a holder removes only its own claim.
const releaseRecovery = (file, token) => {
  const owner = readRecoveryClaim(file)
  if (owner?.token === token) fs.unlinkSync(file)
}
const claimText = (pid, token, created) => JSON.stringify({ version: 1, pid, token, created })
// A record is written whole to a name of its own and then linked to its name, which fails while one is there: a crash or a full disk
// leaves no part of a record where another worker reads it. Where the file system has no links it is written in place.
const publishRecord = (file, text, tag) => {
  const temporary = file + '.' + process.pid + '.' + tag + '.new'
  let fd
  try {
    fs.writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 })
    try { fs.linkSync(temporary, file); return true } catch (error) {
      if (error.code === 'EEXIST') return false
      if (!['EPERM', 'ENOSYS', 'EXDEV', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error
    }
    fd = fs.openSync(file, 'wx', 0o600)
    fs.writeFileSync(fd, text)
    return true
  } catch (error) { if (error.code === 'EEXIST') return false; throw error }
  finally {
    if (fd !== undefined) fs.closeSync(fd)
    try { fs.unlinkSync(temporary) } catch {}
  }
}
const newToken = () => randomUUID().replaceAll('-', '')
// Starts the helper. A helper that cannot start leaves no claim behind, whether spawn throws at once or reports the failure later.
const launchRecovery = (file, token, previous, created) => {
  // A spawn with no pid fails here and may still report its error later: one failure, one log line.
  let isLaunchFailed = false
  const failed = () => {
    if (isLaunchFailed) return
    isLaunchFailed = true
    try { releaseRecovery(file, token) } catch {}
    hookError('HOOK_RECOVERY_NEEDED')
  }
  let child
  try { child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--recover-pending', '--recovery-token', token, '--recovery-previous', previous, '--recovery-created', String(created), '--progress-file', recoveryProgress, '--agent', safeAgent], { detached: true, stdio: 'ignore', windowsHide: true }) } catch { return failed() }
  child.once('error', failed)
  if (!Number.isSafeInteger(child.pid)) return failed()
  child.unref()
}
const requestRecovery = () => {
  let file, token
  try {
    file = recoveryName()
    fs.mkdirSync(recoveryRoot, { recursive: true, mode: 0o700 })
    const created = Date.now()
    token = newToken()
    if (publishRecord(file, claimText(process.pid, token, created), token)) return launchRecovery(file, token, token, created)
    token = undefined
    let owner = readRecoveryClaim(file)
    if (owner === null) {
      token = newToken()
      if (publishRecord(file, claimText(process.pid, token, created), token)) return launchRecovery(file, token, token, created)
      token = undefined
      owner = readRecoveryClaim(file)
      if (owner === null) return
    }
    // The clock is read once, after the file, so a claim made a moment ago is never read as dated ahead. The job carries this reading,
    // so the pass judges the claim by the clock the hook did.
    const readAt = Date.now()
    if (!owner.unreadable && isYoung(owner.created, readAt)) return
    // A stale claim: start a helper that asks for it under the board lock. Several hooks may each start one; one is told it owns the claim.
    launchRecovery(file, newToken(), owner.unreadable ? owner.fingerprint : owner.token, readAt)
  } catch {
    if (file && token) { try { releaseRecovery(file, token) } catch {} }
    hookError('HOOK_RECOVERY_NEEDED')
  }
}
const recoverPending = () => {
  let file, token = recoveryToken, previous = recoveryPrevious, look, isOver = false, isFailed = false
  try {
    file = recoveryName()
    if (typeof token !== 'string' || !/^[a-f0-9]{32}$/.test(token) || typeof previous !== 'string' || !/^[a-f0-9]{32}$/.test(previous)) throw Error('RECOVERY_OWNERSHIP')
    const owner = readRecoveryClaim(file)
    // A takeover of a torn claim is named by the fingerprint of the bytes it read, which the board checks again under its lock.
    const named = owner?.unreadable ? owner.fingerprint : owner?.token
    if (owner === null || named !== previous && named !== token) return
    const created = Number(value('--recovery-created') ?? owner.created)
    if (!Number.isSafeInteger(created) || created < 0 || created > Date.now() + 1000) throw Error('RECOVERY_ARGUMENT')
    // Count launch delay too; a suspended child must not renew an expired job.
    const deadline = Math.min(created + 8000, Math.floor(performance.timeOrigin) + 8000)
    if (Date.now() >= deadline) throw Error('RECOVERY_EXPIRED')
    const hasQueued = () => {
      const pending = path.join(recoveryRoot, 'pending')
      let names
      try { names = fs.readdirSync(pending).filter(name => name.endsWith('.json')) }
      catch (error) { if (error.code === 'ENOENT') return false; throw error }
      for (const name of names) {
        if (Date.now() >= deadline) return true
        const one = path.join(pending, name)
        try {
          if (fs.statSync(one).size > 2097152) return true
          const text = fs.readFileSync(one, 'utf8')
          if (Buffer.byteLength(text) > 2097152) return true
          const entry = JSON.parse(text)
          const at = Array.isArray(entry.argv) ? entry.argv.indexOf('--progress-file') : -1
          const selected = entry.kind === 'raw' && at >= 0 ? entry.argv[at + 1] : entry.progress
          if (typeof selected !== 'string' || path.resolve(selected) === path.resolve(recoveryProgress)) return true
        } catch (error) { if (error.code !== 'ENOENT') return true }
      }
      return false
    }
    // A pause never runs the job past its end: a pass needs 0.4 s.
    const pauseFor = ms => { const left = Math.min(ms, deadline - Date.now() - 400); if (left > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, left) }
    // A job makes at most three passes, as on main; a pass that leaves work (the board is held, or progress.md cannot be written)
    // waits 50, then 100 ms before the next. The helper holds its claim only until its first release and never publishes one
    // again: a hook that queues after the release meets no claim and starts its own job, so no event waits on a claim this helper
    // may not serve. Its later passes run with no claim, as a manual --recover-hooks does, under the board lock like every pass (#2623).
    look = hasQueued
    let pause = 50
    for (let pass = 0; pass < 3; pass += 1) {
      const available = deadline - Date.now()
      if (available < 400) break
      // A pass bounds its own work to 1.8 s from when it starts (scripts/codex-local.ts), so it gets the job's
      // deadline, not a time counted from this spawn: on a loaded computer the start alone can take longer
      // than that, and the pass then timed out before it read the queue (#626).
      const owned = token === undefined ? [] : ['--recovery-owner-token', token, '--recovery-previous-token', previous, '--recovery-owner-pid', String(process.pid), '--recovery-owner-created', String(created)]
      const lockRun = newToken()
      const result = spawnSync(process.execPath, [${JSON.stringify(script)}, '--recover-hooks', '--home', ${JSON.stringify(home)}, '--data-dir', recoveryRoot, '--progress-file', recoveryProgress, '--hook-deadline', String(deadline - 200), ...owned], {
        input: '', encoding: 'utf8', windowsHide: true, env: { ...process.env, ${LOCK_RUN_ENV}: lockRun }, timeout: available, killSignal: 'SIGKILL', maxBuffer: 65536,
      })
      noteStopped(result, lockRun)
      let outcome
      try { if (!result.error && result.status === 0 && !result.signal) outcome = JSON.parse(result.stdout) } catch {}
      if (outcome?.recoveryVersion !== 1 || !Number.isSafeInteger(outcome.processed) || outcome.processed < 0 || !Number.isSafeInteger(outcome.pending) || outcome.pending < 0) throw Error('RECOVERY_FAILED')
      if (token !== undefined) {
        // Another helper holds the claim and owes the queue.
        if (outcome.owner === 'coalesced') { isOver = true; return }
        if (outcome.owner !== 'busy' && outcome.owner !== 'owned') throw Error('RECOVERY_OWNERSHIP')
        if (outcome.owner === 'owned') previous = token
      }
      if (outcome.owner !== 'busy' && outcome.pending === 0) {
        // With no claim the job is over: an event queued after the release met no claim, and its own hook started a job.
        if (token === undefined) { isOver = true; return }
        releaseRecovery(file, token)
        token = undefined
        // An arrival while the claim was held must not wait for another prompt.
        if (!hasQueued()) { isOver = true; return }
        continue
      }
      if (pass < 2) {
        pauseFor(pause)
        pause *= 2
      }
    }
  } catch { isFailed = true }
  finally {
    // The one way out: release the claim this helper holds, then look at the queue. A hook that met the claim queued first, so the look sees its event.
    let isLeft = isFailed
    if (!isOver) {
      try {
        if (file && token) releaseRecovery(file, token)
        if (look && look()) isLeft = true
      } catch { isLeft = true }
    }
    // No successor job: work left over, or a failed job, waits for the next hook or a manual recovery.
    if (isLeft) hookError('HOOK_RECOVERY_NEEDED')
  }
}
`
