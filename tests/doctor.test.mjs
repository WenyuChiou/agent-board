import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BOARD_SCRIPT } from '../hooks/board-script.ts'
import { heavyProgress } from './kit/heavy-progress.mjs'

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

const fixture = (t, { timeout = 4000, testEnv = {} } = {}) => {
  const home = mkdtempSync(join(tmpdir(), 'ab-doctor-'))
  t.after(() => removeFixture(home))
  const data = join(home, '.agent-board')
  const progress = join(data, 'progress.md')
  const lock = `${progress}.agent-board-lock`
  const script = join(data, 'agent-board.mjs')
  const codex = join(home, '.codex')
  mkdirSync(data)
  mkdirSync(codex)
  writeFileSync(progress, '## synthetic\n')
  writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, codexRoot: data, lang: 'en' })}\n${BOARD_SCRIPT}`)
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PATH: '', HOME: home, USERPROFILE: home, TEMP: home, TMP: home,
    CODEX_HOME: codex, CLAUDE_CONFIG_DIR: join(home, '.claude'), LANG: 'en', ...testEnv }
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
    assert.match(result.stdout, /LOCK_STUCK/)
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
  assert.equal(launcher.stderr === direct.stderr, true)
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
    assert.equal(plain.stdout.split(/\r?\n/).filter(line => line.includes('SERVER_OLDER')).length, 1)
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
    assert.ok(result.stdout.includes(strings.doctor.lastHookRun))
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
  const unversioned = readChecks(f.doctor('--json'), 0)
  assert.ok(unversioned.some(check => check.check === 'claude' && check.status === 'not-checked'))
  const version = version => writeFileSync(registry, JSON.stringify({ plugins: { 'agent-board@agent-board': [{ version }] } }))
  version('0.25.0')
  const checks = readChecks(f.doctor('--json'), 1)
  assert.ok(checks.some(check => check.code === 'CLAUDE_RUN' && check.fixVersion === '0.26.0' && check.count === 1))
  version('0.26.0')
  const fixed = readChecks(f.doctor('--json'), 0)
  assert.ok(fixed.some(check => check.check === 'claude' && check.status === 'ok'))
  assert.ok(fixed.every(check => check.code !== 'CLAUDE_RUN'))
})

test('a torn progress.md is named', t => {
  const f = fixture(t)
  const torn = `## synthetic\n<!-- auto session=${session} agent=cursor state=working updated=${updated} -->\n### Synthetic task\n<!-- /auto ses`
  writeFileSync(f.progress, torn)
  writeFileSync(join(f.data, 'progress-questions.json'), '{"version":1,')
  writeFileSync(join(f.data, 'progress-answered.json'), '\0')
  expired(join(f.data, 'progress-settings.json.agent-board.lock'), owner(2 ** 31 - 1))
  expired(join(f.data, 'progress.md.999.aaa.board-tmp'), 'synthetic crash leftover')
  const checks = readChecks(f.doctor('--json'), 1)
  assert.ok(checks.some(check => check.code === 'TORN_FILE' && check.file.endsWith('progress.md')))
  assert.ok(checks.some(check => check.code === 'TORN_FILE' && check.file.endsWith('progress-questions.json')))
  assert.ok(checks.some(check => check.code === 'NUL_BYTES' && check.file.endsWith('progress-answered.json')))
  assert.ok(checks.some(check => check.code === 'SETTINGS_LOCK_STALE'))
  assert.ok(checks.some(check => check.code === 'TEMP_LEFTOVER' && check.count === 1))
  assert.equal(readFileSync(f.progress, 'utf8'), torn)
})
