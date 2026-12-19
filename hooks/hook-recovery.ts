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
const isRecoveryOwner = (owner, links) => links === 1 && owner !== null && typeof owner === 'object' && owner.version === 1 && Number.isSafeInteger(owner.pid) && owner.pid > 0 && typeof owner.token === 'string' && /^[a-f0-9]{32}$/.test(owner.token) && Number.isSafeInteger(owner.created) && owner.created >= 0 && owner.created <= Date.now() + 60000 && (owner.started === undefined || Number.isSafeInteger(owner.started) && owner.started >= 0)
// A claim that is cut short, holds no record, or has a second name is not read as a claim: it comes back as unreadable, with the
// age of the file and a fingerprint of its bytes, which names exactly this file to the takeover that replaces it (#2623).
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
    const after = fs.lstatSync(file)
    if (!after.isFile() || after.dev !== actual.dev || after.ino !== actual.ino || after.size !== actual.size || after.mtimeMs !== actual.mtimeMs) throw Error('RECOVERY_CLAIM_CHANGED')
    if (!isRecoveryOwner(owner, actual.nlink)) return { unreadable: true, mtimeMs: actual.mtimeMs, fingerprint: createHash('sha256').update(bytes.subarray(0, count)).digest('hex').slice(0, 32) }
    return { ...owner, text, dev: actual.dev, ino: actual.ino }
  } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  finally { if (fd !== undefined) fs.closeSync(fd) }
}
// The token names the holder: a hook worker draws it from 128 random bits for the one recovery it starts, and a takeover
// writes a new one, so no other live recovery has it. The pid in the file is the hook worker's until a first pass takes
// the board lock, so requiring it too kept the claim of a recovery that failed earlier, and new recoveries waited 30 s
// for it (#241). A holder past the 30 s a takeover waits for leaves its claim to that takeover.
const releaseRecovery = (file, token) => {
  const owner = readRecoveryClaim(file)
  if (owner?.token === token && (owner.pid === process.pid || Date.now() - owner.created < 30000)) fs.unlinkSync(file)
}
// The claim is written whole to a name of its own and then linked to the claim's name, which fails when a claim is there: a
// crash or a full disk leaves no part of a claim where another worker reads it (#2623). Where the file system has no links,
// the claim is written in place as before.
const createRecoveryClaim = (file, created) => {
  const token = randomUUID().replaceAll('-', '')
  const text = JSON.stringify({ version: 1, pid: process.pid, started: Math.round(performance.timeOrigin), token, created })
  const temporary = file + '.' + process.pid + '.' + token + '.new'
  let fd
  try {
    fs.writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 })
    try { fs.linkSync(temporary, file); return token } catch (error) {
      if (error.code === 'EEXIST') return null
      if (!['EPERM', 'ENOSYS', 'EXDEV', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error
    }
    fd = fs.openSync(file, 'wx', 0o600)
    fs.writeFileSync(fd, text)
    return token
  } catch (error) { if (error.code === 'EEXIST') return null; throw error }
  finally {
    if (fd !== undefined) fs.closeSync(fd)
    try { fs.unlinkSync(temporary) } catch {}
  }
}
// Workers that find the same stale claim each want to replace it. The first writes this stamp and starts the takeover; the
// others see it and leave the claim to that one until its job window has passed, so one burst starts one recovery. The stamp
// holds no claim and is replaced once old, so a crash cannot strand it (#2623).
const claimLaunch = (file, now) => {
  const stamp = file + '.launch'
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try { fs.writeFileSync(stamp, String(now), { flag: 'wx', mode: 0o600 }); return true } catch (error) { if (error.code !== 'EEXIST') throw error }
    let at = NaN
    try { at = Number(fs.readFileSync(stamp, 'utf8')); if (!Number.isFinite(at)) at = fs.lstatSync(stamp).mtimeMs } catch (error) { if (error.code !== 'ENOENT') throw error; continue }
    if (now - at < 8000) return false
    try { fs.unlinkSync(stamp) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  return false
}
// A recovery that releases its claim after a pass with nothing left leaves a stamp. A request that comes just after it starts a
// recovery that waits out the rest of this pause first, so events that each arrive just after a release gather on one live
// claim instead of starting one worker each, and the worker still replays them all with no further prompt (#2623).
const RELEASE_PAUSE = 500
const markReleased = file => { try { fs.writeFileSync(file + '.released', String(Date.now()), { mode: 0o600 }) } catch {} }
const pauseAfterRelease = (file, now) => {
  try {
    const at = Number(fs.readFileSync(file + '.released', 'utf8'))
    if (Number.isFinite(at) && now >= at && now - at < RELEASE_PAUSE) return RELEASE_PAUSE - (now - at)
  } catch {}
  return 0
}
const launchRecovery = (file, token, previous, created, generation, pause) => {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--recover-pending', '--recovery-token', token, '--recovery-previous', previous, '--recovery-created', String(created), '--recovery-generation', String(generation), '--recovery-pause', String(pause), '--progress-file', recoveryProgress, '--agent', safeAgent], { detached: true, stdio: 'ignore', windowsHide: true })
  child.once('error', () => {
    // A takeover that never started must not keep the next request from trying (#2623).
    try { fs.unlinkSync(file + '.launch') } catch {}
    try { releaseRecovery(file, token) } catch {}
    hookError('HOOK_RECOVERY_NEEDED')
  })
  child.unref()
}
const requestRecovery = () => {
  let file, token
  try {
    file = recoveryName()
    fs.mkdirSync(recoveryRoot, { recursive: true, mode: 0o700 })
    const created = Date.now()
    token = createRecoveryClaim(file, created)
    let previous = token, pause = token === null ? 0 : pauseAfterRelease(file, created)
    if (token === null) {
      const owner = readRecoveryClaim(file)
      if (owner === null) {
        token = createRecoveryClaim(file, created)
        previous = token
        if (token === null) return
        pause = pauseAfterRelease(file, created)
      } else {
        if (owner.unreadable) {
          // A torn claim has no owner to wait for: it is stale once its file is as old as a live claim may be.
          if (created - owner.mtimeMs < 30000) return
          previous = owner.fingerprint
        } else {
          if (created - owner.created < 30000) return
          let isDead = false
          try { process.kill(owner.pid, 0) } catch (error) {
            if (error.code !== 'ESRCH') throw Error('RECOVERY_OWNER_UNVERIFIED')
            isDead = true
          }
          // A live pid may be another process that took the number. With a recorded start time the board's takeover can tell; a
          // claim without one cannot be told from its holder, so a live pid keeps it, as before.
          if (!isDead && typeof owner.started !== 'number') return
          previous = owner.token
        }
        if (!claimLaunch(file, created)) return
        // The board's existing write lock decides which candidate may replace this token.
        token = randomUUID().replaceAll('-', '')
      }
    }
    launchRecovery(file, token, previous, created, 0, pause)
  } catch {
    if (file && token) { try { releaseRecovery(file, token) } catch {} }
    hookError('HOOK_RECOVERY_NEEDED')
  }
}
const recoverPending = () => {
  let file, token = recoveryToken, previous = recoveryPrevious
  try {
    file = recoveryName()
    const owner = readRecoveryClaim(file)
    if (typeof token !== 'string' || !/^[a-f0-9]{32}$/.test(token) || typeof previous !== 'string' || !/^[a-f0-9]{32}$/.test(previous)) throw Error('RECOVERY_OWNERSHIP')
    // A takeover of a torn claim is named by the fingerprint of the bytes it read, which the board checks again under its lock.
    const named = owner?.unreadable ? owner.fingerprint : owner?.token
    if (owner === null || named !== previous && named !== token) return
    const isTakeover = previous !== token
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
    const startPause = Number(value('--recovery-pause') ?? 0)
    if (!Number.isSafeInteger(startPause) || startPause < 0 || startPause > RELEASE_PAUSE) throw Error('RECOVERY_ARGUMENT')
    const startWait = Math.min(startPause, deadline - Date.now() - 400)
    if (startWait > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, startWait)
    let pause = 50
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const available = deadline - Date.now()
      if (available < 400) break
      // A pass bounds its own work to 1.8 s from when it starts (scripts/codex-local.ts), so it gets the job's
      // deadline, not a time counted from this spawn: on a loaded computer the start alone can take longer
      // than that, and the pass then timed out before it read the queue (#626).
      const result = spawnSync(process.execPath, [${JSON.stringify(script)}, '--recover-hooks', '--home', ${JSON.stringify(home)}, '--data-dir', recoveryRoot, '--progress-file', recoveryProgress, '--hook-deadline', String(deadline - 200), '--recovery-owner-token', token, '--recovery-previous-token', previous, '--recovery-owner-pid', String(process.pid), '--recovery-owner-created', String(created)], {
        input: '', encoding: 'utf8', windowsHide: true, timeout: available, killSignal: 'SIGKILL', maxBuffer: 65536,
      })
      let outcome
      try { if (!result.error && result.status === 0 && !result.signal) outcome = JSON.parse(result.stdout) } catch {}
      if (outcome?.recoveryVersion !== 1 || !Number.isSafeInteger(outcome.processed) || outcome.processed < 0 || !Number.isSafeInteger(outcome.pending) || outcome.pending < 0) throw Error('RECOVERY_FAILED')
      if (outcome.owner === 'coalesced') return
      if (outcome.owner === 'busy') {
        // Another writer holds the board: asking again at once only adds a process to the wait.
        const wait = Math.min(pause, deadline - Date.now() - 400)
        if (attempt < 2 && wait > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait)
        pause = Math.min(pause * 2, 400)
        continue
      }
      if (outcome.owner !== 'owned') throw Error('RECOVERY_OWNERSHIP')
      previous = token
      if (isTakeover) { try { fs.unlinkSync(file + '.launch') } catch {} }
      if (outcome.pending === 0) {
        markReleased(file)
        releaseRecovery(file, token)
        token = undefined
        // An arrival while this marker was held must not wait for another prompt.
        if (!hasQueued()) return
        if (attempt >= 2 || Date.now() >= deadline) {
          // An event that landed after the last pass has no claim holding it back and no later prompt promised: one more worker
          // takes it, a bounded number of times, so a steady stream cannot keep workers starting for ever.
          const generation = Number(value('--recovery-generation') ?? 0)
          if (!(generation < 2)) break
          const at = Date.now(), next = createRecoveryClaim(file, at)
          if (next === null) return
          try { launchRecovery(file, next, next, at, generation + 1, pauseAfterRelease(file, at)) } catch (error) { try { releaseRecovery(file, next) } catch {} throw error }
          return
        }
        token = createRecoveryClaim(file, created)
        if (token === null) return
        previous = token
      }
    }
    hookError('HOOK_RECOVERY_NEEDED')
  } catch { hookError('HOOK_RECOVERY_NEEDED') }
  finally { if (file && token) { try { releaseRecovery(file, token) } catch { hookError('HOOK_RECOVERY_NEEDED') } } }
}
`
