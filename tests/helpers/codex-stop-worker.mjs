import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Runs the installed hook worker for one Codex Stop and reads the limits it worked out (#1840). The worker's clock stands
// still, `at` ms after the hook's start, so nothing here is judged by how long a process took, and a slow computer gives the
// same answer as a fast one. Only a limit the worker set itself ever ends a run; BACKSTOP_MS stops a worker that is broken.
const BACKSTOP_MS = 30_000

// `lostRead` is a file whose first open fails, as while another program holds it. The stand-in board script answers `answer`
// without being started; with `cutAfter` it is started, and runs until the worker's own limit cuts it, or for that many ms
// when the worker gave it longer, so a wrong limit fails the test instead of holding it. `endsAt` is what the worker's clock
// reads once the script is done. With `isSilent` the payload never comes.
export const runCodexStop = async ({ dir, worker, progress, env, payload, at = 1000, endsAt = at, lostRead, answer = '', cutAfter, isSilent = false }) => {
  mkdirSync(dir, { recursive: true })
  const run = mkdtempSync(join(dir, 'codex-stop-')), record = join(run, 'seen.json'), preload = join(run, 'clock.cjs')
  const started = Date.now() - 1000
  writeFileSync(preload, `const config = ${JSON.stringify({ worker, record, started, at, endsAt, lostRead, answer, cutAfter, isSilent })}
if (process.argv[1] === config.worker) {
  const fs = require('node:fs'), child = require('node:child_process')
  const seen = {}, write = fs.writeFileSync, open = fs.openSync, start = child.spawnSync, wait = globalThis.setTimeout
  const save = more => { Object.assign(seen, more); write(config.record, JSON.stringify(seen)) }
  let now = config.started + config.at, isLost = false
  Date.now = () => now
  // The worker's first timer is its limit for reading the input. It fires only when no input comes, and then after a
  // moment: what counts is the limit it was set to.
  globalThis.setTimeout = (done, ms, ...rest) => {
    if (seen.inputLimit !== undefined) return wait(done, ms, ...rest)
    save({ inputLimit: ms })
    return wait(done, config.isSilent ? 50 : 2 ** 31 - 1)
  }
  fs.openSync = (file, ...rest) => {
    if (isLost || file !== config.lostRead) return open(file, ...rest)
    isLost = true
    save({ isLost })
    throw Object.assign(new Error('synthetic EBUSY'), { code: 'EBUSY' })
  }
  child.spawnSync = (program, args, options) => {
    const passed = name => Number(args[args.indexOf(name) + 1])
    save({ deadline: passed('--hook-deadline') - config.started, startedOff: passed('--hook-started') - config.started, limit: options.timeout })
    const out = config.cutAfter === undefined ? { status: 0, signal: null, stdout: config.answer, stderr: '' }
      : start(program, args, { ...options, timeout: Math.min(options.timeout, config.cutAfter) })
    now = config.started + config.endsAt
    save({ pid: out.pid, error: out.error?.code })
    return out
  }
}
`)
  const options = [env.NODE_OPTIONS, `--require ${JSON.stringify(preload.replaceAll('\\', '/'))}`].filter(Boolean).join(' ')
  const child = spawn(process.execPath, [worker, '--hook-version', '1', '--hook-event', 'Stop', '--codex-event', '--agent', 'codex', '--progress-file', progress, '--hook-started', String(started)],
    { env: { ...env, NODE_OPTIONS: options }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  child.stdin.on('error', () => {})
  const timer = setTimeout(() => child.kill('SIGKILL'), BACKSTOP_MS)
  try {
    const closed = new Promise((done, reject) => { child.once('error', reject); child.once('close', done) })
    if (!isSilent) child.stdin.end(JSON.stringify(payload))
    const status = await closed
    return { status, stdout, stderr, ...(existsSync(record) ? JSON.parse(readFileSync(record, 'utf8')) : {}) }
  } finally { clearTimeout(timer) }
}
