import assert from 'node:assert/strict'
import { fork, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { BOARD_SCRIPT } from '../hooks/board-script.ts'
import { setupPrograms } from './helpers/setup-programs.mjs'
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

const fixture = (t, { timeout = 4000, testEnv = {}, testSource = '' } = {}) => {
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
  writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, codexRoot: data, lang: 'en' })}\n${testSource ? `${testSource}\n` : ''}${BOARD_SCRIPT}`)
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PATH: '', HOME: home, USERPROFILE: home,
    CODEX_HOME: codex, CLAUDE_CONFIG_DIR: join(home, '.claude'), LANG: 'en', ...testEnv }
  const cli = (args, entry = script, nodeArgs = []) => spawnSync(process.execPath, [...nodeArgs, entry, ...args], { cwd: home, env, encoding: 'utf8', timeout, windowsHide: true })
  return { home, data, progress, lock, cli, codex, script, env, doctor: (...args) => cli(['--doctor', ...args]) }
}

const expired = (path, contents) => {
  writeFileSync(path, contents)
  utimesSync(path, old, old)
}
const owner = pid => JSON.stringify({ version: 1, pid, token })
const readChecks = (result, code) => {
  assert.equal(result.status, code, result.stderr)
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
  writeFileSync(join(f.codex, 'config.toml'), '# synthetic configuration\n')
  for (const agent of agents) writeFileSync(join(f.data, `install-${agent}.json`), JSON.stringify({ files: {} }))
  writeFileSync(join(f.data, 'hook-errors.log'), agents.map(agent => `${updated} ${agent} REPORTER_FAILED LOCK_BUSY\n`).join(''))
  expired(f.lock, Buffer.alloc(92))
  const at = performance.now()
  const result = f.cli(['doctor'], bin)
  assert.ok(performance.now() - at <= 3000)
  assert.equal(result.status, 1, result.stderr)
  const lines = result.stdout.trim().split(/\r?\n/)
  assert.ok(lines.length <= 12 && lines.every(line => /^(OK |.+ — .+ — .+)/u.test(line)))
  assert.match(result.stdout, /not checked yet \(#1823\)/)
  const checks = readChecks(f.doctor('--json'), 1)
  assert.deepEqual(checks.filter(check => check.lastHookRun !== undefined).map(check => check.agent).sort(), agents.slice().sort())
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
})

test('a failed trust check reads unknown and is not cached', async t => {
  const f = fixture(t)
  const [{ createSettingsAgents }, { EN }] = await loadSources('../scripts/settings-agents.ts', '../hooks/strings-en.ts')
  const manifest = join(f.data, 'install-codex.json')
  writeFileSync(manifest, '{invalid')
  const args = ['--home', f.home, '--data-dir', f.data, '--codex-dir', f.codex]
  const control = createSettingsAgents({ args, progress: f.progress, script: f.script, words: () => EN, readProgress: () => '' })
  const row = async () => (await control.rows()).find(agent => agent.agent === 'codex')
  assert.equal((await row()).state, EN.localSummary.trustUnknown)
  const checks = readChecks(f.doctor('--json'), 2)
  assert.ok(checks.some(check => check.agent === 'codex' && check.trust === 'unknown'))
  unlinkSync(manifest)
  assert.equal((await row()).state, EN.settingsAgentNotSetUp)
})

test('a Codex install whose hooks Codex reports trusted gives exit 0', t => {
  const f = fixture(t, { timeout: 30_000, testEnv: { AGENT_BOARD_TEST_PID: String(process.pid), AGENT_BOARD_DOCTOR_TRUST_MS: '20000' } })
  const mock = setupPrograms(f.home, {}, ['codex'])
  const executable = join(f.home, 'synthetic bin', process.platform === 'win32' ? 'codex.cmd' : 'codex')
  const groups = { Stop: { hooks: [{ command: 'synthetic reporter' }] } }
  writeFileSync(join(f.data, 'install-codex.json'), JSON.stringify({ files: {}, groups }))
  writeFileSync(join(f.codex, 'hooks.json'), JSON.stringify({ hooks: { Stop: [groups.Stop] } }))
  const config = join(f.codex, 'config.toml')
  const toml = '[hooks.state.synthetic-0]\ntrusted_hash = "sha256:' + 'a'.repeat(64) + '"\n'
  const approval = join(f.codex, 'synthetic-trust.json')
  writeFileSync(config, toml)
  writeFileSync(approval, '{}')
  const args = ['doctor', '--json', '--codex-bin', executable]
  const checks = readChecks(f.cli(args, bin), 0)
  assert.ok(checks.some(check => check.agent === 'codex' && check.trust === 'trusted' && check.status === 'ok'))
  assert.deepEqual(mock.calls().flatMap(call => call.method ?? []), ['initialize', 'initialized', 'hooks/list'])
  assert.equal(readFileSync(config, 'utf8'), toml)
  const direct = readChecks(f.doctor('--json', '--codex-bin', executable), 0)
  assert.ok(direct.some(check => check.agent === 'codex' && check.trust === 'trusted' && check.status === 'ok'))

  unlinkSync(approval)
  const untrusted = readChecks(f.cli(args, bin), 1)
  assert.ok(untrusted.some(check => check.agent === 'codex' && check.trust === 'untrusted' && check.code === 'HOOKS_UNTRUSTED'))
})

test('a server running older code than the installed script is named', async t => {
  const f = fixture(t)
  const [{ diagnose, doctorOutput }, { EN }] = await loadSources('../scripts/doctor.ts', '../hooks/strings-en.ts')
  const ctx = { ...f, now: Date.now(), words: EN, claude: join(f.home, '.claude'), owner: () => 'alive', trust: async () => 'unknown',
    fs: { read: () => null, list: () => [], mtime: () => null }, versions: { script: '0.25.1', launcher: '0.26.0' } }
  const checks = await diagnose({ ...ctx, server: async () => ({ state: 'running', version: '0.24.0' }) })
  assert.ok(checks.some(check => check.code === 'SERVER_OLDER' && check.server === '0.24.0'))
  const lines = doctorOutput(checks, EN, false).text.split('\n').filter(line => line.includes('SERVER_OLDER'))
  assert.equal(lines.length, 1)
  const missing = await diagnose({ ...ctx, server: async () => ({ state: 'gone' }) })
  assert.ok(missing.some(check => check.code === 'STALE_ADDRESS'))
})

test('a burst of hook errors is counted by agent and code', t => {
  const f = fixture(t)
  const earlier = '2026-11-26T11:59:00.000Z'
  writeFileSync(join(f.data, 'hook-errors.log'), `${`${earlier} codex REPORTER_FAILED LOCK_BUSY\n`.repeat(197)}${updated} codex REPORTER_FAILED LOCK_BUSY\n${updated} cursor REPORTER_FAILED LOCK_BUSY\n${updated} codex REPORTER_TIMEOUT\n`)
  const checks = readChecks(f.doctor('--json'), 1)
  assert.ok(checks.some(check => check.agent === 'codex' && check.code === 'REPORTER_FAILED LOCK_BUSY' && check.count === 198 && check.lastAt === updated))
  assert.ok(checks.some(check => check.agent === 'cursor' && check.code === 'REPORTER_FAILED LOCK_BUSY' && check.count === 1))
  assert.ok(checks.some(check => check.agent === 'codex' && check.code === 'REPORTER_TIMEOUT' && check.count === 1))
  assert.ok(checks.some(check => check.check === 'saves' && check.code === 'LOCK_BUSY' && check.file.endsWith('progress.md')))
})

test('a run-marked desktop Claude record is named with its fixing version', t => {
  const f = fixture(t)
  writeFileSync(f.progress, `## synthetic\n<!-- auto session=${session} agent=claude state=working updated=${updated} origin=run -->\n### Synthetic Claude desktop Code tab\n- [~] Review the sample\n<!-- /auto session=${session} -->\n`)
  const checks = readChecks(f.doctor('--json'), 1)
  assert.ok(checks.some(check => check.code === 'CLAUDE_RUN' && check.fixVersion === '0.26.0' && check.count === 1))
  const plugins = join(f.home, '.claude', 'plugins')
  mkdirSync(plugins, { recursive: true })
  writeFileSync(join(plugins, 'installed_plugins.json'), JSON.stringify({ plugins: { 'agent-board@agent-board': [{ version: '0.26.0' }] } }))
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

