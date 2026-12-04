import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PATH: '', HOME: home, USERPROFILE: home,
    CODEX_HOME: codex, CLAUDE_CONFIG_DIR: join(home, '.claude'), LANG: 'en', ...testEnv }
  const cli = (args, entry = script, nodeArgs = []) => spawnSync(process.execPath, [...nodeArgs, entry, ...args], { cwd: home, env, encoding: 'utf8', timeout, windowsHide: true })
  return { home, data, progress, lock, cli, codex, script, doctor: (...args) => cli(['--doctor', ...args]) }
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
