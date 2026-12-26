import { codexHomes } from './helpers/codex-env.mjs'
import assert from 'node:assert/strict'
import { fork, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BOARD_SCRIPT } from '../hooks/board-script.ts'
import { heavyProgress } from './kit/heavy-progress.mjs'

// A pid no process has: a small one such as 999 can name a live process, and Windows ignores a pid's two low bits.
const DEAD_PID = 2 ** 31 - 1

const bin = fileURLToPath(new URL('../bin/agent-board.mjs', import.meta.url))
const token = 'a'.repeat(32)
const session = 'a1b2c3d4'
const updated = '2026-11-26T12:00:00.000Z'
const old = new Date(Date.now() - 120_000)
const agents = ['codex', 'cursor', 'opencode', 'grok', 'muse', 'hermes', 'openclaw', 'antigravity', 'deepseek', 'gemini']
const removeFixture = dir => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) removeFixture(path)
    else unlinkSync(path)
  }
  rmdirSync(dir)
}

const fixture = (t, { timeout = 4000, testEnv = {}, testSource = '', name = 'progress.md' } = {}) => {
  const home = mkdtempSync(join(tmpdir(), 'ab-doctor-'))
  t.after(() => removeFixture(home))
  const data = join(home, '.agent-board')
  const progress = join(data, name)
  const lock = `${progress}.agent-board-lock`
  const script = join(data, 'agent-board.mjs')
  const codex = join(home, '.codex')
  mkdirSync(data)
  mkdirSync(codex)
  writeFileSync(progress, '## synthetic\n')
  writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, codexRoot: data, lang: 'en' })}\n${testSource ? `${testSource}\n` : ''}${BOARD_SCRIPT}`)
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PATH: '', HOME: home, USERPROFILE: home, TEMP: home, TMP: home,
    ...codexHomes(codex), CLAUDE_CONFIG_DIR: join(home, '.claude'), LANG: 'en', ...testEnv }
  const cli = (args, entry = script, nodeArgs = []) => spawnSync(process.execPath, [...nodeArgs, entry, ...args], { cwd: home, env, encoding: 'utf8', timeout, windowsHide: true })
  return { home, data, progress, lock, cli, codex, script, env, doctor: (...args) => cli(['--doctor', ...args]) }
}

const installAgent = (f, agent) => {
  const bootstrap = join(f.home, 'setup.mjs')
  writeFileSync(bootstrap, readFileSync(f.script))
  unlinkSync(f.script)
  const result = f.cli(['--codex-setup', '--agent', agent, '--json', '--apply'], bootstrap)
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
}

const expired = (path, contents) => {
  writeFileSync(path, contents)
  utimesSync(path, old, old)
}
const owner = pid => JSON.stringify({ version: 1, pid, token })
const readChecks = (result, code) => {
  assert.equal(result.status, code, result.error?.message ?? result.stderr)
  assert.equal(result.stderr, '')
  const { checks } = JSON.parse(result.stdout)
  assert.ok(Array.isArray(checks) && checks.length > 0, 'doctor emitted check data')
  return checks
}

const loadSources = async (...paths) => {
  const loader = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(new URL('../', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return nextResolve(`${specifier}.ts`, context)
      return nextResolve(specifier, context)
    },
  })
  return Promise.all(paths.map(path => import(path))).finally(() => loader.deregister())
}

test('a 92-NUL lock older than the stale time gives LOCK_STUCK, exit 1', t => {
  const f = fixture(t)
  const contents = Buffer.alloc(92)
  expired(f.lock, contents)
  const result = f.cli(['doctor', '--json'], bin)
  assert.ok(readChecks(result, 1).some(check => check.code === 'LOCK_STUCK' && check.owner === 'unreadable'))
  assert.deepEqual(readFileSync(f.lock), contents)
})

test("a live owner's lock is never reported stuck", t => {
  const f = fixture(t)
  expired(f.lock, owner(process.pid))
  const result = f.doctor('--json')
  const checks = readChecks(result, 0)
  assert.ok(checks.some(check => check.owner === 'alive' && check.ageMs >= 30_000))
  assert.ok(checks.every(check => check.code !== 'LOCK_STUCK'))
  assert.equal(readFileSync(f.lock, 'utf8'), owner(process.pid))
})

test('plain output is 12 lines or less', t => {
  const f = fixture(t)
  writeFileSync(f.progress, heavyProgress('huge'))
  writeFileSync(join(f.data, 'hook-errors.log'), agents.map(agent => `${updated} ${agent} REPORTER_FAILED LOCK_BUSY\n`).join(''))
  expired(f.lock, Buffer.alloc(92))
  const at = performance.now()
  const result = f.cli(['doctor'], bin)
  assert.ok(performance.now() - at <= 3000)
  assert.equal(result.status, 1, result.stderr)
  const lines = result.stdout.trim().split(/\r?\n/)
  assert.ok(lines.length <= 12 && lines.every(line => /^(OK |Claude run markers \(not checked\)$|.+ — .+ — .+)/u.test(line)))
  const checks = readChecks(f.doctor('--json'), 1)
  assert.deepEqual(checks.filter(check => check.check === 'hooks' && check.agent !== undefined).map(check => check.agent).sort(), agents.slice().sort())
})

test('doctor --json on huge is 2,000 ms or less', t => {
  const f = fixture(t)
  writeFileSync(f.progress, heavyProgress('huge'))
  const start = performance.now()
  const result = f.cli(['doctor', '--json'], bin)
  const ms = Math.round(performance.now() - start)
  t.diagnostic(`huge doctor --json: ${ms} ms`)
  readChecks(result, 0)
  assert.ok(ms <= 2000, `doctor took ${ms} ms`)
})

test('output holds no home path, token or session id', t => {
  const f = fixture(t)
  expired(f.lock, owner(2 ** 31 - 1))
  writeFileSync(f.progress, `## synthetic\n<!-- auto session=${session} agent=claude state=working updated=${updated} origin=run -->\n### ${f.home} key=${token}\n<!-- /auto session=${session} -->\n`)
  writeFileSync(join(f.data, 'hook-errors.log'), `${updated} codex REPORTER_FAILED LOCK_BUSY\n${updated} codex ${token} ${session} ${f.home}\n`)
  for (const args of [[], ['--json']]) {
    const result = f.cli(['doctor', ...args], bin)
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stdout, args.length === 0 ? /^Shared lock: .* — Next: npx @wenyuchiou\/agent-board doctor --fix$/m : /LOCK_STUCK/)
    for (const secret of [f.home, JSON.stringify(f.home).slice(1, -1), token, session]) {
      assert.ok(!result.stdout.includes(secret) && !result.stderr.includes(secret), 'diagnostics copied a private value')
    }
  }
})

test('--codex-doctor output is unchanged', t => {
  const f = fixture(t)
  const args = ['--codex-doctor', '--agent', 'cursor', '--json', '--home', f.home]
  const direct = f.cli(args)
  const launcher = f.cli(args, bin)
  assert.equal(direct.status, 0, direct.stderr)
  assert.equal(launcher.status, direct.status)
  assert.equal(launcher.stdout === direct.stdout, true)
  assert.equal(launcher.stderr === direct.stderr, true, JSON.stringify([direct.stderr, launcher.stderr]))
  const response = JSON.parse(direct.stdout)
  assert.equal(response.agent, 'cursor')
  assert.equal(response.installed, false)
  assert.equal(response.hooksTrusted, 'unknown')
  assert.equal(response.reportHook, 'none')
})

test('a crashed recovery gate whose owner is dead is named', t => {
  const f = fixture(t)
  const gate = `${f.lock}.recover`
  writeFileSync(gate, owner(2 ** 31 - 1))
  assert.ok(readChecks(f.doctor('--json'), 1).some(check => check.code === 'RECOVERY_GATE_STUCK'))
  assert.equal(readFileSync(gate, 'utf8'), owner(2 ** 31 - 1))
  expired(gate, '')
  assert.ok(readChecks(f.doctor('--json'), 1).some(check => check.code === 'RECOVERY_GATE_STUCK' && check.owner === 'unreadable'))
  assert.equal(readFileSync(gate, 'utf8'), '')
})

test('a failed trust check reads unknown and is not cached', async () => {
  const [{ diagnose, doctorOutput }, { EN }] = await loadSources('../scripts/doctor.ts', '../hooks/strings-en.ts')
  const ctx = {
    home: '/synthetic', data: '/synthetic', progress: '/synthetic/progress.md', claude: '/synthetic/.claude', now: Date.now(),
    words: EN, owner: () => 'alive', connected: () => [], setup: async () => ({ installed: true }), trustMs: 10,
    fs: { read: file => file.endsWith('install-codex.json') ? '{"files":{}}' : null, mtime: () => null, list: () => [] },
    versions: { script: '0.26.0' }, server: async () => ({ state: 'absent' }),
  }
  let read = 0
  const failedReads = [() => { throw new Error('synthetic read failure') }, () => new Promise(() => {})]
  for (const failure of failedReads) {
    const checks = await diagnose({ ...ctx, trust: () => { read++; return failure() } })
    assert.ok(checks.some(check => check.agent === 'codex' && check.trust === 'unknown' && check.code === 'CHECK_UNAVAILABLE'))
    assert.equal(doctorOutput(checks, EN, false).status, 2)
  }
  const checks = await diagnose({ ...ctx, trust: async () => { read++; return true } })
  assert.ok(checks.some(check => check.agent === 'codex' && check.trust === 'trusted' && check.status === 'ok'))
  assert.equal(read, 3)
})

test('doctor reports a removed reporter hook from the setup preview', t => {
  const f = fixture(t, { timeout: 15_000 })
  installAgent(f, 'cursor')
  const hooks = join(f.home, '.cursor', 'hooks.json')
  assert.ok(readChecks(f.doctor('--json'), 0).some(check => check.agent === 'cursor' && check.installed && check.status === 'ok'))
  unlinkSync(hooks)
  assert.ok(readChecks(f.doctor('--json'), 1).some(check => check.agent === 'cursor' && !check.installed && check.code === 'SETUP_INCOMPLETE'))
  assert.equal(existsSync(hooks), false)
})

const connectorCodex = async t => {
  const f = fixture(t)
  const [{ agentHooks, HOOK_WORKER }] = await loadSources('../hooks/connect-pure.ts')
  const isWindows = process.platform === 'win32'
  const reporter = join(f.data, isWindows ? 'progress-report.ps1' : 'progress-report.sh')
  const worker = join(f.data, HOOK_WORKER)
  writeFileSync(reporter, '# synthetic reporter\n')
  writeFileSync(worker, '// synthetic hook worker\n')
  const ctx = { home: f.home, sep, isWindows, script: reporter, inbox: join(f.data, 'progress-inbox'),
    codexHome: f.codex, grokHome: join(f.home, '.grok'), hermesHome: join(f.home, '.hermes'),
    openclawHome: join(f.home, '.openclaw'), opencodeHome: join(f.home, '.config', 'opencode'),
    board: f.script, progress: f.progress, node: process.execPath }
  const hook = agentHooks(ctx).find(one => one.agent === 'codex')
  writeFileSync(hook.file, hook.edit('{}', false))
  writeFileSync(join(f.data, 'legacy-connect.json'), JSON.stringify({
    version: 1, revision: 1, disabled: false, connectedProgress: f.progress, owned: {}, notified: [],
    setup: { agents: [{ agent: 'codex', label: 'Codex', hook: 'configured', board: 'ready' }], problems: [], node: process.execPath },
  }))
  return { ...f, hook: hook.file, worker }
}

test('doctor checks a connector-only Codex setup and reads trust from files', async t => {
  const f = await connectorCodex(t)
  const untrusted = readChecks(f.doctor('--json'), 1)
  assert.ok(untrusted.some(check => check.agent === 'codex' && check.installed && check.trust === 'untrusted' && check.code === 'HOOKS_UNTRUSTED'))
  const config = join(f.codex, 'config.toml')
  const toml = '[hooks.state.synthetic-0]\ntrusted_hash = "sha256:' + 'a'.repeat(64) + '"\n'
  writeFileSync(config, toml)
  const unknown = readChecks(f.doctor('--json'), 0)
  assert.ok(unknown.some(check => check.agent === 'codex' && check.installed && check.trust === 'unknown' && check.status === 'not-checked'))
  assert.equal(readFileSync(config, 'utf8'), toml)
  unlinkSync(f.hook)
  assert.ok(readChecks(f.doctor('--json'), 1).some(check => check.agent === 'codex' && !check.installed && check.code === 'SETUP_INCOMPLETE'))
  assert.equal(existsSync(join(f.data, 'install-codex.json')), false)
})

test('doctor reports SETUP_INCOMPLETE for a missing connector hook worker', async t => {
  const f = await connectorCodex(t)
  unlinkSync(f.worker)
  assert.ok(readChecks(f.doctor('--json'), 1).some(check => check.agent === 'codex' && !check.installed && check.code === 'SETUP_INCOMPLETE'))
  assert.equal(existsSync(f.worker), false)
})

test('a server running older code than the installed script is named', async t => {
  const f = fixture(t, { timeout: 30_000 })
  const [{ addressFileName }] = await loadSources('../hooks/receiver.ts')
  const address = join(f.home, '.cache', 'agent-board', addressFileName(f.progress))
  const alternate = join(f.home, 'alternate-home')
  mkdirSync(alternate)
  const childGuard = join(f.home, 'forbid-child-processes.mjs')
  const attemptedStart = join(f.home, 'attempted-child-start')
  writeFileSync(childGuard, `import child from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
for (const method of ['exec', 'execSync', 'execFile', 'execFileSync', 'fork', 'spawn', 'spawnSync']) {
  child[method] = () => {
    writeFileSync(${JSON.stringify(attemptedStart)}, method)
    throw new Error('doctor tried to start a program')
  }
}
syncBuiltinESMExports()
`)
  const checkServer = (...args) => {
    const result = f.cli(['--doctor', '--home', alternate, ...args], f.script, ['--import', pathToFileURL(childGuard).href])
    assert.equal(existsSync(attemptedStart), false, 'doctor tried to start a program during its server check')
    return result
  }
  const oldScript = join(f.data, 'older-board.mjs')
  const source = readFileSync(f.script, 'utf8')
  const older = source.replace(/\bversion: boardVersion, sending:/, 'version: "0.24.0", sending:')
  assert.notEqual(older, source, 'the real server ping must have an older version')
  writeFileSync(oldScript, older)
  const page = spawn(process.execPath, [oldScript, '--serve-child'], {
    cwd: f.home, env: { ...f.env, AGENT_BOARD_TEST_PID: String(process.pid) },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  const closed = once(page, 'close')
  const lines = createInterface({ input: page.stdout })
  let errors = ''
  let addressContents
  page.stderr.setEncoding('utf8').on('data', text => { errors += text })
  try {
    const [url] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(20_000) }),
      closed.then(([code]) => { throw new Error(`Board server exited with ${code}: ${errors}`) }),
    ])
    assert.equal(new URL(url).hostname, '127.0.0.1')
    addressContents = readFileSync(address)
    const checks = readChecks(checkServer('--json'), 1)
    assert.ok(checks.some(check => check.code === 'SERVER_OLDER' && check.server === '0.24.0'))
    const plain = checkServer()
    assert.equal(plain.status, 1, plain.stderr)
    assert.equal(plain.stdout.split(/\r?\n/).filter(line => /^Versions: .*Next: /.test(line)).length, 1)
    assert.equal(existsSync(join(alternate, '.cache')), false)
  } finally {
    lines.close()
    if (page.exitCode === null && page.signalCode === null) page.kill()
    await closed
  }
  if (!existsSync(address)) writeFileSync(address, addressContents, { flag: 'wx', mode: 0o600 })
  assert.ok(readChecks(checkServer('--json'), 1).some(check => check.code === 'STALE_ADDRESS'))
  assert.deepEqual(readFileSync(address), addressContents)
})

// A stand-in board page in a process of its own, so it can answer while the test waits on doctor's synchronous run. It
// answers every request with `answer` after `delay` ms, or never when `delay` is null, and its address file names it.
const standInPage = async (t, f, { delay, answer }) => {
  const source = `const http = require('node:http')
const delay = ${delay === null ? -1 : delay}, body = ${JSON.stringify(JSON.stringify(answer))}
const server = http.createServer((req, res) => {
  if (delay < 0) return
  setTimeout(() => { res.setHeader('content-type', 'application/json'); res.end(body) }, delay)
})
server.listen(0, '127.0.0.1', () => process.stdout.write(server.address().port + '\\n'))`
  const page = spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
  const closed = once(page, 'close')
  t.after(async () => {
    if (page.exitCode === null && page.signalCode === null) page.kill()
    await closed
  })
  const lines = createInterface({ input: page.stdout })
  const [port] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(20_000) }),
    closed.then(([code]) => { throw new Error(`the stand-in page exited with ${code}`) }),
  ])
  lines.close()
  const [{ addressFileName }] = await loadSources('../hooks/receiver.ts')
  const folder = join(f.home, '.cache', 'agent-board')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  writeFileSync(join(folder, addressFileName(f.progress)), JSON.stringify({ pid: page.pid, port: Number(port), url: `http://127.0.0.1:${port}/?t=${token}`, path: f.progress, built: '' }), { mode: 0o600 })
}
const versionsLine = text => text.split(/\r?\n/).filter(line => /^(?:OK )?Versions\b/.test(line))

test('doctor waits for an open page that answers late and names its version (#2453)', async t => {
  const f = fixture(t, { timeout: 30_000 })
  await standInPage(t, f, { delay: 900, answer: { path: f.progress, version: '99.0.0' } })
  const result = f.doctor()
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.deepEqual(versionsLine(result.stdout).map(line => /server 99\.0\.0\)$/.test(line)), [true], result.stdout)
})

test("doctor's own slow checks do not make the open page's answer late (#2453)", async t => {
  const f = fixture(t, { timeout: 30_000 })
  // Doctor's first look in the inbox folder takes a second, as a slow disk can; the page answers at once.
  const slowDisk = join(f.home, 'slow-disk.mjs')
  writeFileSync(slowDisk, `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const readdirSync = fs.readdirSync
let isSlowed = false
fs.readdirSync = (dir, ...rest) => {
  if (!isSlowed && String(dir).endsWith('progress-inbox')) {
    isSlowed = true
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000)
  }
  return readdirSync(dir, ...rest)
}
syncBuiltinESMExports()
`)
  await standInPage(t, f, { delay: 0, answer: { path: f.progress, version: '99.0.0' } })
  const result = f.cli(['--doctor'], f.script, ['--import', pathToFileURL(slowDisk).href])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.deepEqual(versionsLine(result.stdout).map(line => /server 99\.0\.0\)$/.test(line)), [true], result.stdout)
})

