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
const isRecoveryOwner = owner => owner !== null && typeof owner === 'object' && owner.version === 1 && Number.isSafeInteger(owner.pid) && owner.pid > 0 && typeof owner.token === 'string' && /^[a-f0-9]{32}$/.test(owner.token) && Number.isSafeInteger(owner.created) && owner.created >= 0 && owner.created <= Date.now() + 60000 && (owner.started === undefined || Number.isSafeInteger(owner.started) && owner.started >= 0)
const RECOVERY_AGE = 30000
// A claim that is cut short or fails its field checks is not read as a claim: it comes back as unreadable, with the age of the
// file (the content cannot be trusted) and a fingerprint of its bytes, which names exactly this file to the takeover that
// replaces it (#2623). A claim with a second name is refused, unless that name is the one its own writer made and left behind.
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
    if (!isOwner) return { unreadable: true, mtimeMs: actual.mtimeMs, fingerprint: createHash('sha256').update(bytes.subarray(0, count)).digest('hex').slice(0, 32) }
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
// The claim is written whole to a name of its own and then linked to the claim's name, which fails while a claim is there: a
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
// A process's start time in ms, or null when it cannot be read (the claim is then kept, as it was before this check).
const processStartedAt = pid => {
  if (pid === process.pid) return Math.round(performance.timeOrigin)
  try {
    const run = process.platform === 'win32'
      ? spawnSync(path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', '$p = Get-Process -Id ' + pid + ' -ErrorAction Stop; $p.StartTime.ToFileTimeUtc()'], { encoding: 'utf8', timeout: 1500, windowsHide: true })
      : spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 1500, windowsHide: true, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } })
    const out = String(run.stdout ?? '').trim()
    if (run.status !== 0 || !out) return null
    const started = process.platform === 'win32' ? (/^\d+$/.test(out) ? Number(BigInt(out) / 10000n - 11644473600000n) : NaN) : Date.parse(out + ' UTC')
    return Number.isFinite(started) && started > 0 ? started : null
  } catch { return null }
}
// A live pid is another process's when that process started after the claim's holder did: the holder's recorded start, or, for
// a claim without one, the claim's own creation.
const isReusedPid = owner => {
  const actual = processStartedAt(owner.pid)
  if (actual === null) return false
  return owner.started === undefined ? actual > owner.created + 3000 : Math.abs(actual - owner.started) > 3000
}
// Workers that find the same stale claim each want to replace it. Each takes a stamp named for that claim and for an 8 s slot of
// time, with wx: the one that creates it starts the takeover, the others find it there (in this slot or the one before) and
// leave the claim to it, so one burst starts one recovery. No worker reads or removes another's stamp, so no two can both
// win and a clock set back holds nothing back for longer than a slot. A stamp of a claim that is gone names a claim no
// request reads again (#2623).
const launchStamp = (file, previous, slot) => file + '.launch.' + previous + '.' + slot
const claimLaunch = (file, previous, created) => {
  const slot = Math.floor(created / 8000)
  if (fs.existsSync(launchStamp(file, previous, slot - 1))) return false
  try { fs.writeFileSync(launchStamp(file, previous, slot), '', { flag: 'wx', mode: 0o600 }); return true } catch (error) { if (error.code === 'EEXIST') return false; throw error }
}
// A recovery that has replayed its queue stays a moment after it releases its claim and then reads the queue again. A hook
// that queues an event in that moment starts nothing: the event waits for that second read, so events that each arrive just
// after a release are replayed by one recovery, not one each, and with no further prompt (#2623). The marker holds the time.
const RELEASE_PAUSE = 1000
// Each follow-up replays at least one event, so follow-ups cannot outnumber events; this stops a queue that reports an event as
// replayed while it stays queued, which would otherwise start a worker after every worker.
const MAX_FOLLOW_UPS = 20
const markReleased = file => { const at = Date.now(); try { fs.writeFileSync(file + '.released', String(at), { mode: 0o600 }) } catch {} return at }
const isReleasedRecently = (file, now) => {
  try {
    const at = Number(fs.readFileSync(file + '.released', 'utf8'))
    return Number.isFinite(at) && now >= at && now - at < RELEASE_PAUSE
  } catch { return false }
}
const launchRecovery = (file, token, previous, created, generation) => {
  // A launch that never started leaves no worker to remove its stamp or release its claim, and must not hold back the next
  // request, whether spawn throws at once or reports the failure later (#2623).
  const failed = () => {
    if (previous !== token) { try { fs.unlinkSync(launchStamp(file, previous, Math.floor(created / 8000))) } catch {} }
    try { releaseRecovery(file, token) } catch {}
    hookError('HOOK_RECOVERY_NEEDED')
  }
  let child
  try { child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--recover-pending', '--recovery-token', token, '--recovery-previous', previous, '--recovery-created', String(created), '--recovery-generation', String(generation), '--progress-file', recoveryProgress, '--agent', safeAgent], { detached: true, stdio: 'ignore', windowsHide: true }) } catch { return failed() }
  child.once('error', failed)
  child.unref()
}
const requestRecovery = () => {
  let file, token
  try {
    file = recoveryName()
    fs.mkdirSync(recoveryRoot, { recursive: true, mode: 0o700 })
    const created = Date.now()
    if (isReleasedRecently(file, created)) return
    token = createRecoveryClaim(file, created)
    let previous = token
    if (token === null) {
      const owner = readRecoveryClaim(file)
      if (owner === null) {
        token = createRecoveryClaim(file, created)
        previous = token
        if (token === null) return
      } else {
        if (owner.unreadable) {
          // A torn claim has no owner to wait for: it is stale once its file is as old as a live claim.
          if (created - owner.mtimeMs < RECOVERY_AGE) return
          previous = owner.fingerprint
        } else {
          if (created - owner.created < RECOVERY_AGE) return
          let isDead = false
          try { process.kill(owner.pid, 0) } catch (error) {
            if (error.code !== 'ESRCH') throw Error('RECOVERY_OWNER_UNVERIFIED')
            isDead = true
          }
          // A live pid may be another process that took the number after the holder ended.
          if (!isDead && !isReusedPid(owner)) return
          previous = owner.token
        }
        if (!claimLaunch(file, previous, created)) return
        // The board's existing write lock decides which candidate may replace this token.
        token = randomUUID().replaceAll('-', '')
      }
    }
    launchRecovery(file, token, previous, created, 0)
  } catch {
    if (file && token) { try { releaseRecovery(file, token) } catch {} }
    hookError('HOOK_RECOVERY_NEEDED')
  }
}
const recoverPending = () => {
  let file, token = recoveryToken, previous = recoveryPrevious, stamp, processed = 0
  try {
    file = recoveryName()
    if (typeof token !== 'string' || !/^[a-f0-9]{32}$/.test(token) || typeof previous !== 'string' || !/^[a-f0-9]{32}$/.test(previous)) throw Error('RECOVERY_OWNERSHIP')
    // The stamp that let this takeover start is this worker's to remove, however it ends, so the next request is not held back by
    // a takeover that has no worker left (#2623).
    const stampedAt = Number(value('--recovery-created'))
    if (previous !== token && Number.isSafeInteger(stampedAt)) stamp = launchStamp(file, previous, Math.floor(stampedAt / 8000))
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
    let pause = 50
    // One round per claim held; a round is at most three passes.
    for (;;) {
      let isDrained = false
      for (let attempt = 0; attempt < 3 && !isDrained; attempt += 1) {
        const available = deadline - Date.now()
        if (available < 400) break
        // A pass bounds its own work to 1.8 s from when it starts (scripts/codex-local.ts), so it gets the job's
        // deadline, not a time counted from this spawn: on a loaded computer the start alone can take longer
        // than that, and the pass then timed out before it read the queue (#626).
        const result = spawnSync(process.execPath, [${JSON.stringify(script)}, '--recover-hooks', '--home', ${JSON.stringify(home)}, '--data-dir', recoveryRoot, '--progress-file', recoveryProgress, '--hook-deadline', String(deadline - 200), '--recovery-owner-token', token, '--recovery-previous-token', previous, '--recovery-owner-pid', String(process.pid), '--recovery-owner-created', String(created), '--recovery-owner-started', String(Math.round(performance.timeOrigin))], {
          input: '', encoding: 'utf8', windowsHide: true, timeout: available, killSignal: 'SIGKILL', maxBuffer: 65536,
        })
        let outcome
        try { if (!result.error && result.status === 0 && !result.signal) outcome = JSON.parse(result.stdout) } catch {}
        if (outcome?.recoveryVersion !== 1 || !Number.isSafeInteger(outcome.processed) || outcome.processed < 0 || !Number.isSafeInteger(outcome.pending) || outcome.pending < 0) throw Error('RECOVERY_FAILED')
        if (outcome.owner === 'coalesced') return
        if (outcome.owner === 'busy') {
          // Another writer holds the board: asking again at once only adds a process to the wait.
          if (attempt < 2) pauseFor(pause)
          pause = Math.min(pause * 2, 400)
          continue
        }
        if (outcome.owner !== 'owned') throw Error('RECOVERY_OWNERSHIP')
        previous = token
        processed += outcome.processed
        isDrained = outcome.pending === 0
      }
      if (!isDrained) break
      const releasedAt = markReleased(file)
      releaseRecovery(file, token)
      token = undefined
      if (!hasQueued()) {
        // Stay until the marker's moment is over, then read the queue once more: a hook that came in it started nothing.
        if (deadline - Date.now() > RELEASE_PAUSE + 400) { while (Date.now() < releasedAt + RELEASE_PAUSE) pauseFor(releasedAt + RELEASE_PAUSE - Date.now()) } else { try { fs.unlinkSync(file + '.released') } catch {} }
        if (!hasQueued()) return
      }
      // An event is waiting and no claim holds it back. Take the claim again if a pass still fits, else one more worker takes it;
      // a worker starts the next only when its own passes replayed an event, so an entry that cannot be replayed ends the chain.
      if (deadline - Date.now() >= 450) {
        pauseFor(50)
        token = createRecoveryClaim(file, created)
        if (token === null) return
        previous = token
        continue
      }
      const generation = Number(value('--recovery-generation') ?? 0)
      if (processed === 0 || !(generation < MAX_FOLLOW_UPS)) break
      const at = Date.now(), next = createRecoveryClaim(file, at)
      if (next === null) return
      launchRecovery(file, next, next, at, generation + 1)
      return
    }
    hookError('HOOK_RECOVERY_NEEDED')
  } catch { hookError('HOOK_RECOVERY_NEEDED') }
  finally {
    if (stamp) { try { fs.unlinkSync(stamp) } catch {} }
    if (file && token) { try { releaseRecovery(file, token) } catch { hookError('HOOK_RECOVERY_NEEDED') } }
  }
}
`