const fixFixture = (t, hook = '', isTrusted = true) => fixture(t, {
  testEnv: { AGENT_BOARD_TEST_PID: isTrusted ? String(process.pid) : '0' },
  testSource: `
    import { unlinkSync as testUnlink, writeFileSync as testWrite } from 'node:fs'
    const liveOwner = JSON.stringify({ version: 1, pid: process.ppid, token: ${JSON.stringify(token)} })
    const lock = globalThis.AGENT_BOARD.path + '.agent-board-lock'
    const deny = () => { throw Object.assign(new Error('private ${session} ${token}'), { code: 'EACCES' }) }
    globalThis.agentBoardDoctorTest = (stage, file) => { ${hook} }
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

test('--fix leaves a lock younger than the stale time', t => {
  const f = fixture(t)
  writeFileSync(f.lock, Buffer.alloc(92))
  const before = snapshot(f.home)
  const result = fixJson(f.doctor('--fix', '--json'), 0)
  assert.ok(result.checks.some(check => check.check === 'lock' && check.owner === 'unreadable' && check.ageMs < 30_000))
  assert.deepEqual(result.repairs.planned, [])
  assert.deepEqual(snapshot(f.home), before)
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

test('two --fix runs at once leave one aside file and both exit 0', { timeout: 15_000 }, async t => {
  const f = fixFixture(t, `if (stage === 'planned') return new Promise(resolve => {
    process.once('message', resolve)
    process.send('planned')
  })`)
  expired(f.lock, Buffer.alloc(92))
  const children = []
  const start = () => new Promise((resolve, reject) => {
    const child = fork(f.script, ['--doctor', '--fix', '--json'], { cwd: f.home, env: f.env, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'], timeout: 8000 })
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
  const results = (await Promise.all([start(), start()])).map(result => fixJson(result, 0))
  assert.deepEqual(results.map(result => result.repairs.planned.length), [1, 1])
  assert.ok(results.some(result => result.repairs.results[0].status === 'moved'))
  assert.ok(results.some(result => ['gone', 'inUse'].includes(result.repairs.results[0].status)))
  assert.deepEqual(results.map(result => result.probe.status).sort(), ['notRun', 'passed'])
  assert.deepEqual(asideBytes(f.lock), [Buffer.alloc(92)])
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
  const temp = join(f.data, 'progress.md.999.aaa.board-tmp')
  expired(f.lock, Buffer.alloc(92))
  expired(temp, 'old temporary bytes')
  const result = fixJson(f.doctor('--fix', '--json'), 1)
  assert.deepEqual(result.repairs.results.map(entry => [entry.code, entry.status]), [['LOCK_STUCK', 'failed'], ['TEMP_LEFTOVER', 'moved']])
  assert.deepEqual(readFileSync(f.lock), Buffer.alloc(92))
  assert.deepEqual(asideBytes(temp), [Buffer.from('old temporary bytes')])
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
  const older = [join(f.data, 'progress.md.999.aaa.board-tmp'), join(f.data, 'hook-errors.log.123.tmp'), join(inbox, 'test.tmp')]
  const fresh = join(f.data, 'progress.md.999.bbb.board-tmp')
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
  const f = fixture(t)
  writeFileSync(f.progress, `## synthetic\n<!-- auto session=${session} agent=claude state=working updated=${updated} origin=run -->\n### Desktop tab\n<!-- /auto session=${session} -->\n`)
  writeFileSync(join(f.data, 'install-codex.json'), JSON.stringify({ files: {}, groups: {} }))
  const config = join(f.home, 'hooks.json')
  writeFileSync(config, JSON.stringify({ hooks: {} }))
  writeFileSync(join(f.data, 'install-cursor.json'), JSON.stringify({ files: {}, groups: { stop: { command: 'synthetic' } }, config }))
  const before = snapshot(f.home)
  const result = f.doctor('--fix')
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stdout, /Not repaired here — CLAUDE_RUN .* — .*0\.26\.0/)
  assert.match(result.stdout, /Not repaired here — HOOKS_UNTRUSTED .* — .*approv/i)
  assert.match(result.stdout, /Not repaired here — HOOKS_MISSING cursor — Run agent-board setup/)
  assert.deepEqual(snapshot(f.home), before)

  const [{ fixDoctor }, { EN }] = await loadSources('../scripts/doctor-fix.ts', '../hooks/strings-en.ts')
  const context = { ...f, now: Date.now(), words: EN, claude: join(f.home, '.claude'), owner: () => 'alive', trust: async () => 'unknown',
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
    const temp = join(f.data, `progress.${session}.${token}.board-tmp`)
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