test('an open page that does not answer is named once, with how long to wait (#2453)', async t => {
  const f = fixture(t, { timeout: 30_000 })
  await standInPage(t, f, { delay: null, answer: {} })
  const result = f.doctor()
  assert.equal(result.status, 2, result.stdout + result.stderr)
  assert.deepEqual(versionsLine(result.stdout).map(line => /^Versions: the open page did not answer in time; it may be starting or busy — .+ — Next: run npx @wenyuchiou\/agent-board doctor again in 30 seconds$/.test(line)), [true], result.stdout)
  assert.doesNotMatch(result.stdout, /could not finish/i)
  assert.ok(readChecks(f.doctor('--json'), 2).some(check => check.check === 'versions' && check.code === 'SERVER_BUSY' && check.status === 'unavailable'))
})

test('a page started by a release that names no version is named as older, to restart (#2453)', async t => {
  const f = fixture(t, { timeout: 30_000 })
  // Pages before 0.26.0 answer with the script's modified time and no version.
  await standInPage(t, f, { delay: 0, answer: { path: f.progress, built: '1797040142322.9163' } })
  const result = f.doctor()
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.deepEqual(versionsLine(result.stdout).map(line => /^Versions: the open page runs an older version — .+ — Next: restart the board: npx @wenyuchiou\/agent-board --stop, then npx @wenyuchiou\/agent-board$/.test(line)), [true], result.stdout)
})

test('a page that stops between doctor finding its address and reading it counts as no page (#2453)', async t => {
  const f = fixture(t, { timeout: 30_000 })
  const [{ addressFileName }] = await loadSources('../hooks/receiver.ts')
  const name = addressFileName(f.progress)
  const folder = join(f.home, '.cache', 'agent-board')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  writeFileSync(join(folder, name), JSON.stringify({ pid: process.pid, port: 9, url: `http://127.0.0.1:9/?t=${token}`, path: f.progress, built: '' }), { mode: 0o600 })
  // The page removes its address file just as doctor reads it.
  const stopping = join(f.home, 'stopping-page.mjs')
  writeFileSync(stopping, `import fs from 'node:fs'
import { basename } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
const readFileSync = fs.readFileSync
fs.readFileSync = (file, ...rest) => {
  if (typeof file === 'string' && basename(file) === ${JSON.stringify(name)}) fs.unlinkSync(file)
  return readFileSync(file, ...rest)
}
syncBuiltinESMExports()
`)
  const result = f.cli(['--doctor'], f.script, ['--import', pathToFileURL(stopping).href])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.deepEqual(versionsLine(result.stdout).map(line => /^OK Versions \(.*server —\)$/.test(line)), [true], result.stdout)
})

test('a versions check that could not finish says so once, in each language (#2453)', async () => {
  const [{ diagnose, doctorOutput }, { EN }, { ZH_TW }, { ZH_CN }] = await loadSources('../scripts/doctor.ts', '../hooks/strings-en.ts', '../hooks/i18n.ts', '../hooks/strings-zh-cn.ts')
  for (const [words, phrase] of [[EN, /could not finish/gi], [ZH_TW, /完成/g], [ZH_CN, /完成/g]]) {
    const now = Date.now()
    const checks = await diagnose({
      home: '/synthetic', data: '/synthetic', progress: '/synthetic/progress.md', claude: '/synthetic/.claude', now,
      words, owner: () => 'alive', connected: () => [], setup: async () => ({ installed: true }), trustMs: 10, trust: async () => 'unknown',
      fs: { read: () => null, mtime: () => null, list: () => [] },
      versions: { script: '0.26.0' }, server: async () => ({ state: 'unknown' }),
    })
    const [line] = doctorOutput(checks, words, false, now).text.split('\n').filter(text => text.startsWith(words.doctor.checks.versions))
    assert.equal(line?.match(phrase)?.length, 1, line)
  }
})

test('a burst of hook errors is counted by agent and code', t => {
  const f = fixture(t)
  const log = join(f.data, 'hook-errors.log')
  const older = '2026-11-25T12:00:00.000Z'
  const recent = new Date(Date.now() - 60_000).toISOString()
  const sh = recent.replace(/\.\d+Z$/, 'Z')
  const ps = recent.replace(/Z$/, '1234Z')
  writeFileSync(log, `${`${older} codex REPORTER_FAILED LOCK_BUSY\n`.repeat(194)}${updated} codex REPORTER_FAILED LOCK_BUSY\n`)
  const old = readChecks(f.doctor('--json'), 0)
  assert.ok(old.some(check => check.check === 'hooks' && check.agent === 'codex' && check.code === 'REPORTER_FAILED LOCK_BUSY' && check.count === 195 && check.lastAt === updated && check.status === 'ok'))
  assert.ok(old.some(check => check.check === 'saves' && check.code === 'LOCK_BUSY' && check.status === 'ok'))

  writeFileSync(log, readFileSync(log, 'utf8') +
    `${sh} cursor turn REPORTER_FAILED\n${ps} cursor turn INPUT_TIMEOUT\n${ps} codex turn REPORTER_TIMEOUT\n` +
    `${recent} codex REPORTER_FAILED LOCK_BUSY\n${recent} codex REPORTER_FAILED INPUT_TIMEOUT\n`)
  const checks = readChecks(f.doctor('--json'), 1)
  assert.ok(checks.some(check => check.agent === 'codex' && check.code === 'REPORTER_FAILED LOCK_BUSY' && check.count === 196 && check.lastAt === recent))
  for (const [agent, code] of [['cursor', 'REPORTER_FAILED'], ['cursor', 'INPUT_TIMEOUT'], ['codex', 'REPORTER_TIMEOUT'], ['codex', 'REPORTER_FAILED INPUT_TIMEOUT']]) {
    assert.ok(checks.some(check => check.agent === agent && check.code === code && check.count === 1 && check.status === 'finding'))
  }
  assert.ok(checks.some(check => check.check === 'saves' && check.code === 'LOCK_BUSY' && check.file.endsWith('progress.md') && check.status === 'finding'))
})

test('a failed hook log read also marks the saves check unavailable', t => {
  const f = fixture(t)
  mkdirSync(join(f.data, 'hook-errors.log'))
  const checks = readChecks(f.doctor('--json'), 2)
  for (const name of ['hooks', 'saves']) {
    assert.ok(checks.some(check => check.check === name && check.code === 'CHECK_UNAVAILABLE'))
  }
})

test('doctor localizes its unchecked status, version labels and usage', async t => {
  const f = fixture(t)
  const [{ ZH_TW }, { ZH_CN }] = await loadSources('../hooks/i18n.ts', '../hooks/strings-zh-cn.ts')
  writeFileSync(join(f.data, 'install-cursor.json'), '{"files":{}}')
  for (const [lang, strings] of [['zh-TW', ZH_TW], ['zh-CN', ZH_CN]]) {
    const result = f.doctor('--lang', lang)
    assert.equal(result.status, 1, result.stderr)
    assert.ok(!result.stdout.includes("#1823"))
    assert.ok(result.stdout.includes(strings.doctor.notChecked))
    for (const label of Object.values(strings.doctor.versions)) assert.ok(result.stdout.includes(`${label} `))
    const usage = f.doctor('--apply', '--lang', lang)
    assert.equal(usage.status, 2)
    assert.equal(usage.stderr, `${strings.doctor.usage}\n`)
  }
})

test('a run-marked desktop Claude record is named with its fixing version', t => {
  const f = fixture(t)
  writeFileSync(f.progress, `## synthetic\n<!-- auto session=${session} agent=claude state=working updated=${updated} origin=run -->\n### Synthetic Claude desktop Code tab\n- [~] Review the sample\n<!-- /auto session=${session} -->\n`)
  const plugins = join(f.home, '.claude', 'plugins')
  mkdirSync(plugins, { recursive: true })
  const registry = join(plugins, 'installed_plugins.json')
  writeFileSync(registry, '{"plugins":{}}')
  // No plugin in the registry: the run markers cannot be judged, and with no sign the person wanted the plugin there is no missing-plugin finding (#2560).
  const unversioned = readChecks(f.doctor('--json'), 0)
  assert.ok(unversioned.some(check => check.check === 'claude' && check.status === 'not-checked'))
  assert.ok(unversioned.every(check => check.code !== 'PLUGIN_NOT_INSTALLED'))
  const version = version => writeFileSync(registry, JSON.stringify({ plugins: { 'agent-board@agent-board': [{ version }] } }))
  version('0.25.0')
  const checks = readChecks(f.doctor('--json'), 1)
  assert.ok(checks.some(check => check.code === 'CLAUDE_RUN' && check.fixVersion === '0.26.0' && check.count === 1))
  version('0.26.0')
  const fixed = readChecks(f.doctor('--json'), 0)
  assert.ok(fixed.some(check => check.check === 'claude' && check.status === 'ok'))
  assert.ok(fixed.every(check => check.code !== 'CLAUDE_RUN'))
})

// Claude Code's own records: the plugin registry, the marketplace list and the user settings (#2560).
// Most cases run diagnose over files held in memory; two launch the real command, so the file stays quick.
const claudeRecords = (f, { marketplace, installed = true, enabled, market = 'agent-board', installedAs = 'agent-board@agent-board', installPath } = {}) => {
  const claude = join(f.home, '.claude')
  const plugins = join(claude, 'plugins')
  mkdirSync(plugins, { recursive: true })
  writeFileSync(join(plugins, 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: installed ? { [installedAs]: [{ scope: 'user', version: '0.25.1', ...(installPath === undefined ? {} : { installPath }) }] } : {} }))
  if (marketplace !== undefined) {
    writeFileSync(join(plugins, 'known_marketplaces.json'), JSON.stringify({ [market]: { source: { source: 'directory', path: marketplace }, installLocation: marketplace } }))
  }
  writeFileSync(join(claude, 'settings.json'), JSON.stringify(enabled === undefined ? {} : { enabledPlugins: { [installedAs]: enabled } }))
}
const liveMarketplace = f => {
  const folder = join(f.home, 'market')
  mkdirSync(join(folder, '.claude-plugin'), { recursive: true })
  writeFileSync(join(folder, '.claude-plugin', 'marketplace.json'), '{"name":"agent-board","plugins":[{"name":"agent-board"}]}')
  return folder
}
const pluginLines = (result, label = 'Claude Code plugin') => result.stdout.split(/\r?\n/).filter(line => line.startsWith(`${label}:`) || line.startsWith(`OK ${label}`))

// The same records, held in memory: world({ installed, known, settings, files }) -> the plugin checks and the plain lines.
const MARKET = '/synthetic/market'
const LIST = '{"plugins":[{"name":"agent-board"}]}'
const world = async ({ installed, known, settings, files = {}, connected = [] }, lang = 'en') => {
  const [{ diagnose, doctorOutput }, { EN }, { ZH_CN }, { ZH_TW }] = await loadSources('../scripts/doctor.ts', '../hooks/strings-en.ts', '../hooks/strings-zh-cn.ts', '../hooks/i18n.ts')
  const store = { ...files }
  if (installed !== undefined) store['/synthetic/.claude/plugins/installed_plugins.json'] = typeof installed === 'string' ? installed : JSON.stringify({ plugins: installed })
  if (known !== undefined) store['/synthetic/.claude/plugins/known_marketplaces.json'] = typeof known === 'string' ? known : JSON.stringify(known)
  if (settings !== undefined) store['/synthetic/.claude/settings.json'] = JSON.stringify(settings)
  const at = file => store[file.replaceAll('\\', '/')] ?? null
  const words = { en: EN, 'zh-CN': ZH_CN, 'zh-TW': ZH_TW }[lang]
  const checks = await diagnose({
    home: '/synthetic', data: '/synthetic', progress: '/synthetic/progress.md', claude: '/synthetic/.claude', now: Date.now(),
    words, owner: () => 'alive', connected: () => connected, setup: async () => ({ installed: true }), trustMs: 10, trust: async () => 'unknown',
    fs: { read: () => null, readLinked: at, mtime: file => at(file) === null ? null : 1, list: () => [] },
    versions: { script: '0.26.0' }, server: async () => ({ state: 'absent' }),
  })
  const plugin = checks.filter(check => check.check === 'plugin')
  const json = doctorOutput(checks, words, true)
  const line = doctorOutput(checks, words, false).text.split(/\r?\n/).find(one => /Claude Code (plugin|外掛|插件)/.test(one))
  return { plugin, line, status: json.status, summary: plugin.map(check => [check.status, check.code]) }
}
const planted = (extra = {}) => ({ [`${MARKET}/.claude-plugin/marketplace.json`]: LIST, ...extra })
const known = (name = 'agent-board', path = MARKET) => ({ [name]: { source: { source: 'directory', path }, installLocation: path } })
const ONE = key => ({ [key]: [{ scope: 'user', version: '0.25.1' }] })

test('doctor says nothing about the Claude Code plugin when Claude Code is not on this machine', async () => {
  const none = await world({})
  assert.deepEqual(none.plugin, [])
  assert.equal(none.line, undefined)
  assert.equal(none.status, 0)
})

