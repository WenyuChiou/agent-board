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
// The one rule (#2623): a hook skips a launch only for a live holder, one that is alive, made no later than now and at most 10 s ago
// (the 8 s job plus 2 s). Torn, invalid, dead, older or dated ahead: stale, and taken over. scripts/hook-recovery-owner.ts has the same rule.
const isLiveHolder = (pid, created, now) => {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(created) || created > now || now - created > 10000) return false
  try { process.kill(pid, 0); return true } catch (error) {
    if (error.code === 'ESRCH') return false
    throw Error('RECOVERY_OWNER_UNVERIFIED')
  }
}
// A claim that is cut short or fails its field checks is not read as a claim: it comes back as unreadable with a fingerprint of its
// bytes, which names exactly this file to the takeover that replaces it. A claim with a second name is refused, unless that name is
// the one its own writer made and left behind.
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
      // A crash between the link and the removal of the writer's own name leaves two names: finishing that removal is safe, any other link is not.
      let isOwn = false
      if (isOwner && actual.nlink === 2) {
        const name = file + '.' + owner.pid + '.' + owner.token + '.new'
        try {
          const own = fs.lstatSync(name)
          isOwn = own.dev === actual.dev && own.ino === actual.ino
          if (isOwn) fs.unlinkSync(name)
        } catch (error) { if (error.code !== 'ENOENT') throw error }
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
const replaceRecord = (file, text) => {
  const temporary = file + '.' + process.pid + '.' + newToken() + '.tmp'
  try { fs.writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 }); fs.renameSync(temporary, file) }
  finally { try { fs.unlinkSync(temporary) } catch {} }
}
const readStamp = file => { try { const stamp = JSON.parse(fs.readFileSync(file, 'utf8')); return stamp !== null && typeof stamp === 'object' ? stamp : null } catch { return null } }
// Starts the helper, then makes the record it holds name the helper: until then the record names a worker that is about to end.
// A helper that cannot start leaves no claim and no stamp, whether spawn throws at once or reports the failure later.
const launchRecovery = (file, token, previous, created, idle, stamp) => {
  const failed = () => {
    if (stamp) { try { fs.unlinkSync(stamp) } catch {} }
    try { releaseRecovery(file, token) } catch {}
    hookError('HOOK_RECOVERY_NEEDED')
  }
  let child
  try { child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--recover-pending', '--recovery-token', token, '--recovery-previous', previous, '--recovery-created', String(created), '--recovery-idle', String(idle), '--progress-file', recoveryProgress, '--agent', safeAgent], { detached: true, stdio: 'ignore', windowsHide: true }) } catch { return failed() }
  child.once('error', failed)
  if (!Number.isSafeInteger(child.pid)) return failed()
  child.unref()
  try {
    if (stamp) replaceRecord(stamp, JSON.stringify({ pid: child.pid, created }))
    const owner = readRecoveryClaim(file)
    if (owner?.token === token) replaceRecord(file, claimText(child.pid, token, owner.created))
  } catch {}
}
const requestRecovery = () => {
  let file, token, stamp
  try {
    file = recoveryName()
    fs.mkdirSync(recoveryRoot, { recursive: true, mode: 0o700 })
    const created = Date.now()
    token = newToken()
    if (publishRecord(file, claimText(process.pid, token, created), token)) return launchRecovery(file, token, token, created, 0)
    token = undefined
    let owner = readRecoveryClaim(file)
    if (owner === null) {
      token = newToken()
      if (publishRecord(file, claimText(process.pid, token, created), token)) return launchRecovery(file, token, token, created, 0)
      token = undefined
      owner = readRecoveryClaim(file)
      if (owner === null) return
    }
    if (!owner.unreadable && isLiveHolder(owner.pid, owner.created, created)) return
    // Hooks that find the same stale claim each want to replace it: the one that creates the stamp for it starts the takeover.
    const previous = owner.unreadable ? owner.fingerprint : owner.token
    stamp = file + '.over.' + previous
    if (!publishRecord(stamp, JSON.stringify({ pid: process.pid, created }), newToken())) {
      const held = readStamp(stamp)
      stamp = undefined
      if (held !== null && isLiveHolder(held.pid, held.created, created)) return
    }
    const successor = newToken()
    const ownStamp = stamp
    stamp = undefined
    launchRecovery(file, successor, previous, created, 0, ownStamp)
  } catch {
    if (file && token) { try { releaseRecovery(file, token) } catch {} }
    if (stamp) { try { fs.unlinkSync(stamp) } catch {} }
    hookError('HOOK_RECOVERY_NEEDED')
  }
}
const recoverPending = () => {
  let file, token = recoveryToken, previous = recoveryPrevious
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
    let replayed = 0, busy = 0, pause = 50
    // Jobs in a row that replayed nothing: a queue that cannot be replayed ends the chain at three.
    const idle = Number(value('--recovery-idle') ?? 0)
    const nextIdle = () => replayed === 0 ? (Number.isSafeInteger(idle) ? idle : 0) + 1 : 0
    // With under 400 ms left and an event waiting, the claim goes to a successor without being released.
    const handOver = () => {
      const at = Date.now(), successor = newToken(), after = nextIdle()
      if (after >= 3) return false
      replaceRecord(file, claimText(process.pid, successor, at))
      token = undefined
      launchRecovery(file, successor, successor, at, after)
      return true
    }
    for (;;) {
      if (deadline - Date.now() < 400) {
        if (hasQueued() && handOver()) return
        break
      }
      // A pass bounds its own work to 1.8 s from when it starts (scripts/codex-local.ts), so it gets the job's
      // deadline, not a time counted from this spawn: on a loaded computer the start alone can take longer
      // than that, and the pass then timed out before it read the queue (#626).
      const result = spawnSync(process.execPath, [${JSON.stringify(script)}, '--recover-hooks', '--home', ${JSON.stringify(home)}, '--data-dir', recoveryRoot, '--progress-file', recoveryProgress, '--hook-deadline', String(deadline - 200), '--recovery-owner-token', token, '--recovery-previous-token', previous, '--recovery-owner-pid', String(process.pid), '--recovery-owner-created', String(created)], {
        input: '', encoding: 'utf8', windowsHide: true, timeout: deadline - Date.now(), killSignal: 'SIGKILL', maxBuffer: 65536,
      })
      let outcome
      try { if (!result.error && result.status === 0 && !result.signal) outcome = JSON.parse(result.stdout) } catch {}
      if (outcome?.recoveryVersion !== 1 || !Number.isSafeInteger(outcome.processed) || outcome.processed < 0 || !Number.isSafeInteger(outcome.pending) || outcome.pending < 0) throw Error('RECOVERY_FAILED')
      if (outcome.owner === 'coalesced') return
      if (outcome.owner === 'busy') {
        // Another writer holds the board: three busy passes in a row end the job, with a growing pause between them.
        busy += 1
        if (busy >= 3) break
        pauseFor(pause)
        pause *= 2
        continue
      }
      if (outcome.owner !== 'owned') throw Error('RECOVERY_OWNERSHIP')
      busy = 0
      previous = token
      replayed += outcome.processed
      if (outcome.pending > 0) continue
      // Drained: stay a moment with the claim held, so a hook that comes in it starts nothing and its event is read next.
      pauseFor(1000)
      if (hasQueued()) continue
      releaseRecovery(file, token)
      token = undefined
      if (!hasQueued()) return
      // An event came in as the claim went: take the claim again if a pass still fits, else pass it on at once.
      const at = Date.now(), again = newToken(), isRoomy = deadline - at >= 400
      if (!publishRecord(file, claimText(process.pid, again, isRoomy ? created : at), again)) return
      if (isRoomy) { token = again; previous = again; continue }
      const after = nextIdle()
      if (after >= 3) { try { releaseRecovery(file, again) } catch {} ; break }
      launchRecovery(file, again, again, at, after)
      return
    }
    hookError('HOOK_RECOVERY_NEEDED')
  } catch { hookError('HOOK_RECOVERY_NEEDED') }
  finally { if (file && token) { try { releaseRecovery(file, token) } catch { hookError('HOOK_RECOVERY_NEEDED') } } }
}
`