test('doctor names a Claude Code plugin whose marketplace folder is gone, in plain output, --json and the exit code', t => {
  const f = fixture(t)
  claudeRecords(f, { marketplace: join(f.home, 'gone-folder'), enabled: true })
  const found = readChecks(f.doctor('--json'), 1).filter(check => check.check === 'plugin')
  assert.equal(found.length, 1)
  assert.equal(found[0].status, 'finding')
  assert.equal(found[0].code, 'PLUGIN_NOT_LOADED')
  // The saved options go with the marketplace, so the note comes before the removal.
  assert.match(found[0].fix, /^removing the marketplace clears the plugin's saved options, so first note them .*\/plugin.*; then run claude plugin marketplace remove agent-board, then claude plugin marketplace add WenyuChiou\/agent-board, then claude plugin install agent-board@agent-board, then set the options again/)
  const plain = f.doctor()
  assert.equal(plain.status, 1, plain.stderr)
  const lines = pluginLines(plain)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^Claude Code plugin: the plugin did not load: .*marketplace.* — Claude Code sessions do not reach the board — Next: removing the marketplace clears the plugin's saved options, .*then run claude plugin marketplace remove agent-board, then /)
  assert.doesNotMatch(lines[0], /nothing to do/i)
})

test('doctor says the gone marketplace fix in each language, with the saved-options note before the removal', async () => {
  for (const [lang, problem] of [['zh-TW', '外掛沒有載入'], ['zh-CN', '插件没有加载']]) {
    const { line } = await world({ installed: ONE('agent-board@agent-board'), known: known('agent-board', '/synthetic/gone'), settings: { enabledPlugins: { 'agent-board@agent-board': true } } }, lang)
    assert.ok(line?.includes(problem) && line.includes('claude plugin marketplace remove agent-board') && line.includes('/plugin') && line.indexOf('/plugin') < line.indexOf('marketplace remove'), line)
  }
})

test('doctor names a Claude Code plugin that is installed but turned off, with the enable command setup gives', async () => {
  const off = await world({ installed: ONE('agent-board@agent-board'), known: known(), settings: { enabledPlugins: { 'agent-board@agent-board': false } }, files: planted() })
  assert.deepEqual(off.summary, [['finding', 'PLUGIN_DISABLED']])
  assert.match(off.plugin[0].fix, /claude plugin enable agent-board@agent-board --scope user/)
  assert.match(off.line, /^Claude Code plugin: the plugin is installed but turned off .* — Next: run claude plugin enable agent-board@agent-board --scope user, then open a new Claude Code session$/)
  assert.equal(off.status, 1)
})

test('doctor says nothing about the plugin when only Claude Code settings are there and the person never set the board up for it', async () => {
  const only = await world({ installed: {}, settings: {} })
  assert.deepEqual(only.plugin, [])
  assert.equal(only.status, 0)
})

test('doctor names a Claude Code plugin that is not installed while Claude Code already knows the board marketplace', async () => {
  const missing = await world({ installed: {}, known: known(), settings: {}, files: planted() })
  assert.deepEqual(missing.summary, [['finding', 'PLUGIN_NOT_INSTALLED']])
  // A marketplace Claude Code already has would make "marketplace add" fail, so only the install is left.
  assert.match(missing.plugin[0].fix, /^run claude plugin install agent-board@agent-board, then open a new Claude Code session$/)
  assert.match(missing.line, /^Claude Code plugin: the plugin is not installed in Claude Code — .* — Next: run claude plugin install agent-board@agent-board, then /)
})

test('doctor counts a plugin installed under another marketplace name, and checks that marketplace', async () => {
  const dev = (path, enabled, files) => world({ installed: ONE('agent-board@ab-main'), known: known('ab-main', path), settings: { enabledPlugins: { 'agent-board@ab-main': enabled } }, files })
  assert.deepEqual((await dev(MARKET, true, planted())).summary, [['ok', undefined]])
  assert.deepEqual((await dev('/synthetic/gone', true, planted())).plugin.map(check => check.code), ['PLUGIN_NOT_LOADED'])
  const off = await dev(MARKET, false, planted())
  assert.deepEqual(off.plugin.map(check => check.code), ['PLUGIN_DISABLED'])
  // The real key is in the fix, in --json and in plain output.
  assert.match(off.plugin[0].fix, /claude plugin enable agent-board@ab-main --scope user/)
  assert.doesNotMatch(off.plugin[0].fix, /agent-board@agent-board/)
  assert.match(off.line, /Next: run claude plugin enable agent-board@ab-main --scope user, then open a new Claude Code session$/)
})

test('doctor does not send a gone dev marketplace to the default marketplace commands', async () => {
  const gone = await world({ installed: ONE('agent-board@ab-main'), known: known('ab-main', '/synthetic/gone'), settings: {} })
  assert.deepEqual(gone.plugin.map(check => check.code), ['PLUGIN_NOT_LOADED'])
  const fix = gone.plugin[0].fix
  assert.match(fix, /^removing a marketplace clears the plugin's saved options, so first note them .*; then run claude plugin marketplace remove ab-main, add the ab-main marketplace again from where you got it/)
  assert.match(fix, /claude plugin install agent-board@ab-main, then set the options again/)
  assert.doesNotMatch(fix, /marketplace remove agent-board|WenyuChiou|agent-board@agent-board/)
  assert.match(gone.line, /Next: removing a marketplace clears .*marketplace remove ab-main/)
})

test('doctor reads the Claude Code files through the link-following reader, not the board reader that refuses links', async () => {
  const [{ diagnose }, { EN }] = await loadSources('../scripts/doctor.ts', '../hooks/strings-en.ts')
  const files = {
    'plugins/installed_plugins.json': JSON.stringify({ plugins: { 'agent-board@agent-board': [{ version: '0.25.1' }] } }),
    'plugins/known_marketplaces.json': '{}',
    'settings.json': JSON.stringify({ enabledPlugins: { 'agent-board@agent-board': true } }),
  }
  const pick = file => Object.entries(files).find(([name]) => file.replaceAll('\\', '/').endsWith(`/.claude/${name}`))?.[1] ?? null
  const refuse = file => { if (pick(file) !== null) throw new Error('link refused'); return null }
  const ctx = {
    home: '/synthetic', data: '/synthetic', progress: '/synthetic/progress.md', claude: '/synthetic/.claude', now: Date.now(),
    words: EN, owner: () => 'alive', connected: () => [], setup: async () => ({ installed: true }), trustMs: 10, trust: async () => 'unknown',
    versions: { script: '0.26.0' }, server: async () => ({ state: 'absent' }),
  }
  const plugin = checks => checks.filter(check => check.check === 'plugin').map(check => check.status)
  assert.deepEqual(plugin(await diagnose({ ...ctx, fs: { read: refuse, mtime: () => null, list: () => [] } })), ['unavailable'])
  assert.deepEqual(plugin(await diagnose({ ...ctx, fs: { read: refuse, readLinked: pick, mtime: () => null, list: () => [] } })), ['ok'])
})

test('the link-following reader opens once and reads only a regular file from the open descriptor', async t => {
  const [{ readRegularFile }] = await loadSources('../scripts/settings-file.ts')
  const f = fixture(t)
  const file = join(f.home, 'plain.json')
  writeFileSync(file, '{"a":1}')
  assert.deepEqual(readRegularFile(file), { kind: 'ok', text: '{"a":1}' })
  assert.deepEqual(readRegularFile(join(f.home, 'missing.json')), { kind: 'missing' })
  assert.deepEqual(readRegularFile(f.home), { kind: 'unsafe' })
  const link = join(f.home, 'linked.json')
  try { symlinkSync(file, link, 'file') } catch (error) { if (error.code !== 'EPERM') throw error; return }
  assert.deepEqual(readRegularFile(link), { kind: 'ok', text: '{"a":1}' })
})

test('doctor names a Claude Code plugin whose installed copy is gone while the marketplace is there', async () => {
  const entry = path => ({ 'agent-board@agent-board': [{ version: '0.25.1', installPath: path }] })
  const gone = await world({ installed: entry('/synthetic/cache/agent-board'), known: known(), settings: { enabledPlugins: { 'agent-board@agent-board': true } }, files: planted() })
  assert.deepEqual(gone.summary, [['finding', 'PLUGIN_NOT_LOADED']])
  assert.equal(gone.plugin[0].fix, 'run claude plugin install agent-board@agent-board, then open a new Claude Code session')
  const there = await world({ installed: entry('/synthetic/cache/agent-board'), known: known(), settings: { enabledPlugins: { 'agent-board@agent-board': true } }, files: planted({ '/synthetic/cache/agent-board/.claude-plugin/plugin.json': '{}' }) })
  assert.deepEqual(there.plugin.map(check => check.status), ['ok'])
})

test('doctor tells a marketplace that does not list the plugin to update first', async () => {
  const stale = await world({ installed: {}, known: known(), settings: {}, files: { [`${MARKET}/.claude-plugin/marketplace.json`]: '{"name":"agent-board","plugins":[]}' } })
  assert.deepEqual(stale.summary, [['finding', 'PLUGIN_NOT_INSTALLED']])
  assert.equal(stale.plugin[0].fix, 'run claude plugin marketplace update agent-board, then claude plugin install agent-board@agent-board, then open a new Claude Code session')
  assert.match(stale.line, /Next: run claude plugin marketplace update agent-board, then claude plugin install agent-board@agent-board/)
})

test('doctor passes a Claude Code plugin that is installed, on and listed by a marketplace folder that is there', t => {
  const f = fixture(t)
  claudeRecords(f, { marketplace: liveMarketplace(f), enabled: true })
  const found = readChecks(f.doctor('--json'), 0).filter(check => check.check === 'plugin')
  assert.deepEqual(found.map(check => check.status), ['ok'])
  const plain = f.doctor()
  assert.equal(plain.status, 0, plain.stderr)
  assert.deepEqual(pluginLines(plain), ['OK Claude Code plugin (0.25.1)'])
})

test('doctor cannot tell a Claude Code plugin from a damaged record, and says so', async () => {
  const damaged = await world({ installed: ONE('agent-board@agent-board'), known: '{"agent-board":', settings: {} })
  assert.deepEqual(damaged.summary, [['unavailable', 'CHECK_UNAVAILABLE']])
})

test('a torn progress.md is named', t => {
  const f = fixture(t)
  const torn = `## synthetic\n<!-- auto session=${session} agent=cursor state=working updated=${updated} -->\n### Synthetic task\n<!-- /auto ses`
  writeFileSync(f.progress, torn)
  writeFileSync(join(f.data, 'progress-questions.json'), '{"version":1,')
  writeFileSync(join(f.data, 'progress-answered.json'), '\0')
  expired(join(f.data, 'progress-settings.json.agent-board.lock'), owner(2 ** 31 - 1))
  expired(join(f.data, `progress.md.${DEAD_PID}.aaa.board-tmp`), 'synthetic crash leftover')
  const checks = readChecks(f.doctor('--json'), 1)
  assert.ok(checks.some(check => check.code === 'TORN_FILE' && check.file.endsWith('progress.md')))
  assert.ok(checks.some(check => check.code === 'TORN_FILE' && check.file.endsWith('progress-questions.json')))
  assert.ok(checks.some(check => check.code === 'NUL_BYTES' && check.file.endsWith('progress-answered.json')))
  assert.ok(checks.some(check => check.code === 'SETTINGS_LOCK_STALE'))
  assert.ok(checks.some(check => check.code === 'TEMP_LEFTOVER' && check.count === 1))
  assert.equal(readFileSync(f.progress, 'utf8'), torn)
})

const fixFixture = (t, hook = '', isTrusted = true, more = '') => fixture(t, {
  testEnv: { AGENT_BOARD_TEST_PID: isTrusted ? String(process.pid) : '0' },
  testSource: `
    import { existsSync as testExists, statSync as testStat, unlinkSync as testUnlink, writeFileSync as testWrite } from 'node:fs'
    const liveOwner = JSON.stringify({ version: 1, pid: process.ppid, token: ${JSON.stringify(token)} })
    const lock = globalThis.AGENT_BOARD.path + '.agent-board-lock'
    const deny = () => { throw Object.assign(new Error('private ${session} ${token}'), { code: 'EACCES' }) }
    globalThis.agentBoardDoctorTest = (stage, file) => { ${hook} }
    ${more}
  `,
})
const fixJson = (result, status) => {
  readChecks(result, status)
  const parsed = JSON.parse(result.stdout)
  assert.ok(Array.isArray(parsed.repairs.planned))
  assert.ok(Array.isArray(parsed.repairs.results))
  assert.ok(parsed.probe)
  return parsed
}
const asides = file => readdirSync(dirname(file)).filter(name => name.startsWith(basename(file) + '.doctor-') && name.endsWith('.aside')).sort()
const asideBytes = (file, count = 1) => {
  const names = asides(file)
  assert.equal(names.length, count)
  return names.map(name => readFileSync(join(dirname(file), name)))
}
const snapshot = dir => {
  const files = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  return [statSync(dir).mtimeMs, ...files.map(entry => {
    const file = join(dir, entry.name)
    return [entry.name, entry.isDirectory() ? snapshot(file) : [statSync(file).mtimeMs, readFileSync(file)]]
  })]
}

test('--fix moves it aside, the write probe passes, a second run exits 0', t => {
  const f = fixture(t)
  const bytes = Buffer.alloc(92)
  expired(f.lock, bytes)
  const result = f.cli(['doctor', '--fix'], bin)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^Will move aside .*LOCK_STUCK.*\r?\nMoved aside .*\r?\nWrite probe passed\r?\nOK Shared lock/m)
  assert.match(asides(f.lock)[0], /\.doctor-\d{8}T\d{9}Z\.aside$/)
  assert.deepEqual(asideBytes(f.lock), [bytes])
  assert.equal(existsSync(f.lock), false)
  assert.equal(fixJson(f.doctor('--fix', '--json'), 0).probe.status, 'notRun')
  assert.deepEqual(asideBytes(f.lock), [bytes])
})

test('--fix never moves a lock whose owner is alive', t => {
  const f = fixture(t)
  expired(f.lock, owner(process.pid))
  const before = snapshot(f.home)
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.ok(result.checks.some(check => check.check === 'lock' && check.owner === 'alive'))
  assert.deepEqual(result.repairs.planned, [])
  assert.deepEqual(snapshot(f.home), before)
})

// A lock younger than the stale time is left whoever may hold it, as the writers leave it, and doctor now says so as a problem
// that fixes itself in 30 seconds, not as OK (#2543).
test('--fix leaves a lock younger than the stale time', t => {
  const f = fixture(t)
  writeFileSync(f.lock, Buffer.alloc(92))
  const before = snapshot(f.home)
  const result = fixJson(f.doctor('--fix', '--json'), 1)
  assert.ok(result.checks.some(check => check.check === 'lock' && check.owner === 'unreadable' && check.ageMs < 30_000 && check.code === 'LOCK_UNREADABLE'))
  assert.deepEqual(result.repairs.planned, [])
  assert.deepEqual(result.repairs.results, [])
  assert.deepEqual(result.repairs.notRepaired.map(item => item.code), ['LOCK_UNREADABLE'])
  assert.equal(result.probe.status, 'notRun')
  assert.deepEqual(snapshot(f.home), before)
})

// #2309: a program that ended while it held the lock leaves a record whose process is gone. A report that meets it
// within the stale time is refused; it must say to wait, and doctor must not call that lock OK meanwhile.
test('a report that meets a just-ended program\'s lock says to wait, and doctor does not call that lock OK (#2309)', t => {
  const f = fixture(t)
  const record = owner(DEAD_PID)
  writeFileSync(f.lock, record)
  const report = spawnSync(process.execPath, [f.script, '--report', '--agent', 'codex', '--lang', 'en'], {
    cwd: f.home, env: { ...f.env, CODEX_THREAD_ID: 'a1b2c3d4-0000-4000-8000-000000002309' }, encoding: 'utf8', timeout: 15_000, windowsHide: true,
    input: JSON.stringify({ title: 'Synthetic report', state: 'working', steps: ['- [~] Synthetic step'] }),
  })
  assert.equal(report.status, 1, report.stderr)
  assert.match(report.stderr, /\(LOCK_BUSY\): .*Try again in 30 seconds; if it still fails, run npx @wenyuchiou\/agent-board doctor\./)
  assert.equal(readFileSync(f.progress, 'utf8'), '## synthetic\n')
  const lock = readChecks(f.doctor('--json'), 1).find(check => check.check === 'lock')
  assert.equal(lock.owner, 'dead')
  assert.ok(lock.ageMs < 30_000, `lock age ${lock.ageMs} ms`)
  assert.equal(lock.status, 'finding')
  assert.equal(lock.code, 'LOCK_OWNER_GONE')
  const plain = f.doctor()
  assert.equal(plain.status, 1, plain.stderr)
  assert.doesNotMatch(plain.stdout, /^OK Shared lock/m)
  assert.match(plain.stdout, /^Shared lock: a program that just ended left it behind — .* — Next: run npx @wenyuchiou\/agent-board doctor again in 30 seconds$/m)
  // Doctor waits like the writers do: a lock this young is never moved, whoever made it.
  assert.equal(readFileSync(f.lock, 'utf8'), record)
})

// The same lock met by --fix (#2360): it is not old enough to move, so the run repairs nothing, says so by name, and still exits 1.
test('--fix leaves the young lock of a program that is gone, and reports it as not repaired (#2360)', t => {
  const f = fixture(t)
  const record = owner(DEAD_PID)
  writeFileSync(f.lock, record)
  const before = snapshot(f.home)
  const result = fixJson(f.doctor('--fix', '--json'), 1)
  const lock = result.checks.filter(check => check.check === 'lock')
  assert.deepEqual(lock.map(check => [check.status, check.code, check.owner]), [['finding', 'LOCK_OWNER_GONE', 'dead']])
  assert.ok(lock[0].ageMs < 30_000, `lock age ${lock[0].ageMs} ms`)
  assert.deepEqual(result.repairs.planned, [])
  assert.deepEqual(result.repairs.results, [])
  assert.deepEqual(result.repairs.notRepaired.map(item => item.code), ['LOCK_OWNER_GONE'])
  assert.equal(result.probe.status, 'notRun')
  assert.deepEqual(readFileSync(f.lock), Buffer.from(record))
  assert.deepEqual(asides(f.lock), [])
  assert.deepEqual(snapshot(f.home), before)
})

// #2543: a lock whose owner line was only half written (its writer stopped between creating the file and filling it in) is refused
// by every save for 30 seconds, as a just-ended program's lock is. Doctor said OK Shared lock (owner unreadable) meanwhile.
test('doctor does not call a half-written lock OK while saves are refused, and the step it names clears it (#2543)', async t => {
  const f = fixture(t)
  const half = owner(process.pid).slice(0, 24)
  writeFileSync(f.lock, half)
  const report = spawnSync(process.execPath, [f.script, '--report', '--agent', 'codex', '--lang', 'en'], {
    cwd: f.home, env: { ...f.env, CODEX_THREAD_ID: 'a1b2c3d4-0000-4000-8000-000000002543' }, encoding: 'utf8', timeout: 15_000, windowsHide: true,
    input: JSON.stringify({ title: 'Synthetic report', state: 'working', steps: ['- [~] Synthetic step'] }),
  })
  assert.equal(report.status, 1, report.stderr)
  assert.match(report.stderr, /\(LOCK_BUSY\)/)
  assert.equal(readFileSync(f.progress, 'utf8'), '## synthetic\n')
  const lock = readChecks(f.doctor('--json'), 1).find(check => check.check === 'lock')
  assert.equal(lock.owner, 'unreadable')
  assert.ok(lock.ageMs < 30_000, `lock age ${lock.ageMs} ms`)
  assert.equal(lock.status, 'finding')
  assert.equal(lock.code, 'LOCK_UNREADABLE')
  assert.match(lock.fix, /--fix/)
  const [{ EN }, { ZH_TW }, { ZH_CN }] = await loadSources('../hooks/strings-en.ts', '../hooks/i18n.ts', '../hooks/strings-zh-cn.ts')
  for (const [lang, s] of [['en', EN], ['zh-TW', ZH_TW], ['zh-CN', ZH_CN]]) {
    const plain = f.doctor('--lang', lang)
    assert.equal(plain.status, 1, plain.stderr)
    assert.doesNotMatch(plain.stdout, /^OK (?:Shared lock|共用鎖|共享锁)/m)
    const p = s.doctor.plain
    const line = p.line(s.doctor.checks.lock, p.lockUnreadable, s.doctor.lockUnreadable[0], p.next(p.steps.waitFix))
    assert.ok(plain.stdout.split('\n').includes(line), `${lang}: ${plain.stdout}`)
  }
  // Younger than the stale time, it is left whoever holds it: a writer between creating the lock and filling it in looks the same.
  const young = fixJson(f.doctor('--fix', '--json'), 1)
  assert.deepEqual(young.repairs.notRepaired.map(item => item.code), ['LOCK_UNREADABLE'])
  assert.deepEqual(young.repairs.planned, [])
  assert.equal(readFileSync(f.lock, 'utf8'), half)
  assert.deepEqual(asides(f.lock), [])
  // Thirty seconds later the step doctor named clears it, and the next save works.
  utimesSync(f.lock, old, old)
  const fixed = f.doctor('--fix')
  assert.equal(fixed.status, 0, fixed.stderr)
  assert.equal(existsSync(f.lock), false)
  assert.equal(readChecks(f.doctor('--json'), 0).find(check => check.check === 'lock').status, 'ok')
})

test('--fix does not move a lock whose owner cannot be checked', t => {
  const f = fixFixture(t, "if (stage === 'owner') return 'unknown'")
  expired(f.lock, owner(2 ** 31 - 1))
  const before = snapshot(f.home)
  const result = fixJson(f.doctor('--fix', '--json'), 2)
  assert.ok(result.checks.some(check => check.check === 'lock' && check.owner === 'unknown' && check.code === 'CHECK_UNAVAILABLE'))
  assert.deepEqual(result.repairs.planned, [])
  assert.deepEqual(snapshot(f.home), before)
})

test('--fix skips a lock whose owner came back alive before the move', t => {
  const f = fixFixture(t, "if (stage === 'before-move') testWrite(file, liveOwner)")
  expired(f.lock, owner(2 ** 31 - 1))
  const result = f.doctor('--fix')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Will move aside .*LOCK_STUCK/)
  assert.match(result.stdout, /Skipped, in use by a live owner/)
  assert.doesNotMatch(result.stdout, /Write probe/)
  assert.equal(readFileSync(f.lock, 'utf8'), owner(process.pid))
  assert.deepEqual(asides(f.lock), [])
})

test('--fix treats a lock that vanished before the move as fixed', t => {
  const f = fixFixture(t, "if (stage === 'before-move') testUnlink(file); if (stage === 'probe') deny()")
  expired(f.lock, Buffer.alloc(92))
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.equal(result.repairs.results[0].status, 'gone')
  assert.equal(result.probe.status, 'notRun')
  assert.equal(existsSync(f.lock), false)
  assert.deepEqual(asides(f.lock), [])
})

test('--fix does not move a lock taken by a live owner after the move', t => {
  const f = fixFixture(t, "if (stage === 'probe') testWrite(file, liveOwner)")
  expired(f.lock, Buffer.alloc(92))
  const result = f.doctor('--fix')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Write probe skipped, shared lock is in use/)
  assert.equal(readFileSync(f.lock, 'utf8'), owner(process.pid))
  assert.deepEqual(asideBytes(f.lock), [Buffer.alloc(92)])
})

test('a lock released between the busy probe and the re-read does not fail the probe', t => {
  const f = fixture(t, {
    testEnv: { AGENT_BOARD_TEST_PID: String(process.pid) },
    testSource: `
      import testFs from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      let isFirstProbe = true
      globalThis.agentBoardDoctorTest = (stage, file) => {
        if (stage !== 'probe' || !isFirstProbe) return
        isFirstProbe = false
        testFs.writeFileSync(file, ${JSON.stringify(owner(process.pid))})
        const lstat = testFs.lstatSync
        testFs.lstatSync = (path, ...args) => {
          if (path === file) {
            testFs.lstatSync = lstat
            syncBuiltinESMExports()
            testFs.unlinkSync(file)
          }
          return lstat(path, ...args)
        }
        syncBuiltinESMExports()
      }
    `,
  })
  expired(f.lock, Buffer.alloc(92))
  const result = f.doctor('--fix', '--json')
  assert.equal(JSON.parse(result.stdout).probe.status, 'passed')
  fixJson(result, 0)
  assert.equal(existsSync(f.lock), false)
})

test("a dead owner's lock found by the probe fails it", t => {
  const deadOwner = owner(2 ** 31 - 1)
  const f = fixFixture(t, `if (stage === 'probe') testWrite(file, ${JSON.stringify(deadOwner)})`)
  expired(f.lock, Buffer.alloc(92))
  const result = f.doctor('--fix', '--json')
  const probe = JSON.parse(result.stdout).probe
  assert.equal(probe.status, 'failed')
  assert.equal(probe.code, 'PROBE_FAILED')
  fixJson(result, 1)
})

// A writer creates the shared lock and then fills it in, so for a few system calls the file is there and empty (#2673). The doctor
// under test reads it in just that moment once: its first read of a file with no owner is given back, and then the owner is written.
const fillsLockAfterRead = `
  import testFs from 'node:fs'
  import { syncBuiltinESMExports as testSync } from 'node:module'
  const testRead = testFs.readFileSync
  testFs.readFileSync = (file, ...rest) => {
    const text = testRead(file, ...rest)
    if (text === '' && file === globalThis.AGENT_BOARD.path + '.agent-board-lock') testFs.writeFileSync(file, ${JSON.stringify(owner(process.pid))})
    return text
  }
  testSync()
`

test('doctor that reads the shared lock before its writer has filled it in reads it again and calls it in use (#2673)', t => {
  const f = fixture(t, { testSource: fillsLockAfterRead })
  writeFileSync(f.lock, '')
  const lock = readChecks(f.doctor('--json'), 0).find(check => check.check === 'lock')
  assert.deepEqual([lock.status, lock.code, lock.owner], ['ok', undefined, 'alive'])
})

test("--fix that meets another program's new lock before it is filled in says in use and exits 0 (#2673)", t => {
  // Between this doctor's plan and its move another one moved the dead lock aside and took the lock for its own write probe.
  const f = fixFixture(t, "if (stage === 'before-move') { testUnlink(file); testWrite(file, '') }", true, fillsLockAfterRead)
  expired(f.lock, Buffer.alloc(92))
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.deepEqual(result.repairs.planned.map(item => item.code), ['LOCK_STUCK'])
  assert.deepEqual(result.repairs.results.map(item => item.status), ['inUse'])
  assert.deepEqual([result.probe.status, asides(f.lock)], ['notRun', []])
  assert.equal(readFileSync(f.lock, 'utf8'), owner(process.pid))
})

test('two --fix runs at once leave one aside file and both exit 0', { timeout: 15_000 }, async t => {
  const f = fixFixture(t, `if (stage === 'planned') return new Promise(resolve => {
    process.once('message', resolve)
    process.send('planned')
  })`)
  expired(f.lock, Buffer.alloc(92))
  const children = []
  const started = []
  const start = () => new Promise((resolve, reject) => {
    const child = fork(f.script, ['--doctor', '--fix', '--json'], { cwd: f.home, env: f.env, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'], timeout: 8000 })
    started.push(child)
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', data => { stdout += data })
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
    child.on('error', reject)
    child.on('close', status => resolve({ status, stdout, stderr }))
    child.once('message', message => {
      if (message !== 'planned') return reject(new Error('doctor did not reach the planned repair'))
      children.push(child)
      if (children.length === 2) for (const pending of children) pending.send('continue')
    })
  })
  try {
    const results = (await Promise.all([start(), start()])).map(result => fixJson(result, 0))
    assert.deepEqual(results.map(result => result.repairs.planned.length), [1, 1])
    assert.ok(results.some(result => result.repairs.results[0].status === 'moved'))
    assert.ok(results.some(result => ['gone', 'inUse'].includes(result.repairs.results[0].status)))
    assert.deepEqual(results.map(result => result.probe.status).sort(), ['notRun', 'passed'])
    assert.deepEqual(asideBytes(f.lock), [Buffer.alloc(92)])
  } finally {
    await Promise.all(started.filter(child => child.exitCode === null && child.signalCode === null).map(child => {
      const exited = once(child, 'exit')
      child.kill()
      return exited
    }))
  }
})

test('--fix never overwrites an aside file that already exists', t => {
  const f = fixFixture(t, `if (stage === 'planned') {
    testWrite(lock + '.doctor-' + file + '.aside', 'previous contents')
    testWrite(lock + '.doctor-' + file + '-2.aside', 'other previous contents')
  }`)
  expired(f.lock, Buffer.alloc(92))
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.match(result.repairs.results[0].aside, /-3\.aside$/)
  assert.deepEqual(asideBytes(f.lock, 3), [Buffer.from('other previous contents'), Buffer.alloc(92), Buffer.from('previous contents')])
})

test('an aside file is not a crash leftover', t => {
  const f = fixture(t)
  const file = join(f.data, 'progress-window.json.tmp-crash.doctor-20261204T120000000Z.aside')
  expired(file, 'prior repair')
  const before = snapshot(f.home)
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.ok(result.checks.every(check => check.code !== 'TEMP_LEFTOVER'))
  assert.deepEqual(result.repairs.planned, [])
  assert.deepEqual(snapshot(f.home), before)
})

test('a failed move leaves the lock in place and exits 1', t => {
  const f = fixFixture(t, "if (stage === 'move') deny()")
  expired(f.lock, Buffer.alloc(92))
  const result = f.doctor('--fix')
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stdout, /Move failed — progress\.md\.agent-board-lock — Permission denied/)
  assert.equal(existsSync(f.lock + '.recover'), false)
  assert.deepEqual(asides(f.lock), [])
  assert.deepEqual(readFileSync(f.lock), Buffer.alloc(92))
  assert.doesNotMatch(result.stdout, /Write probe/)
  const untrusted = fixFixture(t, "if (stage === 'move') deny()", false)
  expired(untrusted.lock, Buffer.alloc(92))
  assert.equal(fixJson(untrusted.doctor('--fix', '--json'), 0).probe.status, 'passed')
})

test('one failed move does not stop the other repairs', t => {
  const f = fixFixture(t, "if (stage === 'move' && file === lock) deny()")
  const temp = join(f.data, `progress.md.${DEAD_PID}.aaa.board-tmp`)
  expired(f.lock, Buffer.alloc(92))
  expired(temp, 'old temporary bytes')
  const result = fixJson(f.doctor('--fix', '--json'), 1)
  assert.deepEqual(result.repairs.results.map(entry => [entry.code, entry.status]), [['LOCK_STUCK', 'failed'], ['TEMP_LEFTOVER', 'moved']])
  assert.deepEqual(readFileSync(f.lock), Buffer.alloc(92))
  assert.deepEqual(asideBytes(temp), [Buffer.from('old temporary bytes')])
})

test('a failed stuck lock move reports the skipped probe in each language', async t => {
  const tables = await loadSources('../hooks/strings-en.ts', '../hooks/i18n.ts', '../hooks/strings-zh-cn.ts')
  for (const [lang, strings] of [['en', tables[0].EN], ['zh-TW', tables[1].ZH_TW], ['zh-CN', tables[2].ZH_CN]]) {
    const f = fixFixture(t, "if (stage === 'move' && file === lock) deny()")
    expired(f.lock, Buffer.alloc(92))
    expired(join(f.data, `hook-errors.log.${DEAD_PID}.tmp`), 'old')
    const result = f.doctor('--fix', '--lang', lang)
    assert.equal(result.status, 1, result.stderr)
    assert.ok(result.stdout.includes(strings.doctor.repair.probe.stuck))
    assert.ok(!result.stdout.includes(strings.doctor.repair.probe.inUse))
  }
})

test('a failed write probe after a move is named and exits 1', t => {
  const f = fixFixture(t, "if (stage === 'probe-write') deny()")
  expired(f.lock, Buffer.alloc(92))
  const result = f.doctor('--fix')
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stdout, /PROBE_FAILED — Write probe failed — Permission denied/)
  assert.deepEqual(asideBytes(f.lock), [Buffer.alloc(92)])
  assert.equal(existsSync(f.lock), false)
  assert.ok(readdirSync(f.data).every(name => !name.endsWith('.board-tmp')))
})

test('the write probe leaves progress.md byte-identical', t => {
  const f = fixture(t)
  const bytes = Buffer.from('\ufeff## synthetic\r\n\r\n### Keep spacing  \r\n')
  writeFileSync(f.progress, bytes)
  expired(f.lock, Buffer.alloc(92))
  assert.equal(fixJson(f.doctor('--fix', '--json'), 0).probe.status, 'passed')
  assert.deepEqual(readFileSync(f.progress), bytes)
  assert.ok(readdirSync(f.data).every(name => !name.endsWith('.board-tmp')))
})

test('a crashed recovery gate whose owner is dead is named and moved aside by --fix', t => {
  const f = fixture(t)
  const gate = f.lock + '.recover'
  const bytes = Buffer.from(owner(2 ** 31 - 1))
  writeFileSync(gate, bytes)
  expired(f.lock, Buffer.alloc(92))
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.ok(result.repairs.results.some(entry => entry.code === 'RECOVERY_GATE_STUCK' && entry.status === 'moved'))
  assert.deepEqual(asideBytes(gate), [bytes])
  assert.deepEqual(asideBytes(f.lock), [Buffer.alloc(92)])
  assert.equal(result.probe.status, 'passed')
})

// #2256: a writer clears an abandoned gate itself, so doctor and a writer can meet at the same gate.
test('--fix and a writer that meet at an abandoned recovery gate: the writer clears it before the move, and leaves it alone during the move (#2256)', t => {
  const meetAt = stage => {
    const f = fixFixture(t, `if (stage === '${stage}' && file === lock + '.recover') {
      process.getBuiltinModule('node:child_process').spawnSync(process.execPath, [file + '.writer.mjs', lock], { windowsHide: true })
    }`)
    const gate = f.lock + '.recover'
    writeFileSync(gate + '.writer.mjs', `
      import { writeFileSync } from 'node:fs'
      import { withLocalLock } from ${JSON.stringify(new URL('../scripts/local-lock.ts', import.meta.url).href)}
      let said = 'wrote'
      try { withLocalLock(process.argv[2], () => undefined, { waitMs: 50 }) } catch (error) { said = error.message }
      writeFileSync(process.argv[1] + '.said', said)
    `)
    expired(gate, owner(DEAD_PID))
    expired(f.lock, owner(DEAD_PID))
    const { repairs } = fixJson(f.doctor('--fix', '--json'), 0)
    const statuses = repairs.results.map(entry => `${entry.code} ${entry.status}`).sort()
    return { said: readFileSync(gate + '.writer.mjs.said', 'utf8'), statuses, moved: [asides(gate).length, asides(f.lock).length], left: [gate, f.lock].filter(existsSync) }
  }
  assert.deepEqual(meetAt('before-move'), { said: 'wrote', statuses: ['LOCK_STUCK gone', 'RECOVERY_GATE_STUCK gone'], moved: [0, 0], left: [] })
  assert.deepEqual(meetAt('move'), { said: 'LOCK_BUSY', statuses: ['LOCK_STUCK moved', 'RECOVERY_GATE_STUCK moved'], moved: [1, 1], left: [] })
})

// A writer never clears a half-written guard (its owner may only be slow), so doctor must still get past an old one (#2256).
test('--fix moves an abandoned recovery gate although a crash left the guard for that move half written (#2256)', t => {
  const f = fixture(t)
  const gate = f.lock + '.recover'
  const guard = join(dirname(gate), `.${basename(gate)}.doctor-lock`)
  for (const [file, text] of [[gate, owner(DEAD_PID)], [f.lock, owner(DEAD_PID)], [guard, '']]) expired(file, text)
  const { repairs } = fixJson(f.doctor('--fix', '--json'), 0)
  assert.deepEqual(repairs.results.map(entry => `${entry.code} ${entry.status}`).sort(), ['LOCK_STUCK moved', 'RECOVERY_GATE_STUCK moved'])
  assert.deepEqual([gate, f.lock, guard].filter(existsSync), [])
})

// The process that holds the guard runs: its start time reads wrong, as after a clock change, or it belongs to someone else (#2256).
test('--fix does not take the guard of a recovery gate from a process that still runs (#2256)', t => {
  const refused = `{ const kill = process.kill.bind(process)
    process.kill = (pid, signal) => { if (pid === ${process.pid}) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); return kill(pid, signal) } }`
  for (const testSource of ['', refused]) {
    const f = fixture(t, { timeout: 15_000, testSource })
    const gate = f.lock + '.recover'
    const guard = join(dirname(gate), `.${basename(gate)}.doctor-lock`)
    const held = JSON.stringify({ version: 1, pid: process.pid, started: 1, token })
    for (const [file, text] of [[gate, owner(DEAD_PID)], [f.lock, owner(DEAD_PID)], [guard, held]]) expired(file, text)
    const { repairs } = fixJson(f.doctor('--fix', '--json'), 1)
    assert.equal(repairs.results.find(entry => entry.code === 'RECOVERY_GATE_STUCK')?.status, 'failed')
    assert.deepEqual([gate, f.lock, guard].map(file => readFileSync(file, 'utf8')), [owner(DEAD_PID), owner(DEAD_PID), held])
  }
})

test('--fix leaves a recovery gate whose owner is alive', t => {
  const f = fixture(t)
  expired(f.lock + '.recover', owner(process.pid))
  const before = snapshot(f.home)
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.ok(result.checks.some(check => check.check === 'gate' && check.owner === 'alive'))
  assert.deepEqual(result.repairs.planned, [])
  assert.deepEqual(snapshot(f.home), before)
})

test('--fix moves an unreadable recovery gate older than the stale time', t => {
  const f = fixture(t)
  const gate = f.lock + '.recover'
  writeFileSync(gate, Buffer.alloc(92))
  assert.deepEqual(fixJson(f.doctor('--fix', '--json'), 0).repairs.planned, [])
  expired(gate, Buffer.alloc(92))
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.ok(result.repairs.results.some(entry => entry.code === 'RECOVERY_GATE_STUCK' && entry.status === 'moved'))
  assert.deepEqual(asideBytes(gate), [Buffer.alloc(92)])
})

// #2625: the question files have their own lock and recovery gate, and their proofs can be torn. Doctor looks at both.
const GATE_NAME = 'progress-questions.json.agent-board-lock.recover'
const questionGate = f => join(f.data, GATE_NAME)
const plannedGates = result => result.repairs.planned.filter(entry => entry.file.startsWith(GATE_NAME))
const proofHash = 'ab'.repeat(32)
const proofText = (kind, hash = proofHash) => `${JSON.stringify({ version: 1, kind, hash })}\n`
const proofFileOf = (f, kind = 'retired', hash = proofHash) => join(f.data, `progress-questions-${kind}-${hash}.json`)
const proofNames = f => readdirSync(f.data).filter(name => /^progress-questions-(?:retired|consumed)-[a-f0-9]{64}\.json$/.test(name))

test('an abandoned question gate whose owner is dead is named and moved aside by --fix (#2625)', t => {
  const f = fixture(t)
  const gate = questionGate(f)
  const bytes = Buffer.from(owner(DEAD_PID))
  expired(gate, bytes)
  const found = readChecks(f.doctor('--json'), 1)
  assert.ok(found.some(check => check.status === 'finding'), 'doctor names the abandoned question gate')
  assert.deepEqual(readFileSync(gate), bytes)
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.equal(plannedGates(result).length, 1)
  assert.ok(result.repairs.results.some(entry => entry.file.startsWith(GATE_NAME) && entry.status === 'moved'))
  assert.deepEqual(asideBytes(gate), [bytes])
  assert.equal(existsSync(gate), false)
})

// The finding says which lock's gate it is: the JSON names the scope and the words are the question files', not the
// shared lock's, in each language (#2625).
test('a question gate is named as the question files gate and a shared lock gate as the shared lock gate, in each language (#2625)', async t => {
  const tables = await loadSources('../hooks/strings-en.ts', '../hooks/i18n.ts', '../hooks/strings-zh-cn.ts')
  for (const [lang, strings] of [['en', tables[0].EN], ['zh-TW', tables[1].ZH_TW], ['zh-CN', tables[2].ZH_CN]]) {
    const f = fixture(t)
    expired(questionGate(f), owner(DEAD_PID))
    expired(f.lock + '.recover', owner(DEAD_PID))
    const json = f.doctor('--json', '--lang', lang)
    assert.equal(json.status, 1, json.stderr)
    const gates = JSON.parse(json.stdout).checks.filter(check => check.check === 'gate' && check.status === 'finding')
    assert.deepEqual(gates.map(check => check.scope).sort(), ['questions', 'shared'], `${lang}: each gate finding carries its scope`)
    const asked = gates.find(check => check.scope === 'questions')
    assert.deepEqual([asked.breaks, asked.fix], strings.doctor.questionGate, `${lang}: the question gate has its own cause and fix`)
    assert.notDeepEqual(strings.doctor.questionGate, strings.doctor.gate)
    const plain = f.doctor('--lang', lang)
    assert.equal(typeof strings.doctor.plain.gate, 'function', `${lang}: the plain gate line is chosen by scope`)
    assert.ok(plain.stdout.includes(strings.doctor.plain.gate('questions')), `${lang}: the plain output says the question files gate`)
    assert.ok(plain.stdout.includes(strings.doctor.plain.gate('shared')), `${lang}: the plain output says the shared lock gate`)
    assert.notEqual(strings.doctor.plain.gate('questions'), strings.doctor.plain.gate('shared'))
  }
})

test('--fix moves an unreadable question gate older than the stale time (#2625)', t => {
  const f = fixture(t)
  const gate = questionGate(f)
  expired(gate, Buffer.alloc(92))
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.equal(plannedGates(result).length, 1)
  assert.ok(result.repairs.results.some(entry => entry.file.startsWith(GATE_NAME) && entry.status === 'moved'))
  assert.deepEqual(asideBytes(gate), [Buffer.alloc(92)])
  assert.equal(existsSync(gate), false)
})

test('--fix leaves an unreadable question gate younger than the stale time and one whose owner is alive (#2625, guard)', t => {
  const f = fixture(t)
  const gate = questionGate(f)
  writeFileSync(gate, Buffer.alloc(92))
  const young = snapshot(f.home)
  assert.deepEqual(fixJson(f.doctor('--fix', '--json'), 0).repairs.planned, [])
  assert.deepEqual(snapshot(f.home), young)
  expired(gate, owner(process.pid))
  const alive = snapshot(f.home)
  assert.deepEqual(fixJson(f.doctor('--fix', '--json'), 0).repairs.planned, [])
  assert.deepEqual(snapshot(f.home), alive)
})

// Stage `move` is inside the move's guard, after its first recheck and before its second: only a recheck that runs
// there sees the live owner. A marker proves the hook ran, so a repair that never reached the move cannot pass.
test('--fix leaves a question gate that a live process took after it was diagnosed (#2625)', t => {
  const f = fixFixture(t, `if (stage === 'move' && String(file).endsWith(${JSON.stringify(GATE_NAME)})) { testWrite(file, liveOwner); testWrite(file + '.hook-ran', '') }`)
  const gate = questionGate(f)
  expired(gate, owner(DEAD_PID))
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.equal(existsSync(gate + '.hook-ran'), true, 'the live process took the path inside the move')
  assert.equal(plannedGates(result).length, 1)
  assert.deepEqual(result.repairs.results.filter(entry => entry.file.startsWith(GATE_NAME)).map(entry => entry.status), ['inUse'])
  assert.equal(readFileSync(gate, 'utf8'), owner(process.pid))
  assert.deepEqual(asides(gate), [])
})

test('two --fix runs move an abandoned question gate aside once (#2625)', { timeout: 15_000 }, async t => {
  const f = fixFixture(t, `if (stage === 'planned') return new Promise(resolve => {
    process.once('message', resolve)
    process.send('planned')
  })`)
  const gate = questionGate(f)
  const bytes = Buffer.from(owner(DEAD_PID))
  expired(gate, bytes)
  const children = []
  const started = []
  const start = () => new Promise((resolve, reject) => {
    const child = fork(f.script, ['--doctor', '--fix', '--json'], { cwd: f.home, env: f.env, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'], timeout: 8000 })
    started.push(child)
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', data => { stdout += data })
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
    child.on('error', reject)
    child.on('close', status => resolve({ status, stdout, stderr }))
    child.once('message', message => {
      if (message !== 'planned') return reject(new Error('doctor did not reach the planned repair'))
      children.push(child)
      if (children.length === 2) for (const pending of children) pending.send('continue')
    })
  })
  try {
    const results = (await Promise.all([start(), start()])).map(result => fixJson(result, 0))
    assert.deepEqual(results.map(result => plannedGates(result).length), [1, 1])
    const gateStatuses = results.map(result => result.repairs.results.find(entry => entry.file.startsWith(GATE_NAME))?.status)
    assert.deepEqual([...gateStatuses].sort(), ['gone', 'moved'], `one run moves the gate and the other finds it gone: ${gateStatuses}`)
    assert.deepEqual(asideBytes(gate), [bytes])
  } finally {
    await Promise.all(started.filter(child => child.exitCode === null && child.signalCode === null).map(child => {
      const exited = once(child, 'exit')
      child.kill()
      return exited
    }))
  }
})

// #2648: a progress file whose stem holds `.tmp` names its proofs and ledger `<stem>-questions-...`, which read as a temporary
// file's `.tmp-`. Only the part of a name after the stem says whether it is a leftover.
test('a question proof of a progress file named with .tmp is not taken for a temporary leftover (#2648)', t => {
  const f = fixture(t, { name: 'board.tmp.md' })
  const proof = join(f.data, `board.tmp-questions-retired-${proofHash}.json`)
  expired(proof, proofText('retired'))
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.ok(result.checks.every(check => check.code !== 'TEMP_LEFTOVER'), JSON.stringify(result.checks.filter(check => check.code === 'TEMP_LEFTOVER')))
  assert.deepEqual(result.repairs.planned, [])
  assert.equal(readFileSync(proof, 'utf8'), proofText('retired'), 'the proof stays where the question reads it')
  assert.deepEqual(asides(proof), [])
})

test('the question ledger of a progress file named with .tmp is not taken for a temporary leftover, and a crashed write beside it still is (#2648)', t => {
  const f = fixture(t, { name: 'board.tmp.md' })
  writeFileSync(f.progress, `## Synthetic\n<!-- auto session=a1b2c3d4 agent=codex state=waiting updated=${new Date(Date.now() - 3600000).toISOString()} -->\n### Ship the draft\n- [?] Publish the draft, OK?\n<!-- /auto session=a1b2c3d4 -->\n`)
  const seeded = f.cli(['--keys', ''])
  assert.equal(seeded.status, 0, seeded.stderr)
  const ledger = join(f.data, 'board.tmp-questions.json')
  const kept = readFileSync(ledger)
  assert.ok(JSON.parse(kept.toString('utf8')).records.some(record => record.words === 'Publish the draft, OK?'), 'the board wrote the question to its ledger')
  utimesSync(ledger, old, old)
  // The form the board's own ledger write uses (board-cli.ts): `<ledger>.<pid>.<time>.board-tmp`.
  const leftover = join(f.data, `board.tmp-questions.json.${DEAD_PID}.${(Date.now() - 3600000).toString(36)}.board-tmp`)
  expired(leftover, '{"version":1')
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.deepEqual(result.repairs.results.map(entry => [entry.code, entry.status]), [['TEMP_LEFTOVER', 'moved']])
  assert.deepEqual(readFileSync(ledger), kept, 'the ledger stays as the board wrote it')
  assert.deepEqual(asides(ledger), [])
  assert.equal(existsSync(leftover), false)
})

// Two boards in one folder: `progress.md` and `progress.tmp.md`. The second board's files start with `progress.tmp-`,
// so a `.tmp-` anywhere after the first board's stem must not make them leftovers; only a temporary write's ending does.
test('doctor --fix for progress.md leaves the ledger, proofs and other files of a progress.tmp.md beside it alone (#2648)', t => {
  const f = fixture(t)
  const names = ['progress.tmp.md', 'progress.tmp-questions.json', `progress.tmp-questions-retired-${proofHash}.json`, `progress.tmp-questions-source-${proofHash}.json`,
    'progress.tmp-answered.json', 'progress.tmp-seen.json', 'progress.tmp-settings.json', 'progress.tmp-window.json', 'progress.tmp-archived-sessions.json',
    'progress.tmp-archive-2026-11.md', `progress.tmp-questions.json.torn-${Date.now() - 3600000}-${DEAD_PID}`]
  for (const name of names) expired(join(f.data, name), `synthetic ${name}\n`)
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.ok(result.checks.every(check => check.code !== 'TEMP_LEFTOVER'), JSON.stringify(result.checks.filter(check => check.code === 'TEMP_LEFTOVER')))
  assert.deepEqual(result.repairs.planned, [])
  for (const name of names) {
    assert.equal(readFileSync(join(f.data, name), 'utf8'), `synthetic ${name}\n`, `${name} stays where its board reads it`)
    assert.deepEqual(asides(join(f.data, name)), [], name)
  }
})

// A temporary write is named after the file it was writing, so doctor knows one only as one of this board's own file
// names followed by the exact tail its writer adds; a pattern on the name lets another board's files through (#2648).
const TEMP_UUID = '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0'
const TEMP_HEX = '0123456789abcdef'
const tempTime = () => (Date.now() - 3600000).toString(36)
const keptAside = (f, names) => {
  for (const name of names) {
    assert.equal(readFileSync(join(f.data, name), 'utf8'), `synthetic ${name}\n`, `${name} stays where its board reads it`)
    assert.deepEqual(asides(join(f.data, name)), [], name)
  }
}

test('doctor --fix moves every temporary write a board makes, named after the file it was writing, and keeps the files themselves (#2648)', t => {
  const f = fixture(t)
  const time = tempTime()
  const shared = owner => `${owner}.${DEAD_PID}.${time}.board-tmp`
  const temps = [
    shared('progress.md'), `progress.md.${DEAD_PID}.${TEMP_UUID}.tmp`, `progress.md.${TEMP_UUID}.board-tmp`,
    shared('progress-questions.json'), `progress-questions.json.tmp-${TEMP_UUID}-3`,
    `progress-questions-proof.${DEAD_PID}-${TEMP_UUID}.tmp`, `progress-window.json.${DEAD_PID}-${TEMP_UUID}.tmp`, `progress-settings.json.${DEAD_PID}.${time}.tmp`,
    shared('progress-archive.pending'), `progress-archive.pending.${DEAD_PID}.${TEMP_HEX}.board-tmp`, `progress-archive.pending.${TEMP_HEX}.tmp`,
    shared('progress-journal-2026-12.md'), `progress-journal-2026-12-2.md.${DEAD_PID}.${TEMP_UUID}.tmp`, shared('progress-archive-2026-11.md'),
    shared('progress-archive-2026-11-2.md'), shared('progress-seen.json'), shared('progress-answered.json'), shared('progress-archived-sessions.json'),
    shared('progress-run-cursor.txt'), `progress-page-state-done-${'c'.repeat(64)}.json.tmp-${TEMP_UUID}-0`,
    // The connector's writes beside the board (connect-transaction.ts): fixed names whatever the board is called.
    `progress-report.ps1.${DEAD_PID}.${TEMP_HEX}.tmp`, `progress-report.sh.${DEAD_PID}.${TEMP_HEX}.tmp`, `progress-hook.mjs.${DEAD_PID}.${TEMP_HEX}.tmp`,
  ]
  const own = [`progress-questions-retired-${proofHash}.json`, 'progress-seen.json', 'progress-window.json', 'progress-archived-sessions.json',
    'progress-archive-2026-11.md', 'progress-journal-2026-12.md', 'progress-run-cursor.txt', `progress-questions.json.torn-${Date.now() - 3600000}-${DEAD_PID}`,
    'progress-report.ps1', 'progress-report.sh', 'progress-hook.mjs', 'progress-page-state.json', `progress-page-state-done-${'d'.repeat(64)}.json`]
  for (const name of temps) expired(join(f.data, name), 'synthetic crashed write')
  for (const name of own) expired(join(f.data, name), name.includes('-retired-') ? proofText('retired') : `synthetic ${name}\n`)
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.deepEqual(result.repairs.results.map(entry => [entry.code, entry.status]), temps.map(() => ['TEMP_LEFTOVER', 'moved']))
  for (const name of temps) assert.equal(existsSync(join(f.data, name)), false, `${name} is moved aside`)
  assert.equal(readFileSync(join(f.data, own[0]), 'utf8'), proofText('retired'))
  keptAside(f, own.slice(1))
})

test('doctor --fix for progress.md moves nothing of boards beside it named progress.tmp, progress.tmp-sprint-1 or progress.tmp-december.board-tmp, nor a crashed write of a progress.tmp.md (#2648)', t => {
  const f = fixture(t)
  const time = tempTime()
  const names = ['progress.tmp', 'progress.tmp-sprint-1', 'progress.tmp-december.board-tmp', 'progress.tmp-journal-2026-12.md', 'progress.tmp.md.agent-board-lock',
    'progress.tmp-archive.pending', 'progress.tmp-run-cursor.txt', `progress.tmp-questions.json.${DEAD_PID}.${time}.board-tmp`, `progress.tmp.md.${DEAD_PID}.${TEMP_UUID}.tmp`,
    'progress-questions.json.tmp-a', 'progress-questions.json.tmp-a-questions.json', `progress-questions.json.tmp-a-questions.json.torn-${Date.now() - 3600000}-${DEAD_PID}`]
  for (const name of names) expired(join(f.data, name), `synthetic ${name}\n`)
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.ok(result.checks.every(check => check.code !== 'TEMP_LEFTOVER'), JSON.stringify(result.checks.filter(check => check.code === 'TEMP_LEFTOVER')))
  assert.deepEqual(result.repairs.planned, [])
  keptAside(f, names)
})

test('doctor --fix for a progress file named progress, with no extension, moves its own crashed write and nothing of progress.tmp, progress.tmp-sprint-1, progress.123.tmp or progress.md beside it (#2648)', t => {
  const f = fixture(t, { name: 'progress' })
  const names = ['progress.tmp', 'progress.tmp-sprint-1', 'progress.123.tmp', 'progress.md']
  for (const name of names) expired(join(f.data, name), `synthetic ${name}\n`)
  const crashed = join(f.data, `progress.${DEAD_PID}.${TEMP_UUID}.tmp`)
  expired(crashed, 'synthetic crashed write')
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.deepEqual(result.repairs.results.map(entry => [entry.code, entry.status]), [['TEMP_LEFTOVER', 'moved']])
  assert.equal(existsSync(crashed), false)
  keptAside(f, names)
})

test('doctor --fix for board.md moves old temporary writes of the folder\'s files that every board names the same: the page-state receipt, progress-report and progress-hook.mjs (#2648)', t => {
  const f = fixture(t, { name: 'board.md' })
  const temps = [`progress-page-state-done-${'c'.repeat(64)}.json.tmp-${TEMP_UUID}-0`, `progress-report.ps1.${DEAD_PID}.${TEMP_HEX}.tmp`,
    `progress-report.sh.${DEAD_PID}.${TEMP_HEX}.tmp`, `progress-hook.mjs.${DEAD_PID}.${TEMP_HEX}.tmp`]
  for (const name of temps) expired(join(f.data, name), 'synthetic crashed write')
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.deepEqual(result.repairs.results.map(entry => [entry.code, entry.status]), temps.map(() => ['TEMP_LEFTOVER', 'moved']))
  for (const name of temps) assert.equal(existsSync(join(f.data, name)), false, `${name} is moved aside`)
})

// The remote merge script writes `.progress-` and 8 random characters `.tmp` in the board's folder, whatever the board is
// called (remote-reporter/merge.py), so it is the folder's leftover beside a board of any name.
test('doctor --fix moves an old temporary write of the remote merge script, .progress- and eight characters .tmp, beside a board of any name (#2648)', t => {
  for (const name of ['.progress.md', 'progress.md', 'board.md']) {
    const f = fixture(t, { name })
    const crashed = join(f.data, '.progress-abc12_xy.tmp')
    expired(crashed, 'synthetic crashed write')
    const result = fixJson(f.doctor('--fix', '--json'), 0)
    assert.deepEqual(result.repairs.results.map(entry => [entry.code, entry.status]), [['TEMP_LEFTOVER', 'moved']], name)
    assert.equal(existsSync(crashed), false, name)
  }
})

test('doctor --fix for progress.md moves no file that only looks like a temporary write of a folder file: .progress-abc.tmp, .progress-abc12_xy.tmp.bak, progress-report.sh.tmp, progress-hook.mjs.123.tmp (#2648)', t => {
  const f = fixture(t)
  const names = ['.progress-abc.tmp', '.progress-abc12_xy.tmp.bak', 'progress-report.sh.tmp', 'progress-hook.mjs.123.tmp']
  for (const name of names) expired(join(f.data, name), `synthetic ${name}\n`)
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.ok(result.checks.every(check => check.code !== 'TEMP_LEFTOVER'), JSON.stringify(result.checks.filter(check => check.code === 'TEMP_LEFTOVER')))
  assert.deepEqual(result.repairs.planned, [])
  keptAside(f, names)
})

// A folder file has a fixed name, so the progress file, whose name the person picks, may be spelled like a temporary write of
// one. The progress file is never a leftover; its own crashed write still is.
test('doctor --fix never moves the progress file itself when its name reads like a temporary write of a folder file, and still moves its own crashed write (#2648)', t => {
  for (const name of [`progress-page-state-done-${'c'.repeat(64)}.json.tmp-${TEMP_UUID}-0`, `progress-report.sh.${DEAD_PID}.${TEMP_HEX}.tmp`,
    `progress-hook.mjs.${DEAD_PID}.${TEMP_HEX}.tmp`, '.progress-abc12_xy.tmp']) {
    const f = fixture(t, { name })
    utimesSync(f.progress, old, old)
    const crashed = `${f.progress}.${DEAD_PID}.${TEMP_UUID}.tmp`
    expired(crashed, 'synthetic crashed write')
    const result = fixJson(f.doctor('--fix', '--json'), 0)
    assert.deepEqual(result.repairs.results.map(entry => [entry.code, entry.status]), [['TEMP_LEFTOVER', 'moved']], name)
    assert.equal(existsSync(crashed), false, name)
    assert.equal(readFileSync(f.progress, 'utf8'), '## synthetic\n', name)
    assert.deepEqual(asides(f.progress), [], name)
  }
})

test('a torn question proof is named and repaired by --fix (#2625)', t => {
  const f = fixture(t)
  const proof = proofFileOf(f)
  const torn = Buffer.from('{"version":1,"kind":"retir')
  expired(proof, torn)
  const found = f.doctor('--json')
  assert.equal(found.status, 1, found.stderr)
  assert.ok(JSON.parse(found.stdout).checks.some(check => check.status === 'finding'), 'doctor names the torn proof')
  assert.ok(found.stdout.includes('progress-questions-retired-'), 'the finding names the proof file')
  assert.doesNotMatch(found.stdout, /[a-f0-9]{64}/, 'the file name is redacted')
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  const entry = result.repairs.results.find(one => one.file.startsWith('progress-questions-retired-'))
  assert.equal(entry?.status, 'moved', JSON.stringify(entry))
  assert.doesNotMatch(JSON.stringify(result), /[a-f0-9]{64}/)
  // The proof says what its name says, so the repair keeps the damaged copy and leaves the proof whole.
  assert.equal(readFileSync(proof, 'utf8'), proofText('retired'), 'the proof is whole')
  assert.deepEqual(asideBytes(proof), [torn], 'the aside holds the torn bytes')
  assert.deepEqual(readdirSync(f.data).filter(name => name.endsWith('.tmp')), [])
})

// An answered question whose retirement proof was cut short: if the repair left no proof, the same words asked again would
// read as the old answer and --tidy would archive the block that asks them.
test('--fix leaves a torn retirement proof whole, so --tidy keeps the block that asks the same words again (#2625)', t => {
  const f = fixture(t)
  const sha = text => createHash('sha256').update(text).digest('hex')
  const at = Date.now()
  writeFileSync(f.progress, `## Synthetic\n<!-- auto session=a1b2c321 agent=codex state=ended updated=${new Date(at - 100 * 3600000).toISOString()} -->\n### Old plan\n- [x] Draft\n- [?] Publish Old plan, OK?\n<!-- /auto session=a1b2c321 -->\n`)
  const board = readFileSync(f.progress, 'utf8')
  const seeded = f.cli(['--keys', ''])
  assert.equal(seeded.status, 0, seeded.stderr)
  const ledgerPath = join(f.data, 'progress-questions.json')
  const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'))
  const old = ledger.records.find(record => record.words === 'Publish Old plan, OK?')
  assert.ok(old)
  const answered = { ...old, isUnresolved: false, isWaiting: false, isPresent: false, resolvedAt: Date.now() - 200 * 3600000 }
  const receipt = `${JSON.stringify({ version: 1, disposition: 'resolved', record: answered })}\n`
  writeFileSync(ledgerPath, `${JSON.stringify({ ...ledger, records: ledger.records.map(record => record.id === old.id ? answered : record) }, null, 2)}\n`)
  for (const name of readdirSync(f.data).filter(one => one.startsWith('progress-questions-source-'))) unlinkSync(join(f.data, name))
  writeFileSync(join(f.data, `progress-questions-source-${sha(receipt)}.json`), receipt)
  const hash = sha(old.id)
  const proof = join(f.data, `progress-questions-retired-${hash}.json`)
  const torn = Buffer.from('{"version":1,"kind":"retir')
  expired(proof, torn)
  const fixed = fixJson(f.doctor('--fix', '--json'), 0)
  assert.equal(fixed.repairs.results.find(one => one.file.startsWith('progress-questions-retired-'))?.status, 'moved')
  assert.equal(readFileSync(proof, 'utf8'), proofText('retired', hash), 'the retirement proof is whole')
  const tidy = f.cli(['--tidy'])
  assert.equal(tidy.status, 0, tidy.stderr)
  assert.equal(readFileSync(f.progress, 'utf8'), board, 'the block that asks again stays')
  assert.deepEqual(readdirSync(f.data).filter(name => name.startsWith('progress-archive-')), [])
})

test('--fix moves an old proof temp file whose writer is gone aside, and leaves one whose writer is alive (#2625, guard)', t => {
  const f = fixture(t)
  const dead = join(f.data, `progress-questions-proof.${DEAD_PID}-00000000-0000-4000-8000-000000000000.tmp`)
  const live = join(f.data, `progress-questions-proof.${process.pid}-00000000-0000-4000-8000-000000000001.tmp`)
  expired(dead, 'cut short')
  expired(live, 'writer alive')
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.deepEqual(result.repairs.results.map(entry => entry.status).sort(), ['inUse', 'moved'])
  assert.deepEqual(asideBytes(dead), [Buffer.from('cut short')])
  assert.equal(readFileSync(live, 'utf8'), 'writer alive')
})

test('--fix leaves a valid question proof alone (#2625, guard)', t => {
  const f = fixture(t)
  expired(proofFileOf(f, 'retired'), proofText('retired'))
  expired(proofFileOf(f, 'consumed', 'cd'.repeat(32)), proofText('consumed', 'cd'.repeat(32)))
  const before = snapshot(f.home)
  assert.deepEqual(fixJson(f.doctor('--fix', '--json'), 0).repairs.planned, [])
  assert.deepEqual(snapshot(f.home), before)
})

// Stage `move` is inside the move's guard, after its first recheck and before its second. The hook writes the valid proof
// there and records what it looked like and whether the question files lock was held, so the test shows the recheck that
// ran under the lock, not the one before it.
test('--fix leaves a question proof that a board made valid after it was diagnosed (#2625)', t => {
  const valid = proofText('retired')
  const f = fixFixture(t, `if (stage === 'move' && String(file).endsWith(${JSON.stringify(`progress-questions-retired-${proofHash}.json`)})) {
    testWrite(file, ${JSON.stringify(valid)})
    const written = testStat(file)
    testWrite(file + '.hook-ran', JSON.stringify({ ino: written.ino, mtimeMs: written.mtimeMs, isHeld: testExists(globalThis.AGENT_BOARD.path.replace(/\\.md$/, '') + '-questions.json.agent-board-lock') }))
  }`)
  const proof = proofFileOf(f)
  expired(proof, '{"version":1,"kind":"retir')
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.equal(result.repairs.planned.length, 1)
  const ran = JSON.parse(readFileSync(proof + '.hook-ran', 'utf8'))
  assert.equal(ran.isHeld, true, 'the question files lock was held when the board made the proof valid')
  assert.deepEqual(result.repairs.results.map(entry => entry.status), ['gone'])
  assert.equal(readFileSync(proof, 'utf8'), valid)
  const after = statSync(proof)
  assert.deepEqual([after.ino, after.mtimeMs], [ran.ino, ran.mtimeMs], 'the valid proof was not rewritten')
  assert.deepEqual(asides(proof), [])
  assert.deepEqual(readdirSync(f.data).filter(name => name.endsWith('.tmp')), [])
})

test('--fix does not touch a torn question proof while the question lock is held (#2625)', t => {
  const f = fixture(t)
  const proof = proofFileOf(f)
  const torn = Buffer.from('{"version":1,"kind":"retir')
  expired(proof, torn)
  const lock = join(f.data, 'progress-questions.json.agent-board-lock')
  const held = JSON.stringify({ version: 1, pid: process.pid, started: Date.now(), token })
  writeFileSync(lock, held)
  const result = f.doctor('--fix', '--json')
  assert.notEqual(result.status, 0, 'a proof that could not be repaired is not a clean run')
  const parsed = JSON.parse(result.stdout)
  const entry = parsed.repairs.results.find(one => one.file.startsWith('progress-questions-retired-'))
  assert.equal(entry?.status, 'failed', `the proof is reported as not repaired: ${JSON.stringify(entry)}`)
  assert.equal(entry.cause, 'The file is busy', 'the cause names the held question lock')
  assert.deepEqual(readFileSync(proof), torn)
  assert.deepEqual(asides(proof), [])
  assert.equal(readFileSync(lock, 'utf8'), held)
})

test('--fix moves a stale settings lock aside and leaves the settings file', t => {
  const f = fixture(t)
  const settings = join(f.data, 'progress-settings.json')
  const lock = settings + '.agent-board.lock'
  const contents = '{"version":1}\n'
  writeFileSync(settings, contents)
  expired(lock, `${process.pid} ${old.valueOf()}\n`)
  assert.deepEqual(fixJson(f.doctor('--fix', '--json'), 0).repairs.planned, [])
  const bytes = Buffer.from(`${2 ** 31 - 1} ${old.valueOf()}\n`)
  expired(lock, bytes)
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.ok(result.repairs.results.some(entry => entry.code === 'SETTINGS_LOCK_STALE' && entry.status === 'moved'))
  assert.deepEqual(asideBytes(lock), [bytes])
  expired(lock, 'truncated')
  assert.equal(fixJson(f.doctor('--fix', '--json'), 0).repairs.results[0].status, 'moved')
  assert.equal(readFileSync(settings, 'utf8'), contents)
})

test('--fix moves old temp leftovers aside and leaves a fresh one', t => {
  const f = fixture(t)
  const inbox = join(f.data, 'progress-inbox')
  mkdirSync(inbox)
  const older = [join(f.data, `progress.md.${DEAD_PID}.aaa.board-tmp`), join(f.data, `hook-errors.log.${DEAD_PID}.tmp`), join(inbox, 'test.tmp')]
  const fresh = join(f.data, `progress.md.${DEAD_PID}.bbb.board-tmp`)
  for (const file of older) expired(file, basename(file))
  writeFileSync(fresh, 'in flight')
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.equal(result.repairs.results.length, older.length)
  for (const file of older) {
    assert.deepEqual(asideBytes(file), [Buffer.from(basename(file))])
    assert.equal(existsSync(file), false)
  }
  assert.equal(readFileSync(fresh, 'utf8'), 'in flight')
})

test('--fix leaves a temp file whose writer is alive, whatever its age', t => {
  const f = fixture(t)
  const live = `${f.progress}.${process.pid}.00000000-0000-4000-8000-000000000000.tmp`
  const dead = `${f.progress}.${2 ** 31 - 1}.aaa.board-tmp`
  expired(live, 'live writer')
  expired(dead, 'crashed writer')
  const result = f.doctor('--fix', '--json')
  assert.deepEqual(JSON.parse(result.stdout).repairs.results.map(entry => entry.status).sort(), ['inUse', 'moved'])
  assert.equal(readFileSync(live, 'utf8'), 'live writer')
  assert.deepEqual(asides(live), [])
  assert.equal(existsSync(dead), false)
  assert.deepEqual(asideBytes(dead), [Buffer.from('crashed writer')])
})

test('--fix protects aged reporter temps with live owners and moves dead owners', t => {
  const f = fixture(t)
  const inbox = join(f.data, 'progress-inbox')
  mkdirSync(inbox)
  const live = join(inbox, `opencode-turn-${Date.now()}-${process.pid}.tmp`)
  const unknown = join(inbox, `codex-unknown-${Math.floor(Date.now() / 1000)}-${process.pid}.tmp`)
  const dead = join(inbox, `cursor-turn-${Date.now()}-${2 ** 31 - 1}.json.tmp`)
  expired(live, 'live reporter')
  expired(unknown, 'live unknown reporter')
  expired(dead, 'dead reporter')
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.deepEqual(result.repairs.results.map(entry => entry.status).sort(), ['inUse', 'inUse', 'moved'])
  assert.equal(readFileSync(live, 'utf8'), 'live reporter')
  assert.deepEqual(asides(live), [])
  assert.equal(readFileSync(unknown, 'utf8'), 'live unknown reporter')
  assert.deepEqual(asides(unknown), [])
  assert.equal(existsSync(dead), false)
  assert.deepEqual(asideBytes(dead), [Buffer.from('dead reporter')])
})

test('--fix does not move a temp file whose writer cannot be checked', t => {
  const f = fixFixture(t, "if (stage === 'owner') return 'unknown'")
  const temp = join(f.data, `hook-errors.log.${process.pid}.tmp`)
  expired(temp, 'writer unavailable')
  const result = f.doctor('--fix', '--json')
  assert.equal(JSON.parse(result.stdout).repairs.results[0].status, 'unavailable')
  fixJson(result, 2)
  assert.equal(readFileSync(temp, 'utf8'), 'writer unavailable')
  assert.deepEqual(asides(temp), [])
})

test('--fix reports a torn progress.md and leaves it unchanged', t => {
  const f = fixture(t)
  for (const [text, code] of [['## synthetic\n\0\0', 'NUL_BYTES'], ['## synthetic\n<!-- /auto ses', 'TORN_FILE']]) {
    writeFileSync(f.progress, text)
    const before = snapshot(f.home)
    const result = f.doctor('--fix')
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stdout, new RegExp(`Not repaired here — ${code} <board>/progress\\.md — Preserve the damaged file`))
    assert.deepEqual(snapshot(f.home), before)
  }
})

test('a progress.md that a computer crash filled with zeros is told apart from one with a stray zero, and doctor says how it comes back (#2771)', t => {
  const f = fixture(t)
  writeFileSync(f.progress, '\0'.repeat(4096))
  const before = snapshot(f.home)
  const checks = readChecks(f.doctor('--json'), 1)
  assert.ok(checks.some(check => check.code === 'BOARD_LOST' && check.file.endsWith('progress.md')))
  assert.equal(checks.some(check => check.code === 'NUL_BYTES'), false)
  const said = f.doctor()
  assert.equal(said.status, 1, said.stderr)
  assert.match(said.stdout, /progress\.md was damaged, probably when the computer stopped/)
  assert.match(said.stdout, /let an AI report once, or change something on the board \(agent-board\): either repairs the file/)
  const fixed = f.doctor('--fix')
  assert.match(fixed.stdout, /Not repaired here — BOARD_LOST <board>\/progress\.md/)
  assert.deepEqual(snapshot(f.home), before)
  // The last sector is gone and the zeros cut a character in two: the place is one of bytes, not of decoded text.
  const cut = Buffer.from(`# 合成\n${'看'.repeat(500)}`).subarray(0, 1024)
  assert.ok(cut.toString('utf8').endsWith('\uFFFD'))
  writeFileSync(f.progress, Buffer.concat([cut, Buffer.alloc(300)]))
  assert.ok(readChecks(f.doctor('--json'), 1).some(check => check.code === 'BOARD_LOST'))
})

test('--fix leaves a torn ledger unchanged and names it', t => {
  const f = fixture(t)
  writeFileSync(join(f.data, 'progress-questions.json'), '{"version":1,')
  writeFileSync(join(f.data, 'progress-answered.json'), '\0')
  const before = snapshot(f.home)
  const result = f.doctor('--fix')
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stdout, /Not repaired here — TORN_FILE <board>\/progress-questions\.json/)
  assert.match(result.stdout, /Not repaired here — NUL_BYTES <board>\/progress-answered\.json/)
  assert.deepEqual(snapshot(f.home), before)
})

test('--fix names what it does not repair and changes nothing for it', async t => {
  const f = fixture(t, { timeout: 15_000 })
  writeFileSync(f.progress, `## synthetic\n<!-- auto session=${session} agent=claude state=working updated=${updated} origin=run -->\n### Desktop tab\n<!-- /auto session=${session} -->\n`)
  const plugins = join(f.home, '.claude', 'plugins')
  mkdirSync(plugins, { recursive: true })
  writeFileSync(join(plugins, 'installed_plugins.json'), JSON.stringify({ plugins: { 'agent-board@agent-board': [{ version: '0.25.0' }] } }))
  installAgent(f, 'cursor')
  unlinkSync(join(f.home, '.cursor', 'hooks.json'))
  const before = snapshot(f.home)
  const result = f.doctor('--fix')
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stdout, /Not repaired here — CLAUDE_RUN .* — .*0\.26\.0/)
  assert.match(result.stdout, /Not repaired here — SETUP_INCOMPLETE cursor .* — Preview setup for the named agent/)
  assert.deepEqual(snapshot(f.home), before)

  const [{ fixDoctor }, { EN }] = await loadSources('../scripts/doctor-fix.ts', '../hooks/strings-en.ts')
  const context = { ...f, now: Date.now(), words: EN, claude: join(f.home, '.claude'), owner: () => 'alive', trust: async () => 'unknown',
    connected: () => [], setup: async () => ({ installed: true }),
    fs: { read: () => null, list: () => [], mtime: () => null }, versions: { script: '0.25.1' } }
  for (const [server, code, fix] of [
    [{ state: 'gone' }, 'STALE_ADDRESS', 'Open Agent Board again'],
    [{ state: 'running', version: '0.24.0' }, 'SERVER_OLDER', 'Close the running board and reopen it'],
  ]) {
    let output
    assert.equal(await fixDoctor({ ...context, server: async () => server }, true, text => { output = JSON.parse(text) }), 1)
    assert.ok(output.repairs.notRepaired.some(item => item.code === code && item.fix === fix))
    assert.deepEqual(output.repairs.planned, [])
    assert.equal(output.probe.status, 'notRun')
  }
  assert.deepEqual(snapshot(f.home), before)
})

test('--fix with nothing to fix exits 0 and writes nothing', t => {
  const f = fixFixture(t, "if (stage !== 'owner') deny()")
  const before = snapshot(f.home)
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.deepEqual(result.repairs, { planned: [], results: [], notRepaired: [] })
  assert.equal(result.probe.status, 'notRun')
  assert.deepEqual(snapshot(f.home), before)
})

test('--fix --json lists repairs, results and the probe', t => {
  const f = fixture(t)
  expired(f.lock, Buffer.alloc(92))
  const result = fixJson(f.cli(['doctor', '--fix', '--json'], bin), 0)
  assert.deepEqual(result.repairs.planned, [{ code: 'LOCK_STUCK', file: basename(f.lock) }])
  assert.equal(result.repairs.results[0].status, 'moved')
  assert.deepEqual(asides(f.lock), [result.repairs.results[0].aside])
  assert.deepEqual(result.probe, { status: 'passed' })
  assert.ok(result.checks.some(check => check.check === 'lock' && check.exists === false && check.status === 'ok'))
})

test('--fix output holds no home path, token or session id', t => {
  for (const args of [[], ['--json']]) {
    const f = fixFixture(t, `if (stage === 'move' && file === lock) {
      throw Object.assign(new Error('denied ' + file + ' ${session} ${token}'), { code: 'EACCES' })
    }`)
    expired(f.lock, owner(2 ** 31 - 1))
    const temp = join(f.data, `progress-questions.json.tmp-${session}-${token}-1`)
    expired(temp, 'old temporary bytes')
    const result = f.doctor('--fix', ...args)
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stdout, /Permission denied/)
    assert.match(result.stdout, /\.aside/)
    for (const secret of [f.home, JSON.stringify(f.home).slice(1, -1), token, session]) {
      assert.ok(!result.stdout.includes(secret) && !result.stderr.includes(secret), 'diagnostics copied a private value')
    }
    assert.deepEqual(asideBytes(temp), [Buffer.from('old temporary bytes')])
  }
})

// Plain doctor output says each problem in words a person reads, and names the one command to run (#2133).
const hoursAgo = hours => new Date(Date.now() - hours * 3_600_000)
const agedLock = (f, hours) => {
  writeFileSync(f.lock, Buffer.alloc(92))
  utimesSync(f.lock, hoursAgo(hours), hoursAgo(hours))
}
const noInternals = text => {
  assert.doesNotMatch(text, /\b[A-Z]{2,}(?:_[A-Z0-9]+)+\b/, 'a code name reached the plain output')
  assert.doesNotMatch(text, /#\d{3,}/, 'an issue number reached the plain output')
  assert.doesNotMatch(text, /\d\s?ms\b/, 'milliseconds reached the plain output')
  assert.doesNotMatch(text, /\d{4}-\d\d-\d\dT\d\d:/, 'a timestamp reached the plain output')
}

test('plain doctor names an agent whose hooks file is missing, with its setup command (#2133)', t => {
  const f = fixture(t, { timeout: 15_000 })
  installAgent(f, 'cursor')
  unlinkSync(join(f.home, '.cursor', 'hooks.json'))
  const result = f.cli(['doctor'], bin)
  assert.equal(result.status, 1, result.stderr)
  noInternals(result.stdout)
  assert.ok(result.stdout.trim().split(/\r?\n/).length <= 12)
  assert.match(result.stdout, /cursor/)
  assert.match(result.stdout, /Next: npx @wenyuchiou\/agent-board@\d+\.\d+\.\d+ setup --agent cursor/)
})

test('plain doctor says how long ago a stuck lock was left and names doctor --fix (#2133)', t => {
  const f = fixture(t)
  agedLock(f, 3)
  const result = f.cli(['doctor'], bin)
  assert.equal(result.status, 1, result.stderr)
  noInternals(result.stdout)
  assert.match(result.stdout, /3 hours ago/)
  assert.match(result.stdout, /Next: npx @wenyuchiou\/agent-board doctor --fix/)
  assert.ok(result.stdout.split(/\r?\n/).filter(line => /^Shared lock/.test(line)).every(line => line.split(' — ').length === 3))
})

test('plain doctor says a stuck lock in Traditional Chinese, with its age and doctor --fix (#2133)', t => {
  const f = fixture(t)
  agedLock(f, 3)
  const result = f.cli(['doctor', '--lang', 'zh-TW'], bin)
  assert.equal(result.status, 1, result.stderr)
  noInternals(result.stdout)
  assert.match(result.stdout, /3 小時前/)
  assert.match(result.stdout, /下一步：npx @wenyuchiou\/agent-board doctor --fix/)
})

test('plain doctor counts a recent hook error by agent without its code or timestamp (#2133)', t => {
  const f = fixture(t)
  const at = new Date(Date.now() - 20 * 60_000).toISOString()
  writeFileSync(join(f.data, 'hook-errors.log'), `${at} codex REPORTER_FAILED MISSING_TURN\n`.repeat(5))
  const result = f.cli(['doctor'], bin)
  assert.equal(result.status, 1, result.stderr)
  noInternals(result.stdout)
  assert.match(result.stdout, /Codex could not report to the board 5 times, last 20 minutes ago/)
  assert.doesNotMatch(result.stdout, /undefined/)
  assert.match(result.stdout, /Next: see what failed: npx @wenyuchiou\/agent-board doctor --json/)
})

test('--json keeps its codes and fields beside the plain wording (#2133)', t => {
  const f = fixture(t, { timeout: 15_000 })
  agedLock(f, 3)
  installAgent(f, 'cursor')
  unlinkSync(join(f.home, '.cursor', 'hooks.json'))
  const checks = readChecks(f.cli(['doctor', '--json'], bin), 1)
  const lock = checks.find(check => check.code === 'LOCK_STUCK')
  assert.ok(lock && lock.owner === 'unreadable' && lock.ageMs >= 3 * 3_600_000 && /ms/.test(lock.detail))
  const setup = checks.find(check => check.code === 'SETUP_INCOMPLETE')
  assert.ok(setup && setup.agent === 'cursor' && setup.lastHookRun === 'not checked yet (#1823)')
})

// The plain line keeps every agent it found, says which kind of hook failure it was, and names a command that works (#2133).
const plainDoctor = async (files, setup, extra = {}, lang = 'en') => {
  const [{ diagnose, doctorOutput }, { EN }, { ZH_TW }, { ZH_CN }] = await loadSources('../scripts/doctor.ts', '../hooks/strings-en.ts', '../hooks/i18n.ts', '../hooks/strings-zh-cn.ts')
  const words = { en: EN, 'zh-TW': ZH_TW, 'zh-CN': ZH_CN }[lang]
  const now = Date.now()
  const checks = await diagnose({
    home: '/synthetic', data: '/synthetic', progress: '/synthetic/progress.md', claude: '/synthetic/.claude', now,
    words, owner: () => 'alive', connected: () => [], setup, trustMs: 10, trust: async () => 'unknown',
    fs: { read: file => files[basename(file)] ?? null, mtime: () => null, list: () => [] },
    versions: { script: '0.26.0' }, server: async () => ({ state: 'absent' }), ...extra,
  })
  return doctorOutput(checks, words, false, now)
}
const minutesAgo = minutes => new Date(Date.now() - minutes * 60_000).toISOString()

// Each problem's own words and next step in plain output (#2397): --json keeps older words, so only this output shows them. Each
// case is a board in that state, read by doctor itself; its whole line is held here in English and by its words in Chinese.
test('plain doctor names the problem and the step that ends it for each of these states, in every language (#2397)', async () => {
  const [{ EN }, { ZH_TW }, { ZH_CN }, { questionFilesLockPath }] = await loadSources('../hooks/strings-en.ts', '../hooks/i18n.ts', '../hooks/strings-zh-cn.ts', '../scripts/question-prune.ts')
  const words = { en: EN, 'zh-TW': ZH_TW, 'zh-CN': ZH_CN }
  const record = '{"files":{}}'
  const block = `## synthetic\n<!-- auto session=${session} agent=claude state=working updated=${updated} origin=run -->\n### Synthetic task\n- [~] Synthetic step\n<!-- /auto session=${session} -->\n`
  const fixStep = 'npx @wenyuchiou/agent-board doctor --fix'
  const gone = { owner: () => 'dead' }
  const states = [
    { name: 'a page doctor cannot tell about', extra: { server: async () => ({ state: 'unknown' }) }, status: 2, label: 'versions', problem: p => p.unavailable, step: p => p.steps.recheck,
      line: 'Versions: this check could not finish — A problem here would not be shown — Next: run npx @wenyuchiou/agent-board doctor again' },
    { name: 'an agent whose files cannot be checked', files: { 'install-cursor.json': record }, setup: async () => { throw new Error('synthetic') }, status: 2, label: 'setup', problem: p => p.unavailable, step: p => p.steps.recheck,
      line: 'Agent setup: this check could not finish — A problem here would not be shown — Next: run npx @wenyuchiou/agent-board doctor again' },
    { name: 'Codex hooks not approved', files: { 'install-codex.json': record }, extra: { trust: async () => false }, label: 'setup', problem: p => p.untrusted('Codex'), step: p => p.steps.approveCodex,
      line: "Agent setup: Codex has not approved the board's hooks — Hook approval may be missing — Next: approve the board's hooks in Codex with /hooks" },
    { name: 'Hermes hooks not approved', files: { 'install-hermes.json': record }, setup: async () => ({ installed: true, hermesTrust: false }), label: 'setup', problem: p => p.untrusted('Hermes Agent'), step: p => p.steps.approveHermes,
      line: "Agent setup: Hermes Agent has not approved the board's hooks — Hermes hook approval is missing — Next: approve the board's hooks in Hermes: npx @wenyuchiou/agent-board --agent hermes --hermes-trust" },
    { name: 'a plugin that marks a desktop chat as a run', files: { 'installed_plugins.json': '{"plugins":{"agent-board@agent-board":[{"version":"0.25.0"}]}}', 'progress.md': block }, label: 'claude', problem: p => p.claudeRun(1), step: p => p.steps.updatePlugin,
      line: 'Claude run markers: 1 Claude desktop record shows as background runs — A desktop Code tab can be hidden as a run — Next: update the plugin: claude plugin update agent-board@agent-board' },
    { name: 'a ledger a crash cut short', files: { 'progress-questions.json': '{"version":1,' }, label: 'crash', problem: p => p.torn('<board>/progress-questions.json'), step: p => p.steps.restoreFile('<board>/progress-questions.json'),
      line: 'Crash leftovers: <board>/progress-questions.json is damaged — The board may miss saved work — Next: restore <board>/progress-questions.json from a complete copy, then run npx @wenyuchiou/agent-board doctor' },
    { name: 'a file a crash left full of zeros', files: { 'progress-answered.json': '\0\0' }, label: 'crash', problem: p => p.torn('<board>/progress-answered.json'), step: p => p.steps.restoreFile('<board>/progress-answered.json'),
      line: 'Crash leftovers: <board>/progress-answered.json is damaged — The board may miss saved work — Next: restore <board>/progress-answered.json from a complete copy, then run npx @wenyuchiou/agent-board doctor' },
    { name: 'old temporary files', files: { [`progress.md.${DEAD_PID}.aaa.board-tmp`]: 'synthetic', [`progress.md.${DEAD_PID}.bbb.board-tmp`]: 'synthetic' }, label: 'crash', problem: p => p.temps(2), step: () => fixStep,
      line: `Crash leftovers: 2 temporary files left by an interrupted save — An interrupted write may have left unsaved work — Next: ${fixStep}` },
    { name: "the shared lock's recovery gate", files: { 'progress.md.agent-board-lock.recover': owner(DEAD_PID) }, extra: gone, label: 'gate', problem: p => p.gate('shared'), step: () => fixStep,
      line: `Recovery gate: a crashed recovery lock blocks automatic recovery — Automatic lock recovery is blocked — Next: ${fixStep}` },
    { name: "the question files' recovery gate", files: { [`${basename(questionFilesLockPath('/synthetic/progress.md'))}.recover`]: owner(DEAD_PID) }, extra: gone, label: 'gate', problem: p => p.gate('questions'), step: () => fixStep,
      line: `Recovery gate: a crashed recovery lock for the question files blocks their recovery — Saving questions and their copies may be blocked — Next: ${fixStep}` },
    { name: 'an old settings lock', files: { 'progress-settings.json.agent-board.lock': `${DEAD_PID} 1` }, extra: gone, label: 'settings', problem: p => p.settingsLock, step: () => fixStep,
      line: `Settings lock: an old lock blocks saving settings — Settings saves may be blocked — Next: ${fixStep}` },
    { name: 'a saved address no page answers at', extra: { server: async () => ({ state: 'gone' }) }, label: 'versions', problem: p => p.address, step: p => p.steps.reopen,
      line: 'Versions: the saved page address no longer works — The saved page address cannot be used — Next: run npx @wenyuchiou/agent-board to open the board again' },
  ]
  for (const { name, files = {}, setup = async () => ({ installed: true }), extra = {}, status = 1, label, problem, step, line } of states) {
    const fs = { read: file => files[basename(file)] ?? null, mtime: file => files[basename(file)] === undefined ? null : Date.now() - 120_000,
      list: dir => basename(dir) === 'synthetic' ? Object.keys(files) : [] }
    for (const [lang, s] of Object.entries(words)) {
      const { text, status: code } = await plainDoctor(files, setup, { fs, ...extra }, lang)
      assert.equal(code, status, `${name}, ${lang}: ${text}`)
      const said = text.split('\n').filter(one => one.startsWith(`${s.doctor.checks[label]}${lang === 'en' ? ':' : ''}`))
      assert.equal(said.length, 1, `${name}, ${lang}: ${text}`)
      const p = s.doctor.plain
      assert.ok(said[0].includes(problem(p)) && said[0].endsWith(p.next(step(p))), `${name}, ${lang}: ${said[0]}`)
      if (lang === 'en') assert.equal(said[0], line, name)
    }
  }
})

// Setup's own record that setup refuses stops setup, for every agent, until it is moved aside. Doctor names it and gives
// setup's own step, as setup does, instead of saying its check could not finish and to run it again (#2594).
test("doctor names setup's unreadable record, its folder from the home and setup's step to move it, not a recheck (#2594)", async t => {
  const [{ EN }] = await loadSources('../hooks/strings-en.ts')
  const folder = `~${sep}.agent-board`
  const found = (f, code = 1) => readChecks(f.doctor('--json'), code).filter(check => check.check === 'setup' && check.status !== 'ok')
  const named = (f, file, isFolder = false) => {
    const { script } = readChecks(f.doctor('--json'), 1).find(check => check.check === 'versions')
    assert.deepEqual(found(f).map(check => [check.code, check.file, check.folder, check.isFolder === true]), [['SETUP_RECORD_UNREADABLE', file, folder, isFolder]])
    const plain = f.doctor()
    assert.equal(plain.status, 1, plain.stderr)
    assert.ok(plain.stdout.includes((isFolder ? EN.doctor.plain.setupRecordFolder : EN.doctor.plain.setupRecord)(file)), plain.stdout)
    assert.ok(plain.stdout.includes(EN.doctor.plain.steps.moveRecord(file, `npx @wenyuchiou/agent-board@${script} setup`, folder)), plain.stdout)
    assert.ok(!plain.stdout.includes(EN.doctor.plain.unavailable) && !plain.stdout.includes(EN.doctor.plain.steps.recheck), plain.stdout)
  }
  // Records setup refuses, each in a home of its own: not JSON, a byte-order mark before JSON setup would read, bytes
  // that are not UTF-8 inside a JSON string, files that are not an object.
  for (const bytes of [Buffer.from('{'), Buffer.from('\uFEFF{"files":{}}'), Buffer.concat([Buffer.from('{"files":{},"x":"'), Buffer.from([0xff]), Buffer.from('"}')]), Buffer.from('{"files":[]}')]) {
    const f = fixture(t)
    writeFileSync(join(f.data, 'install-codex.json'), bytes)
    named(f, 'install-codex.json')
  }
  // Another agent's record stops the Codex check too, as it stops Codex's setup: one line names that record, and the
  // Codex check adds no line saying it could not finish.
  const other = fixture(t)
  writeFileSync(join(other.data, 'install-codex.json'), '{"files":{}}')
  writeFileSync(join(other.data, 'install-cursor.json'), '{')
  named(other, 'install-cursor.json')
  // A folder with the record's name, which doctor's own reader refuses, is named as setup names it (#2540).
  const holder = fixture(t)
  mkdirSync(join(holder.data, 'install-codex.json'))
  named(holder, 'install-codex.json', true)
})

test("doctor's line for setup's unreadable record reads the same in every language, and a record setup reads keeps its line (#2594)", async () => {
  const [{ EN }, { ZH_TW }, { ZH_CN }] = await loadSources('../hooks/strings-en.ts', '../hooks/i18n.ts', '../hooks/strings-zh-cn.ts')
  const refused = message => async () => { throw Object.assign(new Error(message), { record: 'install-codex.json', folder: '~/.agent-board' }) }
  for (const [lang, s] of [['en', EN], ['zh-TW', ZH_TW], ['zh-CN', ZH_CN]]) {
    for (const [message, line] of [['INVALID_INSTALL_RECORD', s.doctor.plain.setupRecord], ['INSTALL_RECORD_IS_FOLDER', s.doctor.plain.setupRecordFolder]]) {
      const { text, status } = await plainDoctor({ 'install-codex.json': '{' }, refused(message), {}, lang)
      assert.equal(status, 1, `${lang} ${message}: ${text}`)
      assert.ok(text.includes(line('install-codex.json')), `${lang} ${message}: ${text}`)
      assert.ok(text.includes(s.doctor.plain.steps.moveRecord('install-codex.json', 'npx @wenyuchiou/agent-board@0.26.0 setup', '~/.agent-board')), `${lang} ${message}: ${text}`)
      assert.ok(!text.includes(s.doctor.plain.unavailable), `${lang} ${message}: ${text}`)
    }
  }
  // An error that names no record setup keeps, or a record setup reads with no files listed, keeps doctor's old line.
  for (const [record, setup] of [['{', async () => { throw Object.assign(new Error('INVALID_INSTALL_RECORD'), { record: '../x.json' }) }], ['{}', async () => ({ installed: true })]]) {
    const { text } = await plainDoctor({ 'install-codex.json': record }, setup)
    assert.ok(!text.includes(EN.doctor.plain.setupRecord('install-codex.json')) && text.includes(EN.doctor.plain.unavailable), `${record}: ${text}`)
  }
})

test('plain doctor keeps an agent whose hook approval it could not tell on the setup line beside an OK one (#2133)', async () => {
  const record = '{"files":{}}'
  const { text } = await plainDoctor({ 'install-codex.json': record, 'install-cursor.json': record }, async () => ({ installed: true }))
  noInternals(text)
  const line = text.split('\n').find(one => one.includes('Agent setup'))
  assert.ok(line?.includes('Cursor') && line.includes('Codex: hook approval unknown'), text)
  assert.ok(!line.startsWith('OK'), `an approval doctor could not tell is not OK (#2396): ${text}`)
  const { text: unchecked } = await plainDoctor({ 'install-muse.json': record, 'install-cursor.json': record }, async agent => ({ installed: agent === 'muse' ? null : true }))
  const other = unchecked.split('\n').find(one => one.includes('Agent setup'))
  assert.ok(other?.includes('Cursor') && other.includes(': not checked') && !other.startsWith('OK'), unchecked)
  const { text: sure } = await plainDoctor({ 'install-codex.json': record, 'install-cursor.json': record }, async () => ({ installed: true }), { trust: async () => true })
  assert.ok(sure.split('\n').some(one => one.startsWith('OK Agent setup')), `every agent is known: ${sure}`)
})

test('plain doctor offers remove, not setup, for a retired agent left half set up (#2133)', async () => {
  const { text, status } = await plainDoctor({ 'install-gemini.json': '{"files":{}}' }, async () => ({ installed: false }))
  assert.equal(status, 1)
  noInternals(text)
  assert.match(text, /Gemini CLI is retired/)
  assert.match(text, /Next: npx @wenyuchiou\/agent-board@0\.26\.0 remove --agent gemini/)
  assert.doesNotMatch(text, /setup --agent gemini/)
})

test('plain doctor tells a message hand-over failure and an older board apart from a failed report (#2133)', async () => {
  const at = minutesAgo(20)
  const log = [`${at} codex HOOK_WRITE_FAILED`, `${at} codex HOOK_WRITE_FAILED`, `${at} codex BOARD_OLDER`, ...Array(3).fill(`${at} codex REPORTER_FAILED MISSING_TURN`)].join('\n')
  const { text } = await plainDoctor({ 'hook-errors.log': `${log}\n` }, async () => ({ installed: true }))
  noInternals(text)
  assert.match(text, /Codex may not have received a message 2 times, last 20 minutes ago/)
  assert.match(text, /the running board is too old to hand Codex its messages/)
  assert.match(text, /Codex could not report to the board 3 times, last 20 minutes ago/)
  assert.match(text, /restart the board: npx @wenyuchiou\/agent-board --stop, then npx @wenyuchiou\/agent-board/)
  assert.match(text, /see what failed: npx @wenyuchiou\/agent-board doctor --json/)
  assert.doesNotMatch(text, /setup --agent codex/)
})

test('plain doctor reads a dropped queued report as a failed report, not a lost message (#2133)', async () => {
  const at = minutesAgo(20)
  const { text } = await plainDoctor({ 'hook-errors.log': [`${at} codex Stop PENDING_DROPPED_MARK_OUTSIDE_OUTPUT`, `${at} codex Stop PENDING_DROPPED_OVERDUE`].join('\n') + '\n' }, async () => ({ installed: true }))
  noInternals(text)
  assert.match(text, /Codex could not report to the board 2 times, last 20 minutes ago/)
  assert.match(text, /Next: see what failed: npx @wenyuchiou\/agent-board doctor --json/)
  assert.doesNotMatch(text, /may not have received a message/)
})

test('plain doctor tells an older open page to stop the running board before opening it again (#2133)', async () => {
  const { text, status } = await plainDoctor({}, async () => ({ installed: true }), { server: async () => ({ state: 'running', version: '0.25.0' }) })
  assert.equal(status, 1)
  noInternals(text)
  assert.match(text, /^Versions: the open page runs an older version — .* — Next: restart the board: npx @wenyuchiou\/agent-board --stop, then npx @wenyuchiou\/agent-board$/m)
})

test('plain doctor does not send a logged save failure to doctor --fix (#2133)', async () => {
  const { text } = await plainDoctor({ 'hook-errors.log': `${minutesAgo(20)} codex REPORTER_FAILED LOCK_BUSY\n` }, async () => ({ installed: true }))
  noInternals(text)
  const line = text.split('\n').find(one => one.startsWith('Logged board save failures'))
  assert.ok(line && !line.includes('doctor --fix') && line.includes('the next report saves again'), text)
})

test('plain doctor gives old hook files setup, a hook that lost nothing no step, and a Grok hold with no board the open command (#2133)', async () => {
  const at = minutesAgo(20)
  const log = [`${at} codex REPORTER_UPGRADE_REQUIRED`, `${at} cursor REPORTER_QUEUED`, `${at} cursor GROK_GONE_GIVEN_BACK`, `${at} grok Stop GROK_HOLD_NO_BOARD`, `${at} unknown UNSUPPORTED_AGENT`].join('\n')
  const { text } = await plainDoctor({ 'hook-errors.log': `${log}\n` }, async () => ({ installed: true }))
  noInternals(text)
  const line = text.split('\n').find(one => one.startsWith('Hook errors'))
  assert.match(line, /Codex setup is incomplete/)
  assert.match(line, /npx @wenyuchiou\/agent-board@0\.26\.0 setup --agent codex/)
  assert.match(line, /Cursor's hooks hit a snag 2 times, last 20 minutes ago/)
  // The line also says a report did not reach the board, so it no longer says nothing was lost.
  assert.doesNotMatch(line, /Nothing was lost/)
  assert.match(line, /nothing to do/)
  assert.match(line, /Grok Build found no board running once, last 20 minutes ago/)
  assert.match(line, /run npx @wenyuchiou\/agent-board to open the board again/)
  assert.match(line, /a hook ran for an agent the board does not know/)
  assert.match(line, /npx @wenyuchiou\/agent-board@0\.26\.0 setup(?! --agent)/)
  assert.doesNotMatch(line, /(?:Codex|Cursor|Grok Build) could not report/)
})

test('plain doctor reads a failed receiver mailbox call as a message that may not have arrived and a failed host lookup as a failed report (#2391)', async () => {
  const at = minutesAgo(20)
  const log = [`${at} deepseek MAILBOX_FAILED`, `${at} opencode MAILBOX_FAILED`, `${at} opencode HOST_METADATA_FAILED`].join('\n')
  const { text } = await plainDoctor({ 'hook-errors.log': `${log}\n` }, async () => ({ installed: true }))
  noInternals(text)
  const line = text.split('\n').find(one => one.startsWith('Hook errors'))
  assert.ok(line, 'the two codes give a hook errors line instead of reading as OK')
  assert.match(line, /DeepSeek may not have received a message once, last 20 minutes ago/)
  assert.match(line, /OpenCode may not have received a message once, last 20 minutes ago/)
  assert.match(line, /send again any message the board shows as not delivered: npx @wenyuchiou\/agent-board/)
  assert.match(line, /OpenCode could not report to the board once, last 20 minutes ago/)
  assert.match(line, /npx @wenyuchiou\/agent-board doctor --json/)
})

test('plain doctor reads an OpenCode mailbox the board script could not open, read or end apart from a message that may not have arrived, with setup as its step (#2473)', async () => {
  const at = minutesAgo(20)
  const log = [`${at} opencode MAILBOX_UNREACHABLE`, `${at} opencode MAILBOX_UNREACHABLE`, `${at} deepseek MAILBOX_FAILED`].join('\n')
  const { text } = await plainDoctor({ 'hook-errors.log': `${log}\n` }, async () => ({ installed: true }))
  noInternals(text)
  const line = text.split('\n').find(one => one.startsWith('Hook errors'))
  assert.ok(line, text)
  assert.match(line, /OpenCode could not open or read its mailbox through the board script 2 times, last 20 minutes ago/)
  assert.doesNotMatch(line, /OpenCode may not have received a message/)
  assert.match(line, /npx @wenyuchiou\/agent-board@0\.26\.0 setup --agent opencode/)
  assert.match(line, /DeepSeek may not have received a message once, last 20 minutes ago/)
  assert.match(line, /send again any message the board shows as not delivered: npx @wenyuchiou\/agent-board/)
  for (const lang of ['zh-TW', 'zh-CN']) {
    const { text: local } = await plainDoctor({ 'hook-errors.log': `${at} opencode MAILBOX_UNREACHABLE\n` }, async () => ({ installed: true }), {}, lang)
    assert.match(local, lang === 'zh-TW' ? /OpenCode 無法透過看板程式開啟或讀取自己的信箱/ : /OpenCode 无法通过看板程序打开或读取自己的信箱/, local)
  }
})

test('plain doctor reads a timed-out wait, hold or hand-over hook as a message that may not have arrived, apart from a timed-out report of the same agent (#2392)', async () => {
  const at = minutesAgo(20)
  const log = [
    `${at} antigravity StopWait REPORTER_TIMEOUT`, `${at} antigravity REPORTER_TIMEOUT`,
    `${at} grok StopHold REPORTER_FAILED`, `${at} codex Deliver REPORTER_TIMEOUT`,
    // A code with a kind of its own keeps it whatever run wrote it.
    `${at} cursor StopWait REPORTER_UPGRADE_REQUIRED`,
  ].join('\n')
  const { text } = await plainDoctor({ 'hook-errors.log': `${log}\n` }, async () => ({ installed: true }))
  noInternals(text)
  const line = text.split('\n').find(one => one.startsWith('Hook errors'))
  assert.ok(line, text)
  assert.match(line, /Antigravity may not have received a message once, last 20 minutes ago/)
  assert.match(line, /Antigravity could not report to the board once, last 20 minutes ago/)
  assert.match(line, /Grok Build may not have received a message once, last 20 minutes ago/)
  assert.match(line, /Codex may not have received a message once, last 20 minutes ago/)
  assert.doesNotMatch(line, /(?:Grok Build|Codex) could not report/)
  assert.match(line, /send again any message the board shows as not delivered: npx @wenyuchiou\/agent-board/)
  assert.match(text, /npx @wenyuchiou\/agent-board@0\.26\.0 setup --agent cursor/)
})

// A board's events saved for replay are held to 300. Doctor counts them from the pending folder through its own reader, names the
// board's queue when it is filling, and says from the count alone that an event that comes in while it is full is dropped; only a logged refusal says reports were
// lost (#2622).
const queueEntry = index => JSON.stringify({ version: 1, progress: '/synthetic/progress.md', mode: '--codex-event', agent: 'codex', session: 'synthetic-session', now: '2026-12-01T00:00:00Z', at: 1000 + index, isBoardPrompt: false, isPrompt: false, payload: { session_id: 'synthetic-session', hook_event_name: 'Stop', turn_id: 'turn-1' } })
const queueFiles = (count, extra = {}) => {
  const queued = Object.fromEntries(Array.from({ length: count }, (_, index) => [`${String(1000 + index).padStart(15, '0')}-queued-${index}.json`, queueEntry(index)]))
  return { queued, files: { ...queued, ...extra } }
}
const queueDoctor = async (count, extra) => {
  const { queued, files } = queueFiles(count, extra)
  const { text } = await plainDoctor(files, async () => ({ installed: true }), { fs: { read: file => files[basename(file)] ?? null, mtime: () => null, list: dir => basename(dir) === 'pending' ? Object.keys(queued) : [] } })
  noInternals(text)
  return text
}
test('doctor reports a filling queue and a full queue with its reason (#2622)', async () => {
  // A few queued events are an ordinary busy moment: nothing to say.
  assert.doesNotMatch(await queueDoctor(3), /queue/i)
  // From 240 the queue is filling, and doctor names it and its depth.
  const filling = await queueDoctor(240)
  assert.match(filling, /filling: 240 of 300/)
  assert.doesNotMatch(filling, /is dropped/)
  // At 300 it is full, and an event that comes in is dropped: no refusal has to have been seen.
  const full = await queueDoctor(300)
  assert.match(full, /queue/i)
  assert.match(full, /full/i)
  assert.match(full, /is dropped/)
  // The count alone cannot show that a report was lost: only a logged refusal says so.
  assert.doesNotMatch(full, /did not reach the board/)
  assert.notEqual(full, filling)
})

test('doctor says a full queue drops new events, and never that nothing was lost (#2622)', async () => {
  const text = await queueDoctor(300, { 'hook-errors.log': `${minutesAgo(5)} codex REPORTER_QUEUED\n` })
  assert.match(text, /is dropped/)
  assert.doesNotMatch(text, /nothing was lost/i)
  assert.doesNotMatch(text, /did not reach the board/)
})

test('doctor does not say this board dropped events when only the account\'s log holds a refusal (#2622)', async () => {
  // Another board's writer refused an event: the log says so for the account, and this board holds 240.
  const text = await queueDoctor(240, { 'hook-errors.log': `${minutesAgo(5)} codex REPORTER_QUEUE_FULL\n` })
  assert.match(text, /filling: 240 of 300/)
  assert.doesNotMatch(text, /is dropped/)
  assert.match(text, /hook queue was full/, 'the per-agent history line is still shown')
  assert.match(text, /did not reach the board/, 'a logged refusal is what says reports were lost')
})

// A queue entry another process removed, or one that cannot be read at that moment, is not this board's entry to count: a
// writer that counted it would refuse an event while a place was free (#2622).
test('a queued entry that vanished or cannot be read is not counted against the board (#2622)', async () => {
  const [{ queuedNames }] = await loadSources('../hooks/pending-queue.ts')
  const path = { resolve: text => text, join: (...parts) => parts.join('/') }
  const entry = progress => JSON.stringify({ version: 1, progress })
  for (const code of ['ENOENT', 'EPERM', 'EBUSY']) {
    const own = Array.from({ length: 299 }, (_, index) => `${String(index).padStart(15, '0')}-own-${index}.json`)
    const names = [...own, `${String(999).padStart(15, '0')}-gone.json`]
    const fs = {
      readdirSync: () => names,
      readFileSync: file => { if (file.endsWith('-gone.json')) throw Object.assign(new Error(code), { code }); return entry('/board/a.md') },
    }
    assert.equal(queuedNames(fs, path, '/pending', '/board/a.md', false, 300).length, 299, code)
  }
})

// The codes a hook can write to hook-errors.log have a place in doctor's table, so a new code cannot fall to the wrong step
// unseen. The scan sees a code written as a literal directly after a log call's opening, every code prefix a writer
// builds at run time, and a quoted name the reader would take. A code the reader does not take is not seen when it
// reaches the log through a variable or a condition (`hookError(ok ? 'A' : 'B')`); one code list the helpers check
// is #2393. A name the scan finds that no hook logs is named here with its reason, as is a logged code or built prefix
// the reader cannot take yet (#2133).
test('every code a hook writer logs as a literal right after the log call or builds as a prefix has a kind in doctor\'s table, and every row is still written (#2133)', async () => {
  const [{ hookCodeKinds, hookCodePrefixes, readsHookCode }, { GROK_HOLD_CODES }] = await loadSources('../scripts/doctor.ts', '../hooks/hook-safety.ts')
  const notLogged = { HOOK_TIMEOUT: 'an error a hook throws inside itself and logs as REPORTER_TIMEOUT', GROK_SESSION_ID: 'an environment name' }
  const unread = {}
  const unreadPrefixes = {}
  const root = fileURLToPath(new URL('../', import.meta.url))
  // A writer logs through a helper or appends its own line to hook-errors.log.
  const writers = ['hooks', 'scripts'].flatMap(dir => readdirSync(join(root, dir), { recursive: true }).map(name => join(dir, String(name)).split(sep).join('/')))
    .filter(file => /\.(?:ts|mjs)$/.test(file) && !/board-script-\d|doctor\.ts$/.test(file))
    .map(file => ({ file, source: readFileSync(join(root, file), 'utf8') })).filter(({ source }) => /hookError\(|Write-HookError|log_error |hook-errors\.log/.test(source))
  for (const file of ['hooks/hook-safety.ts', 'hooks/hook-reporters.ts', 'scripts/codex-local.ts']) assert.ok(writers.some(writer => writer.file === file), `${file} is not read as a hook writer`)
  const quoted = new Set(GROK_HOLD_CODES)
  const logged = new Set()
  const prefixes = new Set()
  for (const { source } of writers) {
    for (const [, code] of source.matchAll(/['"`]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)['"`]/g)) if (readsHookCode(code)) quoted.add(code)
    // Through a helper, a shell phase, or a log line the writer builds itself (`${at} ${agent} CODE`).
    for (const [, code] of source.matchAll(/(?:hookError\(|Write-HookError |log_error |fail\(|\bphase=|\} )['"]?([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g)) logged.add(code)
    // A code put together at run time (`PENDING_DROPPED_${code}`, 'X_' + code), whether or not the reader takes it.
    for (const [, prefix] of source.matchAll(/\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_)(?:\$\{|['"`] *\+)/g)) prefixes.add(prefix)
  }
  for (const prefix of prefixes) {
    assert.ok(!(prefix in hookCodePrefixes && prefix in unreadPrefixes), `${prefix} is in both the prefix table and the unread list`)
    assert.ok(prefix in hookCodePrefixes || prefix in unreadPrefixes || prefix in notLogged, `codes starting ${prefix} are built by a hook writer but have no prefix row, unread entry or notLogged entry`)
  }
  for (const prefix of Object.keys(hookCodePrefixes)) assert.ok(prefixes.has(prefix) && readsHookCode(`${prefix}X`), `${prefix} has a kind in doctor's prefix table but no hook builds it, or the reader does not take it`)
  for (const prefix of Object.keys(unreadPrefixes)) assert.ok(prefixes.has(prefix) && !readsHookCode(`${prefix}X`), `${prefix} is no longer an unread built prefix`)
  const written = new Set([...quoted, ...logged].filter(code => !(code in notLogged) && !(code in unread)))
  for (const code of written) assert.ok(code in hookCodeKinds || Object.keys(hookCodePrefixes).some(prefix => code.startsWith(prefix)), `${code} is logged by a hook but has no kind in doctor's table`)
  for (const code of Object.keys(hookCodeKinds)) assert.ok(written.has(code), `${code} has a kind in doctor's table but no hook writes it`)
  for (const code of logged) assert.ok(readsHookCode(code) || code in unread, `${code} is logged but the reader does not take it`)
  for (const code of Object.keys(notLogged)) assert.ok(quoted.has(code) || prefixes.has(code), `${code} is no longer found in a hook writer`)
  for (const code of Object.keys(unread)) assert.ok(logged.has(code) && !readsHookCode(code), `${code} is no longer an unread logged code`)
})

test('doctor prints the two facts of an AI that is set up, and they change no exit code (#2684)', t => {
  const f = fixture(t, { timeout: 15_000 })
  installAgent(f, 'opencode')
  writeFileSync(f.progress, `## synthetic\n<!-- auto session=a1b2c3d4 agent=cursor state=working updated=${updated} -->\n### Work\n- [~] Step\n<!-- /auto session=a1b2c3d4 -->\n`)
  const plain = f.doctor()
  assert.equal(plain.status, 0, plain.stderr)
  assert.match(plain.stdout, /^OpenCode — No report on the board, open a new session to start · Answers: while a session is open$/m)
  assert.doesNotMatch(plain.stdout, /^Cursor/m, 'an old block alone adds no line')
  assert.doesNotMatch(plain.stdout, /^Muse/m)
  const facts = readChecks(f.doctor('--json'), 0).filter(check => check.check === 'ai')
  assert.deepEqual(facts.find(check => check.agent === 'cursor').facts, { reports: { kind: 'notSetUp' }, receives: null })
  assert.equal(facts.find(check => check.agent === 'muse').facts.reports.kind, 'notSetUp')
})

test("a setup step of the doctor names the board's own version, so npm's default release cannot put an older board back (#2133)", async () => {
  const log = { 'hook-errors.log': `${minutesAgo(20)} codex REPORTER_UPGRADE_REQUIRED\n` }
  const step = async script => (await plainDoctor(log, async () => ({ installed: true }), { versions: { script } })).text.split('\n').find(one => one.startsWith('Hook errors'))
  assert.match(await step('0.27.3'), /Next: npx @wenyuchiou\/agent-board@0\.27\.3 setup --agent codex$/)
  // A board that cannot tell its own version names none.
  assert.match(await step('unknown'), /Next: npx @wenyuchiou\/agent-board setup --agent codex$/)
})

test('every command the board or the doctor tells a person to run can be typed as printed (#2133)', () => {
  // README's Quick start runs the board through npx and installs no `agent-board` command, so a line that says to run
  // `agent-board …` gives most people "command not found". Usage lines and the message tool's description name the command as such.
  const namesIt = /^\s*(?:boardUsage|boardUsageAll|usage|cliSendMissingTarget|mcpToolStatus): /
  const short = /(?:(?<![\w/@.$-])agent-board (?:doctor|setup|remove|stop|--)|[(（]agent-board[)）]|(?:Run|run|with|then|in|or|執行|執行一次|运行|运行一次) agent-board(?=[ .,;。；，](?!plugin|skill|外掛|插件|技能)))/
  const lines = ['hooks/i18n.ts', 'hooks/strings-en.ts', 'hooks/strings-zh-cn.ts', 'scripts/doctor.ts'].flatMap(file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').split('\n')
    .map((line, index) => ({ line, at: `${file}:${index + 1}` })).filter(({ line }) => !line.trimStart().startsWith('//') && !namesIt.test(line)))
  assert.deepEqual(lines.filter(({ line }) => short.test(line)).map(({ line, at }) => `${at} ${line.trim()}`), [])
  assert.ok(lines.filter(({ line }) => line.includes('npx @wenyuchiou/agent-board')).length > 60)
})

test('every line that tells a person to run setup names the version of this board (#2133)', async () => {
  // Without a version npx takes npm's default release, which can be older than a board installed with @next, and setup from it
  // writes the older board and hooks over this one. Tried on 2026-12-25: 0.25.1's setup took a 0.26.0 board back to 0.25.1.
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const [{ ZH_TW }, { EN }, { ZH_CN }] = await Promise.all(['i18n', 'strings-en', 'strings-zh-cn'].map(file => import(`../hooks/${file}.ts`)))
  for (const s of [EN, ZH_TW, ZH_CN]) {
    for (const key of ['boardNoAgents', 'pgNoAgents', 'pgStartAny', 'pgConnect']) assert.ok(s[key].includes(`npx @wenyuchiou/agent-board@${version} setup`), `${s.lang} ${key}: ${s[key]}`)
  }
  const bare = ['hooks/i18n.ts', 'hooks/strings-en.ts', 'hooks/strings-zh-cn.ts', 'scripts/board-serve.ts', 'scripts/board-cli.ts', 'scripts/doctor.ts'].flatMap(file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').split('\n')
    .map((line, index) => ({ line, at: `${file}:${index + 1}` })).filter(({ line }) => !line.trimStart().startsWith('//') && /npx @wenyuchiou\/agent-board setup/.test(line)))
  assert.deepEqual(bare.map(({ line, at }) => `${at} ${line.trim()}`), [])
})
