import { codexHomes } from './helpers/codex-env.mjs'
import { placedIn, refuseFlush, saveDuringFlush, watchPlaced } from './helpers/flushed-writes.mjs'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { after, test as nodeTest } from 'node:test'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { RELEASE_0_20_5 } from './fixtures/released.ts'
import { bundleFromDir, bundleFromRef } from '../scripts/bundle-text.mjs'
import { generatedHookCommand } from './fixtures/generated-hook-command.mjs'
import { partTest } from '../scripts/ci-impact.mjs'
import { endWaiter } from './helpers/end-waiter.mjs'

// CI's board jobs run this file in parts, each part its share of the tests: whole, it took 101-179 s on Windows and
// sat in one part beside that part's share of codex-local, which then ran over its 480 s (#1741).
const test = partTest(nodeTest)

const bundle = bundleFromDir(new URL('..', import.meta.url))
const fixture = async fn => {
  const home = mkdtempSync(join(tmpdir(), 'legacy-connect-'))
  const script = join(home, 'worker.mjs')
  const progress = join(home, 'data-a', 'progress.md')
  const config = join(home, '.codex', 'hooks.json')
  const control = join(home, '.agent-board', 'legacy-connect.json')
  const lock = join(home, '.agent-board', 'install.lock')
  mkdirSync(join(home, '.codex'))
  const foreign = { private: 'NEVER_STAGE_SECRET', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'foreign-command' }] }] } }
  writeFileSync(config, JSON.stringify(foreign))
  writeFileSync(script, bundle)
  const request = (mode, extra = {}) => ({ mode, home, progress, lang: 'en', node: process.version, codexExecutable: join(home, 'missing-control.exe'), ...extra })
  const command = (value, options = {}) => spawnSync(process.execPath, [script, '--legacy-connect-request', JSON.stringify(value)], { encoding: 'utf8', windowsHide: true, timeout: 10000, env: { ...process.env, HERMES_HOME: join(home, '.hermes') }, ...options })
  const run = value => {
    const result = command(value)
    assert.equal(result.status, 0, result.stderr + result.stdout)
    return JSON.parse(result.stdout)
  }
  try { return await fn({ home, script, progress, config, control, lock, foreign, request, command, run }) }
  finally { rmSync(home, { recursive: true, force: true }) }
}

const taggedBoards = new Map()

const originalForeignHermes = mode => fixture(async f => {
  const folder = join(f.home, '.hermes')
  mkdirSync(folder)
  const config = join(folder, 'config.yaml')
  const original = 'model: synthetic\nhooks:\n  post_tool_call:\n    - {command: "node ./tools/progress-hook.mjs --hook-version 1 --hook-event post_tool_call --plan-event --agent hermes --progress-file ./synthetic-progress.md", matcher: external, timeout: 5}\n    - {command: "node ./tools/keep-this.mjs", matcher: terminal, timeout: 5}\n'
  writeFileSync(config, original)
  f.run(f.request(mode))
  const after = readFileSync(config, 'utf8')
  for (const line of original.split('\n').filter(line => line.includes('command:'))) assert.ok(after.includes(line), `${mode} must preserve the original foreign hook and its metadata`)
  if (mode === 'remove') assert.equal(after, original, 'Without an installation, removal must not alter the foreign config')
})

test('Hermes legacy connect preserves the original foreign-hook reproduction', () => originalForeignHermes('connect'))
test('Hermes legacy probe preserves the original foreign-hook reproduction', () => originalForeignHermes('auto'))
test('Hermes legacy removal without an installation preserves the original foreign-hook reproduction', () => originalForeignHermes('remove'))

test('a malformed remembered Codex approval makes the connect state invalid', () => fixture(async f => {
  f.run(f.request('connect'))
  const state = JSON.parse(readFileSync(f.control, 'utf8'))
  for (const approval of [null, [], true, {}, { source: 'relative/hooks.json', sourceHash: 'a'.repeat(64) }, { source: f.config, sourceHash: 'A'.repeat(64) }, { source: f.config, sourceHash: 'a'.repeat(63) }, { source: f.config, sourceHash: 1 }, { source: f.config, sourceHash: 'a'.repeat(64), configHash: 'A'.repeat(64) }, { source: f.config, sourceHash: 'a'.repeat(64), configHash: 'a'.repeat(63) }, { source: f.config, sourceHash: 'a'.repeat(64), configHash: 1 }, ...[null, [], { path: 'relative/codex.exe', size: 1, mtime: 1 }, { path: f.config, size: -1, mtime: 1 }, { path: f.config, size: 1.5, mtime: 1 }, { path: f.config, size: 1, mtime: '1' }].map(binary => ({ source: f.config, sourceHash: 'a'.repeat(64), configHash: null, binary }))]) {
    writeFileSync(f.control, JSON.stringify({ ...state, codexApproval: approval }))
    const result = f.command(f.request('status'))
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /INVALID_CONNECT_STATE/)
    assert.deepEqual(JSON.parse(readFileSync(f.control, 'utf8')).codexApproval, approval)
  }
}))

test('a connect record with a flat Codex worker list loads as no record', () => fixture(async f => {
  f.run(f.request('connect'))
  const state = JSON.parse(readFileSync(f.control, 'utf8'))
  writeFileSync(f.control, JSON.stringify({ ...state, codexCommands: ['synthetic-worker-command'] }))
  assert.equal(f.run(f.request('status')).state.codexCommands, undefined)
  writeFileSync(f.control, JSON.stringify({ ...state, codexCommands: { 'relative/hooks.json': ['synthetic-worker-command'] } }))
  const result = f.command(f.request('status'))
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /INVALID_CONNECT_STATE/)
}))

const dataRootHosts = f => {
  for (const dir of ['.gemini/antigravity', '.cursor', '.hermes', '.grok', '.config/opencode', '.config/muse', '.openclaw']) mkdirSync(join(f.home, dir), { recursive: true })
  const progress = join(f.home, '.claude', 'progress.md')
  f.run(f.request('connect', { progress, openclawVersion: '2026.10.1' }))
  return progress
}
// A board path with characters such as `~` (a Windows short name, as on CI runners) is written
// into skills and commands as code points; read those back before looking for a folder name.
const decoded = text => text.replace(/String\.fromCodePoint\(([\d,]+)\)/g, (_, codes) => String.fromCodePoint(...codes.split(',').map(Number)))
const snapshot = directory => Object.fromEntries(readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
  const path = join(directory, entry.name)
  return entry.isDirectory() ? Object.entries(snapshot(path)) : [[path, readFileSync(path, 'utf8')]]
}))

// The folder whose presence makes setup find each agent, and the environment setup and the connect run in: every agent's
// home inside the test's own home.
const SETUP_SIGNS = {
  codex: '.codex', cursor: '.cursor', opencode: '.config/opencode', gemini: '.gemini', antigravity: '.gemini/antigravity',
  grok: '.grok/sessions', muse: '.config/muse', hermes: '.hermes', openclaw: '.openclaw', deepseek: '.dsh',
}
const setupEnv = home => ({
  ...process.env, HOME: home, USERPROFILE: home, LANG: 'en', AGENT_BOARD_SETUP_COMMAND: '',
  APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'),
  CLAUDE_CONFIG_DIR: join(home, '.claude'), CLAUDE_PROGRESS_FILE: '',
  ...codexHomes(join(home, '.codex')), GROK_HOME: join(home, '.grok'), HERMES_HOME: join(home, '.hermes'),
  XDG_CONFIG_HOME: join(home, '.config'), OPENCODE_CONFIG_DIR: join(home, '.config', 'opencode'),
  OPENCLAW_STATE_DIR: join(home, '.openclaw'), DSH_HOME: join(home, '.dsh'),
  // Else a removal on Linux also takes the empty message folders of other tests out of the shared one (#2904).
  XDG_RUNTIME_DIR: '',
})

// Keep setup and the probe in separate processes, outside the source checkout, as the
// installed plugin runs them. The target was absent from the first connect's scope.
const withSetup = (agent, check, setupArgs = home => []) => fixture(async f => {
  const dirs = agent === 'codex' ? { codex: join(f.home, 'absent-codex') } : undefined
  if (agent === 'codex') mkdirSync(join(f.home, '.cursor'))
  const initial = f.run(f.request('connect', { dirs }))
  assert.ok(initial.state.setup.agents.some(one => one.hook === 'configured'))
  assert.equal(initial.state.setup.agents.some(one => one.agent === agent), false)
  mkdirSync(join(f.home, SETUP_SIGNS[agent]), { recursive: true })
  const env = setupEnv(f.home)
  const installed = spawnSync(process.execPath, [resolve('scripts/setup-agent.mjs'), '--home', f.home, '--agent', agent, '--apply', '--json', ...setupArgs(f.home)], {
    cwd: f.home, env, encoding: 'utf8', windowsHide: true, timeout: 30000,
  })
  assert.equal(installed.status, 0, installed.stderr + installed.stdout)
  assert.equal(JSON.parse(installed.stdout).plans[0].managedBy, undefined)
  const recordFile = join(setupArgs(f.home)[1] ?? join(f.home, '.agent-board'), `install-${agent}.json`)
  assert.ok(existsSync(recordFile))
  const owned = Object.keys(JSON.parse(readFileSync(recordFile, 'utf8')).files)
  assert.ok(owned.length > 0)
  const run = (mode, lang = 'en') => {
    const result = f.command(f.request(mode, { lang, openclawVersion: '2026.10.1' }), { cwd: f.home, env })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    return JSON.parse(result.stdout)
  }
  const setup = script => {
    const done = spawnSync(process.execPath, script === 'apply' ? [resolve('scripts/setup-agent.mjs'), '--home', f.home, '--agent', agent, '--apply', '--json'] : [join(f.home, '.agent-board', 'agent-board.mjs'), '--codex-remove', '--agent', agent, '--apply'], {
      cwd: f.home, env, encoding: 'utf8', windowsHide: true, timeout: 30000,
    })
    assert.equal(done.status, 0, done.stderr + done.stdout)
  }
  await check({ f, env, run, setup, recordFile, owned, before: snapshot(f.home) })
})
const setupThenProbe = agent => withSetup(agent, ({ f, run, owned, before }) => {
  // Status must identify the installer even before the next probe refreshed its record.
  assert.equal(run('status').state.setup.agents.find(one => one.agent === agent).hook, 'setup')
  for (const mode of ['auto', 'connect']) {
    const output = run(mode)
    const status = output.state.setup.agents.find(one => one.agent === agent)
    assert.equal(status.hook, 'setup', agent)
    assert.equal(status.board, 'none', agent)
    assert.match(output.result.text, new RegExp(`${status.label}: managed by setup`))
    assert.equal(output.result.problems.some(one => one.key.startsWith('preserved:')), false, agent)
    assert.equal(output.result.done.includes(status.label), false)
    for (const file of owned) assert.equal(readFileSync(file, 'utf8'), before[file], `${mode}: ${file}`)
    for (const [file, text] of Object.entries(snapshot(f.home))) {
      if (file.startsWith(join(f.home, '.agent-board'))) continue
      assert.equal(text, before[file], `${mode}: unexpected host change ${file}`)
    }
  }
  // One agent proves every language; the others prove the same strings once, in
  // English. Language rendering itself is covered by the string-table tests.
  const langs = agent === 'codex' ? ['en', 'zh-TW', 'zh-CN'] : ['en']
  for (const lang of langs) {
    const state = run('status', lang).state.setup
    assert.equal(state.agents.find(one => one.agent === agent).hook, 'setup')
    const { text } = run('connect', lang).result
    assert.match(text, /managed by setup|由 setup 管理/)
    // The plugin's own agents are named by the first line, so the reply does not list them again (#2359).
    assert.doesNotMatch(text, /Connected by the plugin: |由(?:外掛|插件)連?连?接：/)
    assert.equal(state.problems.some(one => one.key === `missingBoard:${agent}` || agent === 'codex' && one.key === 'codex:approval'), false)
  }
  if (agent === 'grok') {
    assert.ok(existsSync(join(f.home, '.grok', 'hooks', 'agent-board-local.json')))
    assert.equal(existsSync(join(f.home, '.grok', 'hooks', 'agent-board.json')), false)
    assert.equal(existsSync(join(f.home, '.grok', 'hooks', 'progress-pane.json')), false)
  }
  run('remove')
  for (const file of owned) assert.equal(readFileSync(file, 'utf8'), before[file], `remove: ${file}`)
})

test('a connector probe leaves Grok with only the setup hook and reports its installer', () => setupThenProbe('grok'))
test('a connector probe leaves Hermes with only the setup hooks and reports its installer', () => setupThenProbe('hermes'))

// Setup no longer installs Gemini CLI (#1327); the connector's own Gemini tests are below.
const BOTH_INSTALLERS = ['codex', 'cursor', 'opencode', 'grok', 'muse', 'hermes', 'openclaw']
test('connect and automatic probes leave setup managed agents unchanged', async t => {
  for (const agent of BOTH_INSTALLERS) await t.test(agent, () => setupThenProbe(agent))
})

// A computer an earlier build reached: the probe added its hook because it did not read setup's record.
const withBothHooks = (agent, check) => withSetup(agent, async ({ f, run, recordFile, owned, before }) => {
  const record = readFileSync(recordFile, 'utf8')
  unlinkSync(recordFile)
  const hooked = run('connect')
  assert.equal(hooked.state.setup.agents.find(one => one.agent === agent).hook, 'configured', agent)
  writeFileSync(recordFile, record)
  await check({ f, run, recordFile, owned, before })
})

test('a probe removes a prior Hermes plugin hook beside the setup hook', () => withBothHooks('hermes', ({ f, run, owned, before }) => {
  const output = run('auto')
  assert.equal(output.state.setup.agents.find(one => one.agent === 'hermes').hook, 'setup')
  for (const file of owned) assert.equal(readFileSync(file, 'utf8'), before[file])
  assert.equal(readFileSync(join(f.home, '.hermes', 'config.yaml'), 'utf8'), before[join(f.home, '.hermes', 'config.yaml')])
}))

test('a probe retires a lone Hermes plugin plan hook beside the setup hooks', () => withBothHooks('hermes', ({ f, run }) => {
  const config = join(f.home, '.hermes', 'config.yaml')
  const partial = readFileSync(config, 'utf8').split('\n').filter(line => !line.includes('progress-report.')).join('\n')
  assert.match(partial, /progress-hook\.mjs/)
  writeFileSync(config, partial)
  assert.equal(run('auto').state.setup.agents.find(one => one.agent === 'hermes').hook, 'setup')
  const after = readFileSync(config, 'utf8')
  assert.doesNotMatch(after, /progress-hook\.mjs/)
  assert.match(after, /agent-board-hook\.mjs/)
}))

test('a probe takes out the hook an earlier probe left beside the setup hook', async t => {
  for (const agent of BOTH_INSTALLERS) await t.test(agent, () => withBothHooks(agent, ({ f, run, owned, before }) => {
    const output = run('auto')
    assert.equal(output.state.setup.agents.find(one => one.agent === agent).hook, 'setup', agent)
    assert.equal(output.result.problems.some(one => one.key.startsWith('preserved:')), false, agent)
    for (const file of owned) assert.equal(readFileSync(file, 'utf8'), before[file], `${agent}: ${file}`)
    const after = snapshot(f.home)
    for (const [file, text] of Object.entries(before)) {
      if (!file.startsWith(join(f.home, '.agent-board'))) assert.equal(after[file], text, `${agent}: ${file}`)
    }
    for (const [file, text] of Object.entries(after)) {
      if (!(file in before) && !file.startsWith(join(f.home, '.agent-board'))) assert.doesNotMatch(text, /progress-report|progress-hook|const INBOX =/, `${agent}: ${file}`)
    }
  }))
})

// Antigravity shares ~/.gemini with Gemini CLI, which the connector may still connect, so it has its own test.
test('a setup managed Antigravity is reported and keeps the setup files', () => withSetup('antigravity', ({ run, owned, before }) => {
  for (const mode of ['status', 'auto', 'connect']) {
    assert.equal(run(mode).state.setup.agents.find(one => one.agent === 'antigravity').hook, 'setup', mode)
    for (const file of owned) assert.equal(readFileSync(file, 'utf8'), before[file], `${mode}: ${file}`)
  }
}))

test('a probe takes out the Antigravity hook of an earlier connect', () => withSetup('antigravity', ({ f, run, setup, recordFile }) => {
  const config = join(f.home, '.gemini', 'config', 'hooks.json')
  const record = readFileSync(recordFile, 'utf8')
  writeFileSync(config, '{}')
  unlinkSync(recordFile)
  run('connect')
  assert.match(readFileSync(config, 'utf8'), /"agent-board"/)
  writeFileSync(recordFile, record)
  run('auto')
  assert.doesNotMatch(readFileSync(config, 'utf8'), /"agent-board"/)
  setup('apply')
  const hooks = readFileSync(config, 'utf8')
  assert.match(hooks, /"agent-board-local"/)
  assert.doesNotMatch(hooks, /"agent-board"/)
}))

test('an Antigravity config that cannot be parsed is named, and its worker stays', () => withSetup('antigravity', ({ f, run, recordFile, owned }) => {
  const config = join(f.home, '.gemini', 'config', 'hooks.json')
  const record = readFileSync(recordFile, 'utf8')
  writeFileSync(config, '{}')
  unlinkSync(recordFile)
  run('connect')
  writeFileSync(recordFile, record)
  const text = `// note\n${readFileSync(config, 'utf8')}`
  writeFileSync(config, text)
  for (const mode of ['auto', 'remove']) {
    assert.ok(run(mode).result.problems.some(one => one.key === `removeFailed:${config}`), mode)
    assert.equal(readFileSync(config, 'utf8'), text, mode)
    for (const file of owned) assert.ok(existsSync(file), `${mode} ${file}`)
  }
}))

test('removing the connector names OpenClaw once', () => withBothHooks('openclaw', ({ run }) => {
  assert.deepEqual(run('remove').result.done.filter(label => label === 'OpenClaw'), ['OpenClaw'])
}))

test('a hook that cannot be taken out is named, and the other agents still connect', { skip: process.getuid?.() === 0 ? 'root ignores the read-only folder this test needs' : false }, () => withBothHooks('codex', ({ f, run }) => {
  const config = join(f.home, '.codex', 'hooks.json')
  const lock = isLocked => process.platform === 'win32'
    ? execFileSync('attrib', [isLocked ? '+R' : '-R', config])
    : chmodSync(join(f.home, '.codex'), isLocked ? 0o555 : 0o755)
  lock(true)
  try {
    mkdirSync(join(f.home, '.grok', 'sessions'), { recursive: true })
    const output = run('auto')
    assert.equal(output.state.setup.agents.find(one => one.agent === 'grok').hook, 'configured')
    assert.ok(output.result.problems.some(one => one.key === `removeFailed:${config}`))
  } finally {
    lock(false)
  }
  run('auto')
  assert.doesNotMatch(readFileSync(config, 'utf8'), /progress-report/)
}))

test('a Hermes config that cannot be changed keeps the worker and board script until a later remove succeeds', { skip: process.getuid?.() === 0 ? 'root ignores the read-only folder this test needs' : false }, () => withBothHooks('hermes', ({ f, run }) => {
  const config = join(f.home, '.hermes', 'config.yaml')
  const worker = join(dirname(f.progress), 'progress-hook.mjs')
  const board = join(dirname(f.progress), 'agent-board.mjs')
  const lock = isLocked => process.platform === 'win32'
    ? execFileSync('attrib', [isLocked ? '+R' : '-R', config])
    : chmodSync(join(f.home, '.hermes'), isLocked ? 0o555 : 0o755)
  assert.ok(existsSync(worker))
  assert.ok(existsSync(board))
  lock(true)
  try {
    const output = run('remove')
    assert.ok(output.result.problems.some(one => one.key === `removeFailed:${config}`))
    assert.ok(output.result.problems.some(one => one.key.startsWith('boardRetained:')))
    assert.ok(existsSync(worker))
    assert.ok(existsSync(board))
  } finally {
    lock(false)
  }
  run('remove')
  assert.equal(existsSync(worker), false)
  assert.equal(existsSync(board), false)
}))

// Connected at A, then a move to B that cannot write Hermes' config (#1664 review): Hermes still
// runs A's hooks, so the next connect or remove must still count them as ours. The person's own
// hooks are #1202's: one with the board's hook file name, one without.
const failedHermesMove = fn => fixture(async f => {
  mkdirSync(join(f.home, '.hermes'))
  const config = join(f.home, '.hermes', 'config.yaml')
  const foreign = [
    '    - {command: "node ./tools/progress-hook.mjs --hook-version 1 --hook-event post_tool_call --plan-event --agent hermes --progress-file ./synthetic-progress.md", matcher: external, timeout: 5}',
    '    - {command: "node ./tools/keep-this.mjs", timeout: 5}',
  ]
  writeFileSync(config, `model: synthetic\nhooks:\n  post_tool_call:\n${foreign[0]}\n  on_session_start:\n${foreign[1]}\n`)
  f.run(f.request('connect'))
  const atA = readFileSync(config, 'utf8')
  const count = (text, folder) => text.split(folder).length - 1
  assert.ok(count(atA, 'data-a') > 0, 'the first connect wrote hooks that name data-a')
  const moved = join(f.home, 'data-b', 'progress.md')
  const lock = isLocked => process.platform === 'win32'
    ? execFileSync('attrib', [isLocked ? '+R' : '-R', config])
    : chmodSync(join(f.home, '.hermes'), isLocked ? 0o555 : 0o755)
  lock(true)
  let output
  try { output = f.run(f.request('connect', { progress: moved })) } finally { lock(false) }
  assert.equal(readFileSync(config, 'utf8'), atA, 'the failed move left the config as it was')
  assert.ok(output.result.problems.length > 0, 'the failed move is named')
  return fn({ f, config, foreign, atA, moved, count })
})

const hermesDoctor = f => {
  const checked = spawnSync(process.execPath, [f.script, '--codex-doctor', '--agent', 'hermes', '--home', f.home, '--hermes-dir', join(f.home, '.hermes'), '--json'], {
    encoding: 'utf8', windowsHide: true, timeout: 10000,
    env: { ...process.env, HERMES_HOME: join(f.home, '.hermes') },
  })
  assert.equal(checked.status, 0, checked.stderr)
  return JSON.parse(checked.stdout)
}

const lockSkip = { skip: process.getuid?.() === 0 ? 'root ignores the read-only folder this test needs' : false }

test('a move that cannot write the Hermes config keeps its old data folder for Hermes', lockSkip, () => failedHermesMove(({ f, config, atA, moved }) => {
  const record = JSON.parse(readFileSync(f.control, 'utf8'))
  assert.equal(record.connectedProgress, moved)
  assert.equal(record.hermesProgress, f.progress)
  // The doctor reads that folder too, so the hooks that still name it are reported (#1664 review round 1).
  assert.equal(hermesDoctor(f).reportHook, 'connect')
  assert.equal(readFileSync(config, 'utf8'), atA, 'the doctor only reads the config')
}))

test('a retry after a failed Hermes move replaces the old hooks instead of adding a second set', lockSkip, () => failedHermesMove(({ f, config, foreign, atA, moved, count }) => {
  f.run(f.request('connect', { progress: moved }))
  const after = readFileSync(config, 'utf8')
  assert.equal(count(after, 'data-a'), 0, 'no hook names the old data folder')
  assert.equal(count(after, 'data-b'), count(atA, 'data-a'), 'one set of hooks names the new data folder')
  for (const line of foreign) assert.ok(after.includes(line), `the person's hook stays: ${line}`)
  assert.equal(JSON.parse(readFileSync(f.control, 'utf8')).hermesProgress, undefined)
}))

test('a removal after a failed Hermes move takes out the old hooks and keeps the foreign one', lockSkip, () => failedHermesMove(({ f, config, foreign, moved, count }) => {
  f.run(f.request('remove', { progress: moved }))
  const after = readFileSync(config, 'utf8')
  assert.equal(count(after, 'data-a'), 0, 'no hook names the old data folder')
  assert.equal(count(after, 'data-b'), 0, 'no hook names the new data folder')
  for (const line of foreign) assert.ok(after.includes(line), `the person's hook stays: ${line}`)
  assert.equal(JSON.parse(readFileSync(f.control, 'utf8')).hermesProgress, undefined)
}))

// #1664: a session start's own connect writes Hermes' hooks without recording a connected folder.
test('Hermes hooks a session start wrote are replaced by a later connect elsewhere and taken out by its removal', () => fixture(async f => {
  mkdirSync(join(f.home, '.hermes'))
  const config = join(f.home, '.hermes', 'config.yaml')
  const foreign = '    - {command: "node ./tools/keep-this.mjs", timeout: 5}'
  writeFileSync(config, `model: synthetic\nhooks:\n  on_session_start:\n${foreign}\n`)
  f.run(f.request('auto'))
  const atA = readFileSync(config, 'utf8')
  const count = (text, folder) => text.split(folder).length - 1
  assert.ok(count(atA, 'data-a') > 0, 'the session start wrote hooks that name data-a')
  assert.equal(JSON.parse(readFileSync(f.control, 'utf8')).hermesProgress, f.progress, 'the session start records the folder it wrote for Hermes')
  assert.equal(hermesDoctor(f).reportHook, 'connect', 'the doctor finds the hooks the session start wrote')
  const moved = join(f.home, 'data-b', 'progress.md')
  f.run(f.request('connect', { progress: moved }))
  const atB = readFileSync(config, 'utf8')
  assert.equal(count(atB, 'data-a'), 0, 'no hook names the old data folder')
  assert.equal(count(atB, 'data-b'), count(atA, 'data-a'), 'one set of hooks names the new data folder')
  f.run(f.request('remove', { progress: moved }))
  const after = readFileSync(config, 'utf8')
  assert.equal(count(after, 'data-a') + count(after, 'data-b'), 0, 'the removal leaves no hook of ours')
  assert.ok(after.includes(foreign), "the person's hook stays")
}))

test('a config that cannot be parsed is named when its hook cannot be taken out', () => withBothHooks('muse', ({ f, run }) => {
  const config = join(f.home, '.config', 'muse', 'settings.json')
  writeFileSync(config, `// mine\n${readFileSync(config, 'utf8')}`)
  for (const mode of ['auto', 'remove']) assert.ok(run(mode).result.problems.some(one => one.key === `removeFailed:${config}`), mode)
}))

test('a probe leaves a setup managed config with nothing of ours as it is', () => withSetup('cursor', ({ f, run }) => {
  const config = join(f.home, '.cursor', 'hooks.json')
  const saved = JSON.parse(readFileSync(config, 'utf8'))
  const text = JSON.stringify({ ...saved, hooks: { ...saved.hooks, PersonEvent: [] } }, null, 4)
  writeFileSync(config, text)
  run('auto')
  assert.equal(readFileSync(config, 'utf8'), text)
}))

test('which agents setup manages is read each time and never stored', () => withSetup('grok', ({ f, run, setup }) => {
  run('auto')
  assert.equal(JSON.parse(readFileSync(f.control, 'utf8')).setup.agents.some(one => one.hook === 'setup'), false)
  setup('remove')
  assert.equal(run('status').state.setup.agents.some(one => one.agent === 'grok'), false)
}))

test('status names a setup managed agent before any probe', () => fixture(async f => {
  mkdirSync(join(f.home, '.grok', 'sessions'), { recursive: true })
  mkdirSync(join(f.home, '.agent-board'), { recursive: true })
  const record = join(f.home, '.agent-board', 'install-grok.json')
  writeFileSync(record, JSON.stringify({ config: join(f.home, '.grok', 'hooks', 'agent-board-local.json') }))
  assert.equal(f.run(f.request('status')).state.setup.agents.find(one => one.agent === 'grok').hook, 'setup')
  writeFileSync(record, '{}')
  assert.notEqual(f.run(f.request('status')).state.setup?.agents.find(one => one.agent === 'grok')?.hook, 'setup')
}))

test('a setup record for another host folder leaves the connector to connect this one', () => withSetup('codex', ({ f, env, recordFile }) => {
  const other = join(f.home, 'other-codex')
  mkdirSync(other)
  const main = join(f.home, '.codex', 'hooks.json')
  const saved = readFileSync(main, 'utf8')
  assert.ok(JSON.parse(readFileSync(recordFile, 'utf8')).config)
  const run = mode => {
    const result = f.command(f.request(mode, { dirs: { codex: other } }), { cwd: f.home, env })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    return JSON.parse(result.stdout)
  }
  const connected = run('connect')
  const reporter = readFileSync(join(other, 'hooks.json'), 'utf8')
  assert.equal(connected.state.setup.agents.find(one => one.agent === 'codex').hook, 'configured')
  assert.notEqual(run('auto').state.setup.agents.find(one => one.agent === 'codex').hook, 'setup')
  assert.equal(readFileSync(join(other, 'hooks.json'), 'utf8'), reporter)
  assert.notEqual(run('status').state.setup.agents.find(one => one.agent === 'codex').hook, 'setup')
  assert.equal(readFileSync(main, 'utf8'), saved)
}))

test('a setup hook still leads to the record in its data folder however its path is quoted', () => withSetup('codex', ({ f, run }) => {
  const file = join(f.home, '.codex', 'hooks.json')
  const worker = join(f.home, 'other', "it's data", 'agent-board-hook.mjs')
  const setupHook = () => run('auto').state.setup.agents.find(one => one.agent === 'codex').hook
  // As setup wrote it on this system.
  const written = readFileSync(file, 'utf8')
  assert.equal(setupHook(), 'setup')
  assert.equal(readFileSync(file, 'utf8'), written)
  // Node at a spaced path with no 8.3 name: the worker path exists only inside the base64.
  const launch = "& 'C:\\Program Files\\nodejs\\node.exe' '" + worker.replaceAll("'", "''") + "' 'SessionStart'; exit $LASTEXITCODE"
  for (const command of [
    'powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ' + Buffer.from(launch, 'utf16le').toString('base64'),
    `node "${worker}" SessionStart`,
    `node '${worker.replaceAll("'", "'\\''")}' SessionStart`,
    `node '${worker.replaceAll("'", "''")}' SessionStart`,
  ]) {
    const quoted = JSON.stringify(JSON.parse(written), (key, value) => key === 'command' ? command : value, 2)
    writeFileSync(file, quoted)
    assert.equal(setupHook(), 'setup', command)
    assert.equal(readFileSync(file, 'utf8'), quoted, command)
  }
}, home => ['--data-dir', join(home, 'other', "it's data")]))

for (const [agent, folder, parts, reporterParts] of [['codex', '.codex', ['hooks.json'], ['hooks.json']], ['grok', '.grok', ['hooks', 'agent-board-local.json'], ['hooks', 'agent-board.json']]]) {
  test(`${agent} set up with its host folder as the data folder stays setup's with its hook deleted by hand`, () => withSetup(agent, ({ f, env, recordFile }) => {
    const reporter = join(f.home, folder, ...reporterParts)
    unlinkSync(join(f.home, folder, ...parts))
    const row = request => {
      const result = f.command(f.request('auto', request), { cwd: f.home, env })
      assert.equal(result.status, 0, result.stderr + result.stdout)
      return JSON.parse(result.stdout).state.setup.agents.find(one => one.agent === agent)
    }
    assert.equal(row({ dirs: { [agent]: join(f.home, folder) } }).hook, 'setup')
    assert.equal(row({}).hook, 'setup')
    assert.equal(existsSync(reporter), false)
    // Control: the same record naming another folder says nothing about this one.
    writeFileSync(recordFile, JSON.stringify({ config: join(f.home, 'other', 'hooks.json') }))
    assert.notEqual(row({}).hook, 'setup')
    assert.ok(existsSync(reporter))
  }, home => ['--data-dir', join(home, folder)]))
}

const DATA_DIR_HOSTS = { codex: '.codex', cursor: '.cursor', muse: 'muse', grok: '.grok', opencode: 'opencode', openclaw: '.openclaw' }
for (const [agent, folder] of Object.entries(DATA_DIR_HOSTS)) {
  test(`${agent} set up with its own data folder gets no second hook`, () => withSetup(agent, ({ f, run, before }) => {
    assert.equal(run('auto').state.setup.agents.find(one => one.agent === agent).hook, 'setup')
    const host = files => Object.entries(files).filter(([file]) => file.includes(folder) && !file.includes('install-'))
    assert.deepEqual(host(snapshot(f.home)), host(before))
  }, home => ['--data-dir', join(home, 'other', 'my data')]))
  test(`${agent} with a setup record from before config gets no second hook`, () => withSetup(agent, ({ f, run, recordFile, before }) => {
    const { config, ...old } = JSON.parse(readFileSync(recordFile, 'utf8'))
    writeFileSync(recordFile, JSON.stringify(old))
    assert.equal(run('auto').state.setup.agents.find(one => one.agent === agent).hook, 'setup')
    const host = files => Object.entries(files).filter(([file]) => file.includes(folder) && !file.includes('install-'))
    assert.deepEqual(host(snapshot(f.home)), host(before))
  }))
}

test('a setup record with no config counts where the hook file names its data folder', () => withSetup('codex', ({ f, run, recordFile }) => {
  const { config, ...old } = JSON.parse(readFileSync(recordFile, 'utf8'))
  writeFileSync(recordFile, JSON.stringify(old))
  assert.equal(run('auto').state.setup.agents.find(one => one.agent === 'codex').hook, 'setup')
  const saved = readFileSync(config, 'utf8')
  writeFileSync(config, '{}')
  assert.notEqual(run('status').state.setup?.agents.find(one => one.agent === 'codex')?.hook, 'setup')
  assert.ok(saved.length > 0)
}))

test('a setup record that cannot be read is named, and nothing is added or retired', () => withBothHooks('grok', ({ f, run, recordFile }) => {
  const hook = join(f.home, '.grok', 'hooks', 'agent-board.json')
  const saved = readFileSync(hook, 'utf8')
  writeFileSync(recordFile, 'not a record')
  for (const mode of ['auto', 'status']) {
    const { result, state } = run(mode)
    assert.ok([...(result?.problems ?? []), ...(state.setup?.problems ?? [])].some(one => one.key === `setupRecord:${recordFile}`), mode)
    assert.equal(readFileSync(hook, 'utf8'), saved, mode)
  }
  rmSync(hook)
  run('auto')
  assert.equal(existsSync(hook), false)
}))

test('a setup record that cannot be read leaves Codex without fallback instructions', () => withSetup('codex', ({ f, run, recordFile }) => {
  writeFileSync(recordFile, 'not a record')
  run('auto')
  assert.equal(existsSync(join(f.home, '.codex', 'AGENTS.md')), false)
  unlinkSync(recordFile)
  run('connect')
  assert.ok(existsSync(join(f.home, '.codex', 'AGENTS.md')))
}))

for (const [agent, parts] of [['opencode', ['.config', 'opencode', 'commands', 'agent-board.md']]]) test(`${agent} remove leaves no board command naming the script it deleted`, () => withSetup(agent, ({ f, run, recordFile, owned, before }) => {
  // A record from setup beside a /board command the connector wrote.
  const command = join(f.home, ...parts)
  const record = readFileSync(recordFile, 'utf8')
  unlinkSync(recordFile)
  unlinkSync(command)
  run('connect')
  writeFileSync(recordFile, record)
  const script = join(dirname(f.progress), 'agent-board.mjs')
  assert.ok(existsSync(script))
  assert.notEqual(readFileSync(command, 'utf8'), before[command])
  const { result } = run('remove')
  assert.deepEqual(result.problems, [])
  assert.equal(existsSync(script), false)
  assert.equal(existsSync(command), false)
  for (const file of owned) if (file !== command) assert.equal(readFileSync(file, 'utf8'), before[file], file)
}))

for (const [agent, sign, parts] of [['gemini', '.gemini', ['commands', 'board.toml']], ['opencode', '.config/opencode', ['commands', 'board.md']]]) test(`a connect takes the unchanged 0.24.2 /board file of ${agent} away and leaves an edited one`, () => fixture(async f => {
  mkdirSync(join(f.home, sign), { recursive: true })
  f.run(f.request('connect'))
  const now = join(f.home, sign, 'commands', parts[1].replace('board', 'agent-board'))
  const old = join(f.home, sign, ...parts)
  assert.ok(existsSync(now), 'the connect writes /agent-board')
  // 0.24.2's connect wrote the same bytes under the old name.
  const text = readFileSync(now, 'utf8')
  writeFileSync(old, text)
  const upgraded = f.run(f.request('connect'))
  assert.deepEqual(upgraded.state.setup.problems.filter(one => one.key !== 'codex:approval'), [])
  assert.equal(existsSync(old), false)
  assert.equal(readFileSync(now, 'utf8'), text)
  writeFileSync(old, `${text}# mine\n`)
  const kept = f.run(f.request('connect'))
  assert.deepEqual(kept.state.setup.problems.filter(one => one.key !== 'codex:approval'), [])
  assert.equal(readFileSync(old, 'utf8'), `${text}# mine\n`)
  assert.equal(readFileSync(now, 'utf8'), text)
  f.run(f.request('remove'))
  assert.equal(existsSync(now), false)
  assert.equal(readFileSync(old, 'utf8'), `${text}# mine\n`)
}))

test('remove keeps a board command naming setup, and an edited one keeps the board script it runs', () => withSetup('opencode', ({ f, run, recordFile, before }) => {
  const command = join(f.home, '.config', 'opencode', 'commands', 'agent-board.md')
  const script = join(dirname(f.progress), 'agent-board.mjs')
  assert.deepEqual(run('remove').result.problems, [])
  assert.equal(readFileSync(command, 'utf8'), before[command])

  const record = readFileSync(recordFile, 'utf8')
  unlinkSync(recordFile)
  unlinkSync(command)
  run('connect')
  writeFileSync(recordFile, record)
  writeFileSync(command, readFileSync(command, 'utf8') + '# mine\n')
  run('remove')
  assert.ok(readFileSync(command, 'utf8').endsWith('# mine\n'))
  assert.ok(existsSync(script))
}))

test('setup taking over Codex takes out the connector fallback instructions and keeps the rest', () => withSetup('codex', ({ f, run, recordFile }) => {
  const instructions = join(f.home, '.codex', 'AGENTS.md')
  const record = readFileSync(recordFile, 'utf8')
  unlinkSync(recordFile)
  run('connect')
  const fallback = readFileSync(instructions, 'utf8')
  assert.match(fallback, /agent-board:start/)
  writeFileSync(instructions, 'Keep this line.\n\n' + fallback)
  writeFileSync(recordFile, record)
  const { state, result } = run('auto')
  assert.equal(state.setup.agents.find(one => one.agent === 'codex').hook, 'setup')
  assert.equal(result.problems.some(one => one.key === 'codex:approval'), false)
  assert.equal(readFileSync(instructions, 'utf8').trim(), 'Keep this line.')
}))

test('removing the connector takes out its hook and leaves the setup hook', () => withBothHooks('grok', ({ f, run, owned, before }) => {
  assert.ok(existsSync(join(f.home, '.grok', 'hooks', 'agent-board.json')))
  const { result } = run('remove')
  assert.ok(result.done.includes('Grok Build'))
  assert.equal(existsSync(join(f.home, '.grok', 'hooks', 'agent-board.json')), false)
  for (const file of owned) assert.equal(readFileSync(file, 'utf8'), before[file], file)
}))

test('a setup record with its hook deleted by hand keeps the connector out until setup removes it', () => withSetup('grok', ({ f, run, setup, recordFile }) => {
  const local = join(f.home, '.grok', 'hooks', 'agent-board-local.json'), connector = join(f.home, '.grok', 'hooks', 'agent-board.json')
  unlinkSync(local)
  assert.equal(run('auto').state.setup.agents.find(one => one.agent === 'grok').hook, 'setup')
  assert.equal(existsSync(connector), false)
  setup('apply')
  assert.ok(existsSync(local))
  assert.equal(existsSync(connector), false)
  unlinkSync(local)
  setup('remove')
  assert.equal(existsSync(recordFile), false)
  assert.equal(run('connect').state.setup.agents.find(one => one.agent === 'grok').hook, 'configured')
  assert.ok(existsSync(connector))
  assert.equal(existsSync(local), false)
}))

test("only a manual connect changes the machine's selected progress file", () => fixture(async f => {
  const progress = join(f.home, 'synced', 'progress.md')
  assert.equal(f.run(f.request('connect', { progress })).state.connectedProgress, progress)
  assert.equal(f.run(f.request('auto', { progress })).state.connectedProgress, progress)
  assert.equal(f.run(f.request('language', { boardLang: 'zh-TW' })).state.connectedProgress, progress)
  assert.equal(f.run(f.request('status')).state.connectedProgress, progress)
  const changed = f.run(f.request('connect'))
  assert.equal(changed.state.connectedProgress, f.progress)
  assert.equal(JSON.parse(readFileSync(f.control, 'utf8')).connectedProgress, f.progress)
}))

test('an automatic connect from a second data folder leaves hosts that report to another data folder alone and says so', () => fixture(async f => {
  dataRootHosts(f)
  const before = snapshot(f.home)
  const output = f.run(f.request('auto', { progress: join(f.home, 'other-root', 'progress.md') }))
  assert.deepEqual(snapshot(f.home), before)
  assert.ok(output.result.problems.some(problem => problem.message === 'connectOtherData'))
  assert.match(output.result.text, /connected to another Agent Board data folder/)
  assert.ok(!output.result.text.includes(f.home))
  assert.equal(output.result.done.length, 0)
}))

test('an automatic connect takes back hosts whose reporter was removed', () => fixture(async f => {
  const previous = dataRootHosts(f)
  const folder = join(f.home, '.claude')
  const oldBoard = readFileSync(join(folder, 'agent-board.mjs'), 'utf8')
  unlinkSync(join(folder, process.platform === 'win32' ? 'progress-report.ps1' : 'progress-report.sh'))
  const progress = join(f.home, 'other-root', 'progress.md')
  const output = f.run(f.request('auto', { progress, openclawVersion: '2026.10.1' }))
  assert.match(output.result.text, /Repaired connections whose reporting script was removed/)
  assert.ok(output.result.lines.findIndex(line => line.includes('Repaired connections')) < output.result.lines.length - 1)
  assert.equal(output.result.problems.some(problem => problem.message === 'connectOtherData' || problem.message === 'connectPreserved'), false)
  assert.ok(readFileSync(f.config, 'utf8').includes('other-root'))
  assert.ok(!readFileSync(f.config, 'utf8').includes('.claude'))
  assert.equal(readFileSync(join(folder, 'agent-board.mjs'), 'utf8'), oldBoard)
  assert.equal(output.state.owned[join(folder, 'agent-board.mjs')], undefined)
  assert.ok(Object.keys(output.state.owned).some(file => file.includes('other-root')))
  assert.notEqual(previous, progress)
}))

test('an automatic repair names every agent it moved back, with or without Codex', async () => {
  for (const hasCodex of [false, true]) await fixture(async f => {
    if (!hasCodex) rmSync(join(f.home, '.codex'), { recursive: true })
    for (const dir of ['.gemini', '.cursor']) mkdirSync(join(f.home, dir))
    const progress = join(f.home, 'test-root', 'progress.md')
    f.run(f.request('connect', { progress }))
    unlinkSync(join(f.home, 'test-root', process.platform === 'win32' ? 'progress-report.ps1' : 'progress-report.sh'))
    const output = f.run(f.request('auto', { progress: join(f.home, '.claude', 'progress.md') }))
    assert.deepEqual(new Set(output.result.done), new Set(['Gemini CLI', 'Cursor', ...(hasCodex ? ['Codex'] : [])]))
    assert.match(output.result.text, /Repaired connections/)
  })
})

test("a Hermes config saved with wrapped lines still counts as another data folder's", () => fixture(async f => {
  rmSync(join(f.home, '.codex'), { recursive: true })
  mkdirSync(join(f.home, '.hermes'))
  const progress = join(f.home, 'data home', 'progress.md')
  f.run(f.request('connect', { progress }))
  const config = join(f.home, '.hermes', 'config.yaml')
  const original = readFileSync(config, 'utf8')
  assert.ok(original.includes('data home'))
  writeFileSync(config, original.replaceAll('data home', 'data\n        home'))
  const before = snapshot(f.home)
  const output = f.run(f.request('auto'))
  assert.deepEqual(snapshot(f.home), before)
  assert.ok(output.result.problems.some(problem => problem.message === 'connectOtherData' && problem.args[0] === 'Hermes Agent'))
  assert.equal(output.result.done.length, 0)
}))

// Keep the legacy plain-scalar fixture tied to the reporter actually installed on this OS.
const plainHermes = root => `model: anthropic/claude-sonnet
hooks:
  post_llm_call:
  - command: ${process.platform === 'win32' ? `powershell -NoProfile -ExecutionPolicy Bypass -File "${join(root, 'progress-report.ps1')}" hermes turn` : `sh '${root.replaceAll('\\', '/')}/progress-report.sh' hermes turn`}
`

test("a Hermes config re-saved in plain style still counts as another data folder's", () => fixture(async f => {
  rmSync(join(f.home, '.codex'), { recursive: true })
  mkdirSync(join(f.home, '.hermes'))
  const root = join(f.home, 'data home')
  f.run(f.request('connect', { progress: join(root, 'progress.md') }))
  rmSync(join(f.home, '.hermes', 'skills'), { recursive: true })
  writeFileSync(join(f.home, '.hermes', 'config.yaml'), plainHermes(root).replaceAll('data home', 'data\n        home'))
  const before = snapshot(f.home)
  const output = f.run(f.request('auto'))
  assert.deepEqual(snapshot(f.home), before)
  assert.deepEqual(output.result.problems.map(problem => problem.args), [['Hermes Agent']])
  assert.deepEqual(output.result.done, [])
}))

test("a Hermes config saved with escaped non-ASCII characters still counts as another data folder's", async () => {
  for (const newline of ['\n', '\r\n']) for (const hasPosixPath of [false, true]) await fixture(async f => {
    rmSync(join(f.home, '.codex'), { recursive: true })
    mkdirSync(join(f.home, '.hermes'))
    const root = join(f.home, 'José')
    f.run(f.request('connect', { progress: join(root, 'progress.md') }))
    rmSync(join(f.home, '.hermes', 'skills'), { recursive: true })
    const command = hasPosixPath
      ? `sh '${root.replaceAll('\\', '/')}/progress-report.sh' hermes turn`
      : `powershell -File "${join(root, 'progress-report.ps1')}" hermes turn`
    const scalar = JSON.stringify(command).replaceAll('é', '\\xE9').replace(' hermes', ` \\${newline}      hermes`)
    writeFileSync(join(f.home, '.hermes', 'config.yaml'), `hooks:${newline}  post_llm_call:${newline}  - command: ${scalar}${newline}`)
    const before = snapshot(f.home)
    const output = f.run(f.request('auto'))
    assert.deepEqual(snapshot(f.home), before)
    assert.deepEqual(output.result.problems.map(problem => problem.args), [['Hermes Agent']])
    assert.deepEqual(output.result.done, [])
  })
})

test("a Hermes config with an escaped non-breaking space still counts as another data folder's", () => fixture(async f => {
  rmSync(join(f.home, '.codex'), { recursive: true })
  mkdirSync(join(f.home, '.hermes'))
  const root = join(f.home, 'data\u00a0home')
  f.run(f.request('connect', { progress: join(root, 'progress.md') }))
  rmSync(join(f.home, '.hermes', 'skills'), { recursive: true })
  const scalar = JSON.stringify(`sh '${root.replaceAll('\\', '/')}/progress-report.sh' hermes turn`).replaceAll('\u00a0', '\\_')
  writeFileSync(join(f.home, '.hermes', 'config.yaml'), `hooks:\n  post_llm_call:\n  - command: ${scalar}\n`)
  const before = snapshot(f.home)
  const output = f.run(f.request('auto'))
  assert.deepEqual(snapshot(f.home), before)
  assert.deepEqual(output.result.problems.map(problem => problem.args), [['Hermes Agent']])
  assert.deepEqual(output.result.done, [])
}))

test('connect drops a conflicting unfinished removal from another live folder with the same bundle', () => fixture(async f => {
  const progress = dataRootHosts(f)
  const state = JSON.parse(readFileSync(f.control, 'utf8'))
  state.disabled = true
  state.pending = {
    request: f.request('remove', { progress }), bundle: createHash('sha256').update(bundle).digest('hex'),
    step: { file: f.config, before: '0'.repeat(64), after: '1'.repeat(64), generated: false },
  }
  writeFileSync(f.control, JSON.stringify(state))
  const other = snapshot(join(progress, '..'))
  const output = f.run(f.request('connect', { openclawVersion: '2026.10.1' }))
  assert.equal(output.state.pending, undefined)
  assert.equal(output.state.disabled, false)
  assert.deepEqual(snapshot(join(progress, '..')), other)
  assert.ok(readFileSync(f.config, 'utf8').includes('data-a'))
  assert.equal(f.run(f.request('connect')).state.pending, undefined)
}))

test("a busy file during recovery keeps another data folder's unfinished connection", () => fixture(async f => {
  const progress = dataRootHosts(f)
  const state = JSON.parse(readFileSync(f.control, 'utf8'))
  const file = join(f.home, '.claude', 'agent-board.mjs')
  state.disabled = true
  state.pending = {
    request: f.request('remove', { progress }), bundle: createHash('sha256').update(bundle).digest('hex'),
    step: { file, before: createHash('sha256').update(readFileSync(file)).digest('hex'), after: null, generated: true },
  }
  writeFileSync(f.control, JSON.stringify(state))
  const before = readFileSync(f.control, 'utf8')
  const other = snapshot(join(progress, '..'))
  for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
    const probe = join(f.home, `busy-${code}.cjs`)
    writeFileSync(probe, `const fs = require('node:fs'); const read = fs.readFileSync; fs.readFileSync = (path, ...args) => { if (path === ${JSON.stringify(file)}) throw Object.assign(new Error('${code}'), { code: '${code}' }); return read(path, ...args) }; require('node:module').syncBuiltinESMExports()`)
    const result = f.command(f.request('connect'), { env: { ...process.env, NODE_OPTIONS: `--require ${JSON.stringify(probe)}` } })
    assert.notEqual(result.status, 0, code)
    assert.ok((result.stderr + result.stdout).includes(`RECOVERY_UNREADABLE_${code}`), result.stderr)
    assert.equal(readFileSync(f.control, 'utf8'), before, code)
    assert.deepEqual(snapshot(join(progress, '..')), other)
  }
  assert.equal(f.run(f.request('connect')).state.pending, undefined)
}))

test("connection removal also drops another data folder's unfinished connection that cannot be replayed", () => fixture(async f => {
  const progress = dataRootHosts(f)
  const state = JSON.parse(readFileSync(f.control, 'utf8'))
  state.disabled = true
  state.pending = {
    request: f.request('remove', { progress }), bundle: createHash('sha256').update(bundle).digest('hex'),
    step: { file: f.config, before: '0'.repeat(64), after: '1'.repeat(64), generated: false },
  }
  writeFileSync(f.control, JSON.stringify(state))
  const other = snapshot(join(progress, '..'))
  const output = f.run(f.request('remove'))
  assert.equal(output.state.pending, undefined)
  assert.equal(output.state.disabled, true)
  assert.deepEqual(snapshot(join(progress, '..')), other)
  assert.deepEqual(JSON.parse(readFileSync(f.config, 'utf8')), f.foreign)
}))

test('acknowledgement preserves the checked Codex status without launching another probe', () => fixture(async f => {
  const initial = f.run(f.request('connect'))
  const state = JSON.parse(readFileSync(f.control, 'utf8'))
  state.setup.codexTrusted = true
  state.setup.problems = state.setup.problems.filter(problem => problem.key !== 'codex:approval')
  writeFileSync(f.control, JSON.stringify(state))
  const probe = join(f.home, 'probe.cjs')
  const marker = join(f.home, 'probe-ran')
  writeFileSync(probe, `const cp = require('node:child_process'); const original = cp.spawn; cp.spawn = (file, args, ...rest) => { if (file === process.execPath && args.includes('app-server')) require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'called\\n'); return original(file, args, ...rest) }; require('node:module').syncBuiltinESMExports()`)
  const env = { ...process.env, NODE_OPTIONS: `--require ${JSON.stringify(probe)}` }
  const output = f.command(f.request('ack', { codexExecutable: process.execPath, acknowledgement: { revision: initial.state.revision, keys: [] } }), { env })
  assert.equal(output.status, 0, output.stderr)
  assert.equal(JSON.parse(output.stdout).state.setup.codexTrusted, true)
  assert.equal(JSON.parse(output.stdout).state.setup.problems.some(problem => problem.key === 'codex:approval'), false)
  assert.equal(existsSync(marker), false)
  assert.equal(f.command(f.request('status', { codexExecutable: process.execPath }), { env }).status, 0)
  assert.equal(readFileSync(marker, 'utf8'), 'called\ncalled\n')
}))

test('a YAML command with combined apostrophe quoting or non-JSON escapes keeps its board', async () => {
  for (const style of ['single', 'double']) await fixture(async f => {
    rmSync(join(f.home, '.codex'), { recursive: true })
    mkdirSync(join(f.home, '.hermes'))
    const root = join(f.home, "O'Brien")
    f.run(f.request('connect', { progress: join(root, 'progress.md') }))
    rmSync(join(f.home, '.hermes', 'skills'), { recursive: true })
    const command = `sh '${root.replaceAll('\\', '/').replaceAll("'", "'\\''")}/progress-report.sh' hermes turn`
    const scalar = style === 'single'
      ? `'${command.replaceAll("'", "''")}'`
      : `"env NOTE=\\x41 OTHER=\\U00000042 ${command}"`
    writeFileSync(join(f.home, '.hermes', 'config.yaml'), `hooks:\n  post_llm_call:\n  - command: ${scalar}\n`)
    const before = snapshot(f.home)
    const output = f.run(f.request('auto'))
    assert.deepEqual(snapshot(f.home), before)
    assert.deepEqual(output.result.problems.map(problem => problem.args), [['Hermes Agent']])
    assert.deepEqual(output.result.done, [])
  })
})

for (const mode of ['connect', 'auto', 'remove']) test(`Hermes legacy ${mode} preserves foreign exact-basename hooks`, () => fixture(async f => {
  mkdirSync(join(f.home, '.hermes'))
  const config = join(f.home, '.hermes', 'config.yaml')
  const original = 'model: synthetic\nhooks:\n  post_tool_call:\n    - {command: "node ./tools/progress-hook.mjs --hook-version 1 --hook-event post_tool_call --plan-event --agent hermes --progress-file ./synthetic-progress.md", matcher: external, timeout: 5}\n  post_llm_call:\n    - {command: "sh ./tools/progress-report.sh hermes turn", matcher: external, timeout: 5}\n  on_session_start:\n    - {command: "node ./tools/keep-this.mjs", timeout: 5}\n'
  writeFileSync(config, original)
  f.run(f.request(mode))
  const after = readFileSync(config, 'utf8')
  for (const line of original.split('\n').filter(line => line.includes('command:'))) assert.ok(after.includes(line), `${mode} removed a foreign event/command`)
  if (mode === 'remove') assert.equal(after, original, 'No prior install means there is no managed hook to remove')
}))

test('Hermes legacy removal refuses ambiguous copies of its managed plan hook', () => fixture(async f => {
  mkdirSync(join(f.home, '.hermes'))
  const config = join(f.home, '.hermes', 'config.yaml')
  f.run(f.request('connect'))
  const installed = readFileSync(config, 'utf8')
  const item = installed.match(/^    - \{command: ("(?:\\.|[^"\\])*"), timeout: (\d+), matcher: todo\}$/m)
  assert.ok(item)
  const ambiguous = installed.replace(item[0], `${item[0]}\n${item[0]}`)
  writeFileSync(config, ambiguous)
  const output = f.run(f.request('remove'))
  assert.equal(readFileSync(config, 'utf8'), ambiguous)
  assert.ok(output.result.problems.some(one => one.message === 'connectRemoveFailed'))
  assert.ok(existsSync(join(dirname(f.progress), 'progress-hook.mjs')), 'Refused removal retains the worker still referenced by the config')
}))

for (const kind of ['complete', 'plan-only', 'foreign']) test(`Hermes legacy doctor classifies ${kind} hooks without rewriting them`, () => fixture(async f => {
  mkdirSync(join(f.home, '.hermes'))
  const config = join(f.home, '.hermes', 'config.yaml')
  f.run(f.request('connect'))
  const installed = readFileSync(config, 'utf8')
  if (kind === 'plan-only') {
    const item = installed.match(/^    - \{command: ("(?:\\.|[^"\\])*"), timeout: (\d+), matcher: todo\}$/m)
    assert.ok(item)
    writeFileSync(config, `hooks:\n  post_tool_call:\n${item[0]}\n`)
  } else if (kind === 'foreign') writeFileSync(config, 'hooks:\n  post_tool_call:\n    - {command: "node ./tools/progress-hook.mjs --hook-version 1 --hook-event post_tool_call --plan-event --agent hermes --progress-file ./synthetic-progress.md", matcher: external, timeout: 5}\n')
  const before = readFileSync(config, 'utf8')
  const checked = spawnSync(process.execPath, [f.script, '--codex-doctor', '--agent', 'hermes', '--home', f.home, '--hermes-dir', join(f.home, '.hermes'), '--json'], {
    encoding: 'utf8', windowsHide: true, timeout: 10000,
    env: { ...process.env, HERMES_HOME: join(f.home, '.hermes') },
  })
  assert.equal(checked.status, 0, checked.stderr)
  const result = JSON.parse(checked.stdout)
  assert.equal(result.reportHook, kind === 'foreign' ? 'none' : 'connect')
  if (kind !== 'foreign') assert.equal(result.problem, undefined)
  assert.equal(readFileSync(config, 'utf8'), before, 'Doctor only observes the config')
}))

for (const kind of ['config', 'explicit', 'precedence', 'baked']) test(`Hermes legacy doctor respects ${kind} progress without a recorded path`, () => fixture(async f => {
  mkdirSync(join(f.home, '.hermes'))
  const progress = join(f.home, 'legacy chosen data', 'progress.md')
  f.run(f.request('connect', { progress }))
  const state = JSON.parse(readFileSync(f.control, 'utf8'))
  delete state.connectedProgress
  const beforeControl = `${JSON.stringify(state, null, 2)}\n`
  writeFileSync(f.control, beforeControl)
  const config = join(f.home, '.hermes', 'config.yaml')
  const before = readFileSync(config, 'utf8')
  const env = { ...process.env, HERMES_HOME: join(f.home, '.hermes'), CLAUDE_PROGRESS_FILE: '', CLAUDE_CONFIG_DIR: '' }
  if (kind === 'config') env.CLAUDE_CONFIG_DIR = dirname(progress)
  if (kind === 'explicit' || kind === 'precedence') env.CLAUDE_PROGRESS_FILE = progress
  if (kind === 'precedence') env.CLAUDE_CONFIG_DIR = join(f.home, 'other config')
  const runner = kind === 'baked' ? join(dirname(progress), 'agent-board.mjs') : f.script
  const checked = spawnSync(process.execPath, [runner, '--codex-doctor', '--agent', 'hermes', '--home', f.home, '--hermes-dir', join(f.home, '.hermes'), '--json'], {
    env, encoding: 'utf8', windowsHide: true, timeout: 10000,
  })
  assert.equal(checked.status, 0, checked.stderr)
  assert.equal(JSON.parse(checked.stdout).reportHook, 'connect')
  assert.equal(readFileSync(config, 'utf8'), before)
  assert.equal(readFileSync(f.control, 'utf8'), beforeControl, 'Doctor does not migrate the old record')
}))

test('Hermes legacy removal restores a config that originally had no hooks section', async () => {
  for (const original of ['model:\n  default: synthetic\n', 'model: synthetic\n# Synthetic setting stays\n', 'model:\r\n  default: synthetic\r\n']) await fixture(async f => {
    mkdirSync(join(f.home, '.hermes'))
    const config = join(f.home, '.hermes', 'config.yaml')
    writeFileSync(config, original)
    f.run(f.request('connect'))
    f.run(f.request('remove'))
    assert.equal(readFileSync(config, 'utf8'), original)
  })
})

for (const mode of ['remove', 'connect']) test(`Hermes legacy ${mode} finds its plan hook written under another Node`, () => fixture(async f => {
  mkdirSync(join(f.home, '.hermes'))
  const config = join(f.home, '.hermes', 'config.yaml')
  const original = 'model: synthetic\n'
  writeFileSync(config, original)
  f.run(f.request('connect'))
  const installed = readFileSync(config, 'utf8')
  // The same install, as an earlier connect under another Node executable wrote it.
  const otherNode = installed.replace(/(command: "\\")[^"\\]*(\\" \\"--input-type=commonjs\\")/, '$1/synthetic/other-node/bin/node$2')
  assert.notEqual(otherNode, installed)
  writeFileSync(config, otherNode)
  f.run(f.request(mode))
  const after = readFileSync(config, 'utf8')
  if (mode === 'remove') assert.equal(after, original, 'Removal takes out the plan hook another Node wrote')
  else assert.equal(after, installed, 'A connect replaces the old plan hook instead of adding a second one')
}))

// Windows folder names cannot hold a double quote.
test('Hermes legacy removal keeps the reporter hooks of a folder whose path differs by a hook-version-like segment', { skip: process.platform === 'win32' ? 'folder names with double quotes are POSIX only' : false }, () => fixture(async f => {
  mkdirSync(join(f.home, '.hermes'))
  const config = join(f.home, '.hermes', 'config.yaml')
  const ours = join(f.home, 'data "--hook-version" "1" x', 'progress.md')
  const other = join(f.home, 'data "--hook-version" "2" x', 'progress.md')
  f.run(f.request('connect', { progress: other }))
  // The other install is not a recorded earlier path of this one.
  const state = JSON.parse(readFileSync(f.control, 'utf8'))
  delete state.connectedProgress
  writeFileSync(f.control, `${JSON.stringify(state, null, 2)}\n`)
  const before = readFileSync(config, 'utf8')
  f.run(f.request('remove', { progress: ours }))
  assert.equal(readFileSync(config, 'utf8'), before)
}))

test('Hermes legacy connect and removal keep the blank lines a |+ block scalar owns', async () => {
  for (const [original, expected] of [
    ['description: |+\n  keep\n\nhooks: {}\n', 'description: |+\n  keep\n\n'],
    ['description: |+\n  keep\n\n', 'description: |+\n  keep\n\n'],
    ['notes:\n  text: >+\n    keep\n\nhooks: {}\n', 'notes:\n  text: >+\n    keep\n\n'],
    // Text inside the block that looks like a header does not decide.
    ['description: |+\n  example: |-\n\nhooks: {}\n', 'description: |+\n  example: |-\n\n'],
  ]) await fixture(async f => {
    mkdirSync(join(f.home, '.hermes'))
    const config = join(f.home, '.hermes', 'config.yaml')
    writeFileSync(config, original)
    f.run(f.request('connect'))
    assert.ok(readFileSync(config, 'utf8').startsWith(expected), 'The connect keeps the block and its blank lines')
    f.run(f.request('remove'))
    assert.equal(readFileSync(config, 'utf8'), expected)
  })
})

test('a Hermes plugin connection reports todo plans and removes only its own hooks', () => fixture(async f => {
  mkdirSync(join(f.home, '.hermes'))
  const config = join(f.home, '.hermes', 'config.yaml')
  const original = 'model: synthetic\nhooks:\n  post_tool_call:\n    - {command: "my-todo.sh", matcher: terminal, timeout: 5}\n    - {command: "/mine/my-progress-hook.mjs --hook-version 1 --hook-event post_tool_call --plan-event --agent hermes --progress-file /mine/progress.md", matcher: other, timeout: 5}\n'
  writeFileSync(config, original)
  const connected = f.run(f.request('connect'))
  assert.ok(connected.result.done.includes('Hermes Agent'))
  const text = readFileSync(config, 'utf8')
  const matched = [...text.matchAll(/^\s+- \{command: ("(?:\\.|[^"\\])*"), timeout: (\d+), matcher: todo\}$/gm)]
  assert.equal(matched.length, 1)
  assert.equal(Number(matched[0][2]), 10)
  const command = JSON.parse(matched[0][1])
  const argv = [...command.matchAll(/"(?:\\.|[^"\\])*"/g)].map(match => JSON.parse(match[0]))
  assert.ok(argv.includes('--plan-event'))
  const todo = { hook_event_name: 'post_tool_call', tool_name: 'todo', session_id: 'hermes-legacy-plan', tool_input: { merge: true, todos: [{ id: 'b' }] }, extra: { result: JSON.stringify({ todos: [{ id: 'a', content: 'Legacy first', status: 'completed' }, { id: 'b', content: 'Legacy second', status: 'in_progress' }] }) } }
  const fired = spawnSync(argv[0], argv.slice(1), { input: JSON.stringify(todo), encoding: 'utf8', windowsHide: true, timeout: 15000, env: { ...process.env, HOME: f.home, USERPROFILE: f.home } })
  assert.equal(fired.status, 0, fired.stderr)
  assert.equal(fired.stdout, '')
  assert.match(readFileSync(f.progress, 'utf8'), /^- \[x\] Legacy first$/m)
  assert.match(readFileSync(f.progress, 'utf8'), /^- \[~\] Legacy second$/m)
  f.run(f.request('auto'))
  assert.equal(readFileSync(config, 'utf8'), text)
  f.run(f.request('remove'))
  assert.equal(readFileSync(config, 'utf8'), original)
}))

test('a Hermes plan hook refolded over several lines is kept by connect and removed whole', () => fixture(async f => {
  mkdirSync(join(f.home, '.hermes'))
  const config = join(f.home, '.hermes', 'config.yaml')
  const original = 'model: synthetic\nhooks:\n  on_session_start:\n    - {command: "person-hook.sh", timeout: 5}\n'
  writeFileSync(config, original)
  assert.ok(f.run(f.request('connect')).result.done.includes('Hermes Agent'))
  const connected = readFileSync(config, 'utf8')
  const item = connected.match(/^    - \{command: ("(?:\\.|[^"\\])*"), timeout: (\d+), matcher: todo\}$/m)
  assert.ok(item)
  const words = JSON.parse(item[1]).replaceAll("'", "''").split(' ')
  const lines = [`  - command: '${words[0]}`]
  for (const word of words.slice(1)) {
    if (lines.at(-1).length + 1 + word.length > 80) lines.push(`    ${word}`)
    else lines[lines.length - 1] += ` ${word}`
  }
  assert.ok(lines.length > 1)
  assert.ok(lines.some(line => line.includes('progress-hook.mjs')))
  assert.ok(!lines.some(line => line.includes('progress-hook.mjs') && line.includes('--progress-file')))
  const folded = `${lines.join('\n')}'\n    matcher: todo\n    timeout: ${item[2]}`
  const saved = connected.replace(item[0], folded)
  assert.notEqual(saved, connected)
  writeFileSync(config, saved)
  f.run(f.request('auto'))
  assert.equal(readFileSync(config, 'utf8'), saved)
  f.run(f.request('remove'))
  assert.equal(readFileSync(config, 'utf8'), original)
}))

test('an ordinary update of our own Hermes hook does not claim a repair', () => fixture(async f => {
  rmSync(join(f.home, '.codex'), { recursive: true })
  mkdirSync(join(f.home, '.hermes'))
  f.run(f.request('connect'))
  writeFileSync(join(f.home, '.hermes', 'config.yaml'), plainHermes(join(f.home, 'data-a')))
  const output = f.run(f.request('auto'))
  assert.ok(output.result.done.includes('Hermes Agent'))
  assert.ok(!output.result.text.includes('Repaired connections'))
  assert.deepEqual(output.result.problems, [])
}))

test('a long setting line in a Hermes config does not block automatic connect', () => fixture(async f => {
  rmSync(join(f.home, '.codex'), { recursive: true })
  mkdirSync(join(f.home, '.hermes'))
  const root = join(f.home, 'deleted-board')
  f.run(f.request('connect', { progress: join(root, 'progress.md') }))
  const config = join(f.home, '.hermes', 'config.yaml')
  writeFileSync(config, `cwd: ${join(f.home, 'work').replaceAll('\\', '/')}\nsettings: ${'x'.repeat(300)}\n${plainHermes(root)}`)
  rmSync(root, { recursive: true })
  const output = f.run(f.request('auto'))
  assert.deepEqual(output.result.problems, [])
  assert.ok(output.result.done.includes('Hermes Agent'))
  assert.ok(readFileSync(config, 'utf8').includes('data-a'))
  assert.match(output.result.text, /Repaired connections/)
}))

test('once the other data folder is gone its warning leaves the connect status', () => fixture(async f => {
  const progress = dataRootHosts(f)
  const blocked = f.run(f.request('auto'))
  const keys = blocked.state.setup.problems.map(problem => problem.key)
  f.run(f.request('ack', { acknowledgement: { revision: blocked.state.revision, keys } }))
  const stored = JSON.parse(readFileSync(f.control, 'utf8'))
  assert.ok(stored.setup.problems.some(problem => problem.key.startsWith('otherData:')))
  stored.setup.problems.push({ key: 'checkUnreadable:Hermes Agent', message: 'connectCheckUnreadable', args: ['Hermes Agent'] })
  stored.setup.problems.push({ key: 'board:failed', message: 'connectBoardFailed', args: [] })
  writeFileSync(f.control, JSON.stringify(stored))
  rmSync(join(progress, '..'), { recursive: true })
  const before = snapshot(f.home)
  const status = f.run(f.request('status'))
  assert.deepEqual(snapshot(f.home), before)
  // Every host was connected from the folder that is now gone, so each board command names a
  // missing script (#251): status says so per host instead of repeating the stored "ready".
  assert.deepEqual(status.state.setup.agents, stored.setup.agents.map(agent => ({ ...agent, board: 'failed' })))
  assert.ok(status.state.setup.problems.some(problem => problem.key === 'missingBoard:codex'))
  assert.ok(status.state.setup.problems.some(problem => problem.key === 'board:failed'))
  assert.ok(status.state.setup.problems.some(problem => problem.key === 'codex:approval'))
  assert.equal(status.state.setup.problems.some(problem => /^(?:otherData|checkUnreadable):/.test(problem.key)), false)
}))

test("a blocked automatic connect still shows each agent's stored status", () => fixture(async f => {
  dataRootHosts(f)
  const stored = JSON.parse(readFileSync(f.control, 'utf8'))
  stored.setup.problems.push({ key: 'board:failed', message: 'connectBoardFailed', args: [] })
  writeFileSync(f.control, JSON.stringify(stored))
  const before = snapshot(f.home)
  const auto = f.run(f.request('auto'))
  const status = f.run(f.request('status'))
  assert.deepEqual(snapshot(f.home), before)
  for (const output of [auto, status]) {
    assert.deepEqual(output.state.setup.agents, stored.setup.agents)
    assert.ok(output.state.setup.problems.some(problem => problem.key === 'board:failed'))
    assert.ok(output.state.setup.problems.some(problem => problem.key === 'codex:approval'))
    assert.ok(output.state.setup.problems.some(problem => problem.message === 'connectOtherData'))
  }
  const keys = auto.state.setup.problems.map(problem => problem.key)
  f.run(f.request('ack', { acknowledgement: { revision: auto.state.revision, keys } }))
  const saved = JSON.parse(readFileSync(f.control, 'utf8'))
  assert.deepEqual(saved.setup.agents, stored.setup.agents)
  assert.ok(saved.setup.problems.some(problem => problem.key === 'board:failed'))
  assert.deepEqual(new Set(saved.notified), new Set(keys))
}))

test("choosing a language leaves another folder's unfinished connection alone", async () => {
  for (const disabled of [false, true]) await fixture(async f => {
    const progress = dataRootHosts(f)
    const stored = JSON.parse(readFileSync(f.control, 'utf8'))
    stored.disabled = disabled
    stored.pending = {
      request: f.request('connect', { progress }), bundle: createHash('sha256').update(bundle).digest('hex'),
      step: { file: f.config, before: '0'.repeat(64), after: '1'.repeat(64), generated: false },
    }
    writeFileSync(f.control, JSON.stringify(stored))
    const before = snapshot(f.home)
    const output = f.run(f.request('language', { boardLang: 'zh-TW' }))
    assert.deepEqual(output.state.pending, stored.pending)
    assert.deepEqual(output.state.owned, stored.owned)
    assert.equal(output.state.disabled, disabled)
    assert.equal(output.state.boardLang, 'zh-TW')
    assert.equal(output.state.revision, stored.revision + 1)
    delete before[f.control]
    const after = snapshot(f.home)
    delete after[f.control]
    assert.deepEqual(after, before)
  })
})

test('automatic connect ignores unreadable config paths for agents without an installed folder', () => fixture(async f => {
  writeFileSync(join(f.home, 'not-a-folder'), 'ordinary file')
  const output = f.run(f.request('auto', { dirs: { hermes: join(f.home, 'not-a-folder', 'hermes') } }))
  assert.ok(output.result.done.includes('Codex'))
  assert.ok(!output.result.problems.some(problem => problem.message === 'connectCheckUnreadable'))
}))

test('a shared board skill names only the installed agents that read it', () => fixture(async f => {
  mkdirSync(join(f.home, '.hermes'))
  f.run(f.request('connect'))
  const root = join(f.home, 'other-live')
  mkdirSync(root)
  writeFileSync(join(root, 'progress-report.sh'), 'synthetic reporter')
  writeFileSync(join(f.home, '.agents', 'skills', 'agent-board', 'SKILL.md'), `node "${join(root, 'agent-board.mjs')}"`)
  const before = snapshot(f.home)
  const output = f.run(f.request('auto'))
  assert.deepEqual(snapshot(f.home), before)
  const names = output.result.problems.filter(problem => problem.message === 'connectOtherData').map(problem => problem.args[0])
  assert.deepEqual(names, ['Codex'])
}))

test('an older released skill from a deleted data folder can be repaired without an ownership record', () => fixture(async f => {
  const root = join(f.home, 'old-root')
  f.run(f.request('connect', { progress: join(root, 'progress.md') }))
  const skill = join(f.home, '.agents', 'skills', 'agent-board', 'SKILL.md')
  const previous = RELEASE_0_20_5.skill[0].replaceAll('\0board\0', join(root, 'agent-board.mjs'))
  writeFileSync(skill, previous)
  unlinkSync(f.control)
  unlinkSync(join(f.home, '.agent-board', 'legacy-connect-authority'))
  unlinkSync(join(root, process.platform === 'win32' ? 'progress-report.ps1' : 'progress-report.sh'))
  const output = f.run(f.request('auto'))
  assert.ok(!output.result.problems.some(problem => problem.message === 'connectPreserved'))
  assert.notEqual(readFileSync(skill, 'utf8'), previous)
  assert.equal(output.state.owned[skill], createHash('sha256').update(readFileSync(skill)).digest('hex'))
  assert.match(output.result.text, /Repaired connections/)
}))

test('connect notices are not repeated at the next session start once acknowledged', () => fixture(async f => {
  dataRootHosts(f)
  const first = f.run(f.request('auto'))
  const keys = first.result.problems.map(problem => problem.key)
  assert.ok(keys.length > 0)
  f.run(f.request('ack', { acknowledgement: { revision: first.state.revision, keys } }))
  assert.deepEqual(JSON.parse(readFileSync(f.control, 'utf8')).notified, keys)
  const before = snapshot(f.home)
  const next = f.run(f.request('auto'))
  assert.deepEqual(next.result.problems.filter(problem => !next.state.notified.includes(problem.key)), [])
  assert.deepEqual(snapshot(f.home), before)
  assert.equal(next.result.lines.filter(line => line.startsWith('Gemini CLI ')).length, 1)
  assert.equal(next.result.lines.some(line => /^(?:skills|gemini|hermes) /.test(line)), false)
}))

test('automatic connect checks both Codex instruction files before changing any connection', async () => {
  for (const name of ['AGENTS.md', 'AGENTS.override.md']) await fixture(async f => {
    const progress = join(f.home, 'other-root', 'progress.md')
    f.run(f.request('connect', { progress }))
    unlinkSync(f.config)
    rmSync(join(f.home, '.agents'), { recursive: true })
    const fallback = readFileSync(join(f.home, '.codex', 'AGENTS.md'), 'utf8')
    writeFileSync(join(f.home, '.codex', name), fallback)
    if (name !== 'AGENTS.md') unlinkSync(join(f.home, '.codex', 'AGENTS.md'))
    const before = snapshot(f.home)
    const output = f.run(f.request('auto'))
    assert.deepEqual(snapshot(f.home), before)
    assert.ok(output.result.problems.some(problem => problem.message === 'connectOtherData' && problem.args[0] === 'Codex'))
  })
})

test('automatic connect leaves every connection alone when an existing config cannot be read', () => fixture(async f => {
  mkdirSync(join(f.home, '.gemini'))
  mkdirSync(join(f.home, '.gemini', 'settings.json'))
  const before = snapshot(f.home)
  const output = f.run(f.request('auto'))
  assert.deepEqual(snapshot(f.home), before)
  assert.ok(output.result.problems.some(problem => problem.message === 'connectCheckUnreadable' && problem.args[0] === 'Gemini CLI'))
  assert.ok(!output.result.text.includes(f.home))
}))

test('a journal from a deleted data folder does not prevent automatic repair or replay a conflicting step', async () => {
  for (const isDisabled of [false, true]) await fixture(async f => {
    const progress = dataRootHosts(f)
    const state = JSON.parse(readFileSync(f.control, 'utf8'))
    state.disabled = isDisabled
    state.pending = {
      request: f.request('connect', { progress }), bundle: createHash('sha256').update(bundle).digest('hex'),
      step: { file: f.config, before: '0'.repeat(64), after: '1'.repeat(64), generated: false },
    }
    writeFileSync(f.control, JSON.stringify(state))
    rmSync(join(f.home, '.claude'), { recursive: true })
    const output = f.run(f.request('auto', { openclawVersion: '2026.10.1' }))
    assert.equal(output.state.pending, undefined)
    if (isDisabled) assert.equal(output.result, null)
    else assert.ok(output.result.done.includes('Gemini CLI'))
    assert.equal(existsSync(join(f.home, '.claude')), false)
  })
})

test('a pending connection in another live folder has one plain notice', () => fixture(async f => {
  const progress = join(f.home, 'other-live', 'progress.md')
  mkdirSync(join(f.home, 'other-live'))
  f.run(f.request('language', { boardLang: 'en' }))
  const state = JSON.parse(readFileSync(f.control, 'utf8'))
  state.pending = { request: f.request('connect', { progress }), bundle: createHash('sha256').update(bundle).digest('hex') }
  writeFileSync(f.control, JSON.stringify(state))
  const before = snapshot(f.home)
  const output = f.run(f.request('auto'))
  assert.deepEqual(snapshot(f.home), before)
  assert.deepEqual(output.result.problems.map(problem => problem.message), ['connectOtherRecovery'])
  assert.match(output.result.text, /unfinished connection from another/)
  f.run(f.request('ack', { acknowledgement: { revision: output.state.revision, keys: ['otherData:recovery'] } }))
  assert.deepEqual(f.run(f.request('auto')).state.notified, ['otherData:recovery'])
}))

test('an independent board command left in a config does not announce a repair', () => fixture(async f => {
  const board = join(f.home, '.agent-board', 'agent-board.mjs')
  writeFileSync(f.config, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: `node "${board}"` }] }] } }))
  const output = f.run(f.request('auto'))
  assert.ok(output.result.done.includes('Codex'))
  assert.ok(!output.result.text.includes('Repaired connections'))
  assert.ok(readFileSync(f.config, 'utf8').includes('agent-board.mjs'))
}))

test('a generated connection from another language can move without an ownership record', () => fixture(async f => {
  mkdirSync(join(f.home, '.grok'))
  writeFileSync(join(f.home, '.grok', 'config.toml'), '')
  const progress = join(f.home, 'other-root', 'progress.md')
  f.run(f.request('connect', { progress, lang: 'zh-TW', boardLang: 'zh-TW' }))
  unlinkSync(f.control)
  unlinkSync(join(f.home, '.agent-board', 'legacy-connect-authority'))
  const output = f.run(f.request('connect', { lang: 'en', boardLang: 'en' }))
  assert.equal(output.result.problems.some(problem => problem.message === 'connectPreserved'), false)
  assert.ok(readFileSync(join(f.home, '.grok', 'hooks', 'agent-board.json'), 'utf8').includes('data-a'))
}))

test('connecting by hand from a second data folder moves the hosts and says so', () => fixture(async f => {
  dataRootHosts(f)
  const output = f.run(f.request('connect', { progress: join(f.home, 'other-root', 'progress.md'), openclawVersion: '2026.10.1' }))
  assert.match(output.result.text, /These agents now report to this board/)
  assert.equal(output.result.problems.some(problem => problem.message === 'connectOtherData' || problem.message === 'connectPreserved'), false)
  for (const path of [f.config, join(f.home, '.gemini/settings.json'), join(f.home, '.cursor/hooks.json'), join(f.home, '.hermes/config.yaml'), join(f.home, '.agents/skills/agent-board/SKILL.md'), join(f.home, '.gemini/commands/agent-board.toml')]) {
    assert.ok(decoded(readFileSync(path, 'utf8')).includes('other-root'), path)
  }
}))

test('an automatic connect preserves a foreign encoded board command without a hook or ownership record', () => fixture(async f => {
  f.run(f.request('connect', { progress: join(f.home, 'data $資料', 'progress.md') }))
  unlinkSync(f.config)
  unlinkSync(f.control)
  unlinkSync(join(f.home, '.agent-board', 'legacy-connect-authority'))
  const before = snapshot(f.home)
  const output = f.run(f.request('auto'))
  assert.deepEqual(snapshot(f.home), before)
  assert.ok(output.result.problems.some(problem => problem.message === 'connectOtherData'))
  assert.equal(existsSync(f.control), false)
}))

test('connecting by hand supersedes another data folder journal without rewriting that folder', () => fixture(async f => {
  const progress = dataRootHosts(f)
  unlinkSync(join(f.home, '.claude', process.platform === 'win32' ? 'progress-report.ps1' : 'progress-report.sh'))
  const previous = snapshot(join(f.home, '.claude'))
  const state = JSON.parse(readFileSync(f.control, 'utf8'))
  state.pending = { request: f.request('connect', { progress }), bundle: createHash('sha256').update(bundle).digest('hex') }
  writeFileSync(f.control, JSON.stringify(state))
  const skipped = f.run(f.request('auto'))
  assert.ok(skipped.state.pending)
  assert.deepEqual(snapshot(join(f.home, '.claude')), previous)
  const output = f.run(f.request('connect'))
  assert.equal(output.state.pending, undefined)
  assert.deepEqual(snapshot(join(f.home, '.claude')), previous)
  assert.ok(readFileSync(f.config, 'utf8').includes('data-a'))
}))

test("connect from a crashed removal with another plugin version drops the other folder's unfinished connection", () => fixture(async f => {
  const progress = dataRootHosts(f)
  const previous = snapshot(join(f.home, '.claude'))
  const state = JSON.parse(readFileSync(f.control, 'utf8'))
  state.disabled = true
  state.pending = {
    request: f.request('remove', { progress }), bundle: '0'.repeat(64),
    step: { file: join(f.home, '.claude', 'agent-board.mjs'), before: '0'.repeat(64), after: null, generated: true },
  }
  writeFileSync(f.control, JSON.stringify(state))
  const output = f.run(f.request('connect', { openclawVersion: '2026.10.1' }))
  assert.equal(output.state.pending, undefined)
  assert.equal(output.state.disabled, false)
  assert.deepEqual(snapshot(join(f.home, '.claude')), previous)
  assert.ok(readFileSync(f.config, 'utf8').includes('data-a'))
}))
const taggedBoard = (version, commit) => {
  if (taggedBoards.has(version)) return taggedBoards.get(version)
  const cwd = new URL('..', import.meta.url)
  const tag = `agent-board--v${version}`
  assert.equal(execFileSync('git', ['rev-parse', `${tag}^{}`], { cwd, encoding: 'utf8' }).trim(), commit)
  const code = bundleFromRef(cwd, tag)
  taggedBoards.set(version, code)
  return code
}
const adoption = (f, code, hasPriorOwnership = false, hookVersion) => {
  const board = join(f.home, 'data-a', 'agent-board.mjs')
  // This is boardScriptFor's exact header; the installer under test is the
  // compiled worker, rather than a direct source-module ownership check.
  const header = `globalThis.AGENT_BOARD = ${JSON.stringify({ ...(hookVersion === undefined ? {} : { hookVersion }), path: f.progress, lang: 'en' })}\n`
  const before = header + code
  mkdirSync(join(f.home, 'data-a'))
  writeFileSync(board, before)
  assert.equal(existsSync(join(f.home, '.agent-board')), false, 'no native ledger, authority or manifest')
  const guard = join(f.home, 'no-native-hosts.mjs')
  const attempted = join(f.home, 'forbidden-child-attempts')
  writeFileSync(guard, `import cp from 'node:child_process'\nimport fs from 'node:fs'\nimport { syncBuiltinESMExports } from 'node:module'\nconst blocked = () => { fs.writeFileSync(${JSON.stringify(attempted)}, 'blocked'); throw Error('NATIVE_HOST_INVOCATION_FORBIDDEN') }\nfor (const key of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) cp[key] = blocked\nsyncBuiltinESMExports()\n`)
  const env = {}
  for (const key of ['SystemRoot', 'WINDIR', 'OS', 'PROCESSOR_ARCHITECTURE']) if (process.env[key] !== undefined) env[key] = process.env[key]
  for (const [key, dir] of Object.entries({ HOME: f.home, USERPROFILE: f.home, APPDATA: join(f.home, 'appdata'), LOCALAPPDATA: join(f.home, 'local-appdata'), XDG_CONFIG_HOME: join(f.home, 'config'), XDG_DATA_HOME: join(f.home, 'data'), XDG_CACHE_HOME: join(f.home, 'cache'), XDG_STATE_HOME: join(f.home, 'state'), CLAUDE_CONFIG_DIR: join(f.home, '.claude'), TEMP: join(f.home, 'temp'), TMP: join(f.home, 'temp'), PATH: join(f.home, 'empty-bin') })) {
    mkdirSync(dir, { recursive: true })
    env[key] = dir
  }
  env.CLAUDE_PROGRESS_FILE = f.progress
  const dirs = { codex: join(f.home, '.codex'), grok: join(f.home, '.grok'), hermes: join(f.home, '.hermes'), openclaw: join(f.home, '.openclaw'), opencode: join(f.home, '.config', 'opencode') }
  const seed = hasPriorOwnership ? { owned: { [board]: createHash('sha256').update(before).digest('hex') } } : undefined
  // This fixture's empty PATH proves there is no discoverable host. Do not
  // inherit the general fixture's explicit missing binary: even a blocked
  // attempt to spawn that path correctly fails the no-child-process guard.
  const { codexExecutable: _missingHost, ...request } = f.request('connect', { dirs, ...(seed ? { seed } : {}) })
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(guard).href, f.script, '--legacy-connect-request', JSON.stringify(request)], { cwd: f.home, env, encoding: 'utf8', windowsHide: true, timeout: 10000 })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.equal(existsSync(attempted), false, 'no native host discovery or invocation')
  assert.equal(JSON.parse(readFileSync(f.config)).private, f.foreign.private)
  assert.ok(readFileSync(f.config, 'utf8').includes('foreign-command'))
  // The current header also names the hook version its worker checks (#285).
  const current = `globalThis.AGENT_BOARD = ${JSON.stringify({ hookVersion: 1, path: f.progress, lang: 'en' })}\n`
  return { board, before, after: readFileSync(board, 'utf8'), expected: current + bundle, output: JSON.parse(result.stdout) }
}

for (const [version, commit] of [['0.23.3', '5610ce6a051ba772ee074ac50bdcbc22c6195f6f'], ['0.23.2', 'b0bb351462158b80ae29161c37054f4549901ac0']]) test(`bundled tagged board adoption: exact ${version} without prior ownership updates and becomes owned`, () => fixture(async f => {
  const result = adoption(f, taggedBoard(version, commit))
  assert.equal(result.output.result.problems.some(problem => problem.key === `preserved:${result.board}`), false, 'a byte-exact published board is recognized without prior ownership')
  assert.notEqual(result.before, result.expected)
  assert.equal(result.after, result.expected)
  assert.equal(result.output.state.owned[result.board], createHash('sha256').update(result.after).digest('hex'))
}))

test('bundled tagged board adoption recognizes supported hook versions and preserves future ones', async () => {
  const hookSource = readFileSync(new URL('../hooks/hook-safety.ts', import.meta.url), 'utf8')
  const version = Number(hookSource.match(/export const HOOK_VERSION = (\d+)/)[1])
  const body = taggedBoard('0.23.3', '5610ce6a051ba772ee074ac50bdcbc22c6195f6f')
  for (const hookVersion of [1, version + 1]) await fixture(async f => {
    const result = adoption(f, body, false, hookVersion)
    if (hookVersion === 1) {
      assert.equal(result.after, result.expected)
      assert.equal(result.output.state.owned[result.board], createHash('sha256').update(result.after).digest('hex'))
      assert.equal(result.output.result.problems.some(problem => problem.key === `preserved:${result.board}`), false)
    } else {
      assert.equal(result.after, result.before)
      assert.equal(result.output.state.owned[result.board], undefined)
      assert.ok(result.output.result.problems.some(problem => problem.key === `preserved:${result.board}`))
    }
  })
})

test('bundled tagged board adoption: a modified published board stays preserved and unowned', () => fixture(async f => {
  const modified = taggedBoard('0.23.3', '5610ce6a051ba772ee074ac50bdcbc22c6195f6f') + '\n// Synthetic personal modification\n'
  const result = adoption(f, modified)
  assert.equal(result.after, result.before)
  assert.equal(result.output.state.owned[result.board], undefined)
  assert.ok(result.output.result.problems.some(problem => problem.key === `preserved:${result.board}`))
}))

test('bundled tagged board adoption: exact seeded prior ownership still updates the published board', () => fixture(async f => {
  const result = adoption(f, taggedBoard('0.23.3', '5610ce6a051ba772ee074ac50bdcbc22c6195f6f'), true)
  assert.equal(result.after, result.expected)
  assert.equal(result.output.state.owned[result.board], createHash('sha256').update(result.after).digest('hex'))
  assert.ok(!result.output.result.problems.some(problem => problem.key === `preserved:${result.board}`))
}))

// #2432: setup 0.25.1 wrote a board skill and a board script in its data folder for Codex and Antigravity. After the plugin
// updated, the connect left both, so those agents' board command started the 0.25.1 build on a page of its own beside the
// plugin's. Setup's skill stays setup's (#285); its unedited script takes the current build, so every copy runs one board.
const SETUP_0_25_1 = ['0.25.1', '8ccb458bfde41ac5745ed10f3f1dad8e610462c4']
const digest = text => createHash('sha256').update(text).digest('hex')
const setupBoard = f => {
  const script = join(f.home, '.agent-board', 'agent-board.mjs')
  const current = readFileSync(script, 'utf8')
  const cut = current.indexOf('\n') + 1
  return { script, current, head: current.slice(0, cut), body: current.slice(cut) }
}
for (const [agent, skillPath] of [['codex', ['.agents', 'skills']], ['antigravity', ['.gemini', 'config', 'skills']]]) test(`after setup 0.25.1, a connect brings setup's board script to the current build, so the ${agent} skill runs it`, () => withSetup(agent, ({ f, run, setup }) => {
  const { script, current, head, body } = setupBoard(f)
  assert.equal(digest(body), digest(bundle), 'setup from this tree writes the current build')
  const skillFile = join(f.home, ...skillPath, 'agent-board', 'SKILL.md')
  const skill = readFileSync(skillFile, 'utf8')
  assert.ok(skill.includes(script), "setup's skill runs setup's own script")
  for (const mode of ['auto', 'connect']) {
    writeFileSync(script, head + taggedBoard(...SETUP_0_25_1))
    const output = run(mode)
    assert.equal(digest(readFileSync(script, 'utf8')), digest(current), `${mode}: setup's script now runs the current build`)
    assert.equal(readFileSync(skillFile, 'utf8'), skill, `${mode}: setup's skill stays setup's`)
    assert.equal(output.result.problems.some(problem => problem.args?.includes(script)), false, mode)
    assert.equal(output.state.owned[script], undefined, `${mode}: the plugin does not take setup's script as its own`)
  }
  // Setup's next run reads the script as its own, and the plugin's remove leaves it.
  setup('apply')
  assert.equal(digest(readFileSync(script, 'utf8')), digest(current), "setup's next run")
  run('remove')
  assert.equal(digest(readFileSync(script, 'utf8')), digest(current), "the plugin's remove")
  assert.equal(readFileSync(skillFile, 'utf8'), skill)
}))

test("after setup 0.25.1 and a connect that updates its board script, setup's removal takes the script and nothing of the person's", () => withSetup('codex', ({ f, run, setup, recordFile }) => {
  const { script, current, head } = setupBoard(f)
  // Setup 0.25.1's install: its script, and its record naming those bytes, in setup's own form.
  const old = head + taggedBoard(...SETUP_0_25_1)
  writeFileSync(script, old)
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  writeFileSync(recordFile, `${JSON.stringify({ ...record, files: { ...record.files, [script]: digest(old) } }, null, 2)}\n`)
  const notes = join(f.home, '.agent-board', 'my-notes.txt')
  writeFileSync(notes, 'the person\'s own file in setup\'s folder\n')
  const output = run('connect')
  assert.equal(digest(readFileSync(script, 'utf8')), digest(current), 'the connect updates the script')
  assert.equal(JSON.parse(readFileSync(recordFile, 'utf8')).files[script], digest(current), "setup's record names the bytes the connect wrote")
  assert.equal(output.state.owned[script], undefined)
  // Setup's removal may take the files its record lists and the record, and take its own hooks out of the config it names.
  const saved = JSON.parse(readFileSync(recordFile, 'utf8'))
  const key = file => resolve(file).toLowerCase()
  const setups = new Set([...Object.keys(saved.files), recordFile].map(key))
  const before = snapshot(f.home)
  setup('remove')
  assert.equal(existsSync(script), false, "setup's removal takes the script")
  const after = snapshot(f.home)
  assert.deepEqual(Object.keys(before).filter(file => !(file in after) && !setups.has(key(file))), [], "setup's removal takes no file of the person's")
  assert.deepEqual(Object.keys(before).filter(file => file in after && after[file] !== before[file] && key(file) !== key(saved.config ?? '')), [], "setup's removal changes no other file")
  assert.equal(readFileSync(notes, 'utf8'), 'the person\'s own file in setup\'s folder\n')
}))

// The record of an agent with no hook row (DeepSeek) can be the only one that lists setup's script and the shared skill (#2432).
test("after setup 0.25.1 whose only record naming its board is DeepSeek's, a connect brings setup's script to the current build and setup's removal takes it", () => withSetup('deepseek', ({ f, run, setup, recordFile }) => {
  // Codex is installed, but not through setup: its skill is the one setup wrote for DeepSeek.
  mkdirSync(join(f.home, '.codex'), { recursive: true })
  const { script, current, head } = setupBoard(f)
  const skillFile = join(f.home, '.agents', 'skills', 'agent-board', 'SKILL.md')
  const skill = readFileSync(skillFile, 'utf8')
  assert.ok(skill.includes(script), "the skill runs setup's own script")
  const old = head + taggedBoard(...SETUP_0_25_1)
  writeFileSync(script, old)
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  assert.ok(Object.keys(record.files).some(file => resolve(file).toLowerCase() === resolve(script).toLowerCase()), 'the DeepSeek record lists the script')
  writeFileSync(recordFile, `${JSON.stringify({ ...record, files: { ...record.files, [script]: digest(old) } }, null, 2)}\n`)
  const records = readdirSync(join(f.home, '.agent-board')).filter(name => /^install-.*\.json$/.test(name))
  assert.deepEqual(records, ['install-deepseek.json'], "DeepSeek's is the only setup record")
  const notes = join(f.home, '.agent-board', 'my-notes.txt')
  writeFileSync(notes, 'the person\'s own file in setup\'s folder\n')
  const output = run('connect')
  assert.equal(digest(readFileSync(script, 'utf8')), digest(current), "setup's script runs the current build")
  assert.equal(JSON.parse(readFileSync(recordFile, 'utf8')).files[script], digest(current), "DeepSeek's record names the new bytes")
  assert.equal(readFileSync(skillFile, 'utf8'), skill, "setup's skill stays setup's")
  assert.equal(output.state.owned[script], undefined, "the plugin does not take setup's script as its own")
  const saved = JSON.parse(readFileSync(recordFile, 'utf8'))
  const key = file => resolve(file).toLowerCase()
  // The config setup created for DeepSeek goes with it once nothing else is in it.
  const setups = new Set([...Object.keys(saved.files), recordFile, join(f.home, '.dsh', 'cordis.patch.yml')].map(key))
  const before = snapshot(f.home)
  setup('remove')
  assert.equal(existsSync(script), false, "setup's removal takes the script")
  const after = snapshot(f.home)
  assert.deepEqual(Object.keys(before).filter(file => !(file in after) && !setups.has(key(file))), [], "setup's removal takes no file of the person's")
  assert.equal(readFileSync(notes, 'utf8'), 'the person\'s own file in setup\'s folder\n')
}))

// A record that cannot be read can be the only one naming setup's script: the connect names it rather than say nothing
// while Codex still runs the older board (#2432, Greptile's review).
test("after setup 0.25.1 whose only record naming its board is DeepSeek's, a connect that cannot read that record names it and leaves the script", () => withSetup('deepseek', ({ f, run, recordFile }) => {
  const { script, head } = setupBoard(f)
  const old = head + taggedBoard(...SETUP_0_25_1)
  writeFileSync(script, old)
  // A folder in the record's place: it exists, and reading it fails on every system.
  renameSync(recordFile, `${recordFile}.moved`)
  mkdirSync(recordFile)
  const output = run('connect')
  assert.equal(digest(readFileSync(script, 'utf8')), digest(old), "setup's script stays as it was")
  const named = output.result.problems.filter(problem => problem.args?.includes(recordFile))
  assert.deepEqual(named.map(problem => [problem.key, problem.message]), [[`unreadable:${recordFile}`, 'connectBoardReadFailed']])
}))

// The record is read before the agent's config folder is looked for: one that was moved or removed since setup still
// leaves its record naming setup's script (#2432, SUPERD6's second point).
test("after setup 0.25.1 for Codex whose config folder is gone since, a connect still brings setup's script to the current build", () => withSetup('codex', ({ f, run, recordFile }) => {
  const { script, current, head } = setupBoard(f)
  const old = head + taggedBoard(...SETUP_0_25_1)
  writeFileSync(script, old)
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  writeFileSync(recordFile, `${JSON.stringify({ ...record, files: { ...record.files, [script]: digest(old) } }, null, 2)}\n`)
  renameSync(join(f.home, '.codex'), join(f.home, '.codex-moved'))
  run('connect')
  assert.equal(digest(readFileSync(script, 'utf8')), digest(current), "setup's script runs the current build")
  assert.equal(JSON.parse(readFileSync(recordFile, 'utf8')).files[script], digest(current), "Codex's record names the new bytes")
}))

test("a connect leaves setup's edited board script as it is and names it in one line", () => withSetup('codex', ({ f, run }) => {
  const { script, head } = setupBoard(f)
  const old = taggedBoard(...SETUP_0_25_1)
  const settings = JSON.parse(head.slice('globalThis.AGENT_BOARD = '.length))
  const edits = [
    head + old + '\n// Synthetic personal edit\n',
    `globalThis.AGENT_BOARD = ${JSON.stringify({ ...settings, port: 4000 })}\n${old}`,
    `globalThis.AGENT_BOARD = ${JSON.stringify({ ...settings, codexRoot: join(f.home, 'elsewhere') })}\n${old}`,
    // A newer setup's hook version: hook workers of this build would refuse its hooks, so the copy is not this build's to take.
    `globalThis.AGENT_BOARD = ${JSON.stringify({ ...settings, hookVersion: 2 })}\n${old}`,
  ]
  for (const edited of edits) {
    writeFileSync(script, edited)
    const output = run('connect')
    assert.equal(digest(readFileSync(script, 'utf8')), digest(edited), 'the edited copy stays')
    const named = output.result.problems.filter(problem => problem.key === `setupBoardKept:${script}`)
    assert.deepEqual(named.map(problem => [problem.message, problem.args]), [['connectSetupBoardKept', [script]]])
    assert.equal(output.result.text.split('\n').filter(line => line.includes(script)).length, 1, 'one line names it')
  }
}))

test("a second setup writer that changes setup's board script while a connect updates it keeps its copy, and the next connect updates that copy", () => withSetup('codex', ({ f, env, run, recordFile }) => {
  const { script, head, body } = setupBoard(f)
  const old = taggedBoard(...SETUP_0_25_1)
  const settings = JSON.parse(head.slice('globalThis.AGENT_BOARD = '.length))
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  const recorded = text => `${JSON.stringify({ ...record, files: { ...record.files, [script]: digest(text) } }, null, 2)}\n`
  writeFileSync(script, head + old)
  writeFileSync(recordFile, recorded(head + old))
  // The second writer: setup 0.25.1 run again in Traditional Chinese, landing right after the connect read the script.
  // Like setup, it writes the script and then its record.
  const other = `globalThis.AGENT_BOARD = ${JSON.stringify({ ...settings, lang: 'zh-TW' })}\n${old}`
  const intercept = join(f.home, 'intercept-second-setup-writer.mjs')
  writeFileSync(intercept, `
import fs from 'node:fs'
import { resolve } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
const options = ${JSON.stringify({ script, other, recordFile, record: recorded(other) })}
const read = fs.readFileSync
let held = false
fs.readFileSync = function (file, ...rest) {
  const text = read.call(this, file, ...rest)
  if (!held && typeof file === 'string' && resolve(file).toLowerCase() === resolve(options.script).toLowerCase()) {
    held = true
    fs.writeFileSync(options.script, options.other)
    fs.writeFileSync(options.recordFile, options.record)
  }
  return text
}
syncBuiltinESMExports()
`)
  const raced = f.command(f.request('connect', { lang: 'en', openclawVersion: '2026.10.1' }), { cwd: f.home, env: { ...env, NODE_OPTIONS: `--import=${pathToFileURL(intercept).href}` } })
  assert.equal(raced.status, 0, raced.stderr + raced.stdout)
  const output = JSON.parse(raced.stdout)
  assert.equal(digest(readFileSync(script, 'utf8')), digest(other), "the second writer's copy stays")
  const named = output.result.problems.filter(problem => problem.args?.includes(script))
  assert.deepEqual(named.map(problem => [problem.key, problem.message]), [[`writeFailed:${script}`, 'connectBoardFailed']])
  assert.equal(output.result.text.split('\n').filter(line => line.includes(script)).length, 1, 'one line names it')
  assert.equal(output.state.owned[script], undefined)
  assert.equal(output.state.pending, undefined, 'no step is left for a later run to recover')
  assert.equal(readFileSync(recordFile, 'utf8'), recorded(other), "the second writer's record stays")
  const next = run('connect')
  const updated = `globalThis.AGENT_BOARD = ${JSON.stringify({ ...settings, lang: 'zh-TW' })}\n${body}`
  assert.equal(digest(readFileSync(script, 'utf8')), digest(updated), "the next connect brings the second writer's copy to the current build, in its language")
  assert.equal(readFileSync(recordFile, 'utf8'), recorded(updated), "and setup's record names it")
  assert.equal(next.result.problems.some(problem => problem.args?.includes(script)), false)
}))

test("a connect that cannot read or write setup's board script names it in one line, and the next connect updates it", () => withSetup('codex', ({ f, env, run, recordFile }) => {
  const { script, current, head } = setupBoard(f)
  const old = head + taggedBoard(...SETUP_0_25_1)
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  const recorded = text => `${JSON.stringify({ ...record, files: { ...record.files, [script]: digest(text) } }, null, 2)}\n`
  // A preload refuses the connect's read of the script, or its write over the script, as a denied disk would.
  for (const [failure, key, message] of [['read', 'unreadable', 'connectBoardReadFailed'], ['write', 'writeFailed', 'connectBoardFailed']]) {
    writeFileSync(script, old)
    writeFileSync(recordFile, recorded(old))
    const intercept = join(f.home, `intercept-setup-board-${failure}.mjs`)
    writeFileSync(intercept, `
import fs from 'node:fs'
import { resolve } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
const options = ${JSON.stringify({ script, failure })}
const isScript = file => typeof file === 'string' && resolve(file).toLowerCase() === resolve(options.script).toLowerCase()
const denied = () => Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
const read = fs.readFileSync, rename = fs.renameSync
fs.readFileSync = function (file, ...rest) {
  if (options.failure === 'read' && isScript(file)) throw denied()
  return read.call(this, file, ...rest)
}
fs.renameSync = function (from, to) {
  if (options.failure === 'write' && isScript(to)) throw denied()
  return rename.call(this, from, to)
}
syncBuiltinESMExports()
`)
    const failed = f.command(f.request('connect', { lang: 'en', openclawVersion: '2026.10.1' }), { cwd: f.home, env: { ...env, NODE_OPTIONS: `--import=${pathToFileURL(intercept).href}` } })
    assert.equal(failed.status, 0, failed.stderr + failed.stdout)
    const output = JSON.parse(failed.stdout)
    assert.equal(digest(readFileSync(script, 'utf8')), digest(old), `${failure}: the script stays as it was`)
    const named = output.result.problems.filter(problem => problem.args?.includes(script))
    assert.deepEqual(named.map(problem => [problem.key, problem.message]), [[`${key}:${script}`, message]], failure)
    assert.equal(output.result.text.split('\n').filter(line => line.includes(script)).length, 1, `${failure}: one line names it`)
    assert.equal(output.state.pending, undefined, `${failure}: no step is left for a later run to recover`)
    assert.deepEqual(readdirSync(join(f.home, '.agent-board')).filter(name => name.endsWith('.tmp')), [], `${failure}: no temporary file is left`)
    // Setup's record takes the new bytes before the script does, and gets its own bytes back when the script's write fails.
    assert.equal(readFileSync(recordFile, 'utf8'), recorded(old), `${failure}: setup's record names the old script again`)
    const next = run('connect')
    assert.equal(digest(readFileSync(script, 'utf8')), digest(current), `${failure}: the next connect brings the script to the current build`)
    assert.equal(readFileSync(recordFile, 'utf8'), recorded(current), `${failure}: setup's record names it`)
    assert.equal(next.result.problems.some(problem => problem.args?.includes(script)), false, failure)
  }
}))

// A preload that refuses the rename over `refused`, or writes `text` into `changed` right after the connect's first read of it.
const recordIntercept = (f, name, { refused, changed, text }) => {
  const file = join(f.home, `intercept-${name}.mjs`)
  writeFileSync(file, `
import fs from 'node:fs'
import { resolve } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
const options = ${JSON.stringify({ refused, changed, text })}
const same = (file, other) => typeof file === 'string' && typeof other === 'string' && resolve(file).toLowerCase() === resolve(other).toLowerCase()
const read = fs.readFileSync, rename = fs.renameSync
let held = false
fs.readFileSync = function (file, ...rest) {
  const result = read.call(this, file, ...rest)
  if (!held && same(file, options.changed)) { held = true; fs.writeFileSync(options.changed, options.text) }
  return result
}
fs.renameSync = function (from, to) {
  if (same(to, options.refused)) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
  return rename.call(this, from, to)
}
syncBuiltinESMExports()
`)
  return `--import=${pathToFileURL(file).href}`
}

test("a connect whose write of setup's record or script fails leaves setup's record as it was, so setup's removal still takes the old script", () => withSetup('codex', ({ f, env, setup, recordFile }) => {
  const { script, head } = setupBoard(f)
  const old = head + taggedBoard(...SETUP_0_25_1)
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  const saved = `${JSON.stringify({ ...record, files: { ...record.files, [script]: digest(old) } }, null, 2)}\n`
  const another = `${JSON.stringify({ ...record, files: { ...record.files, [script]: digest(old) }, note: 'another writer' }, null, 2)}\n`
  const cases = [
    ['the record write fails', { refused: recordFile }, recordFile, saved],
    ['another writer changes the record after the connect read it', { changed: recordFile, text: another }, recordFile, another],
    ['the script write fails', { refused: script }, script, saved],
  ]
  for (const [name, options, failed, expected] of cases) {
    writeFileSync(script, old)
    writeFileSync(recordFile, saved)
    const result = f.command(f.request('connect', { lang: 'en', openclawVersion: '2026.10.1' }), { cwd: f.home, env: { ...env, NODE_OPTIONS: recordIntercept(f, name.replace(/\W+/g, '-'), options) } })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    const output = JSON.parse(result.stdout)
    assert.equal(digest(readFileSync(script, 'utf8')), digest(old), `${name}: the script stays as it was`)
    assert.equal(readFileSync(recordFile, 'utf8'), expected, `${name}: setup's record holds its bytes as they were`)
    const named = output.result.problems.filter(problem => problem.args?.some(arg => arg === script || arg === recordFile))
    assert.deepEqual(named.map(problem => [problem.key, problem.message]), [[`writeFailed:${failed}`, 'connectBoardFailed']], name)
    assert.equal(output.state.pending, undefined, `${name}: no step is left for a later run to recover`)
  }
  setup('remove')
  assert.equal(existsSync(script), false, "setup's removal takes the old script")
}))

test("a connect whose script write lands but whose state save then fails keeps setup's record on the new bytes, so setup's removal takes the script", () => withSetup('codex', ({ f, env, setup, recordFile }) => {
  const { script, current, head } = setupBoard(f)
  const old = head + taggedBoard(...SETUP_0_25_1)
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  const recorded = text => `${JSON.stringify({ ...record, files: { ...record.files, [script]: digest(text) } }, null, 2)}\n`
  writeFileSync(script, old)
  writeFileSync(recordFile, recorded(old))
  // The rename over the script lands; the connect's next save of its own state (legacy-connect.json) is refused once.
  const intercept = join(f.home, 'intercept-save-after-script.mjs')
  writeFileSync(intercept, `
import fs from 'node:fs'
import { basename, resolve } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
const options = ${JSON.stringify({ script })}
const rename = fs.renameSync
let isLanded = false, isRefused = false
fs.renameSync = function (from, to) {
  if (isLanded && !isRefused && typeof to === 'string' && basename(to) === 'legacy-connect.json') {
    isRefused = true
    throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
  }
  const result = rename.call(this, from, to)
  if (typeof to === 'string' && resolve(to).toLowerCase() === resolve(options.script).toLowerCase()) isLanded = true
  return result
}
syncBuiltinESMExports()
`)
  const result = f.command(f.request('connect', { lang: 'en', openclawVersion: '2026.10.1' }), { cwd: f.home, env: { ...env, NODE_OPTIONS: `--import=${pathToFileURL(intercept).href}` } })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  const output = JSON.parse(result.stdout)
  assert.equal(digest(readFileSync(script, 'utf8')), digest(current), 'the script write landed')
  assert.equal(readFileSync(recordFile, 'utf8'), recorded(current), "setup's record keeps the new bytes")
  const named = output.result.problems.filter(problem => problem.args?.some(arg => arg === script || arg === recordFile))
  assert.deepEqual(named.map(problem => [problem.key, problem.message]), [[`writeFailed:${script}`, 'connectBoardFailed']], 'one line names the failed save')
  setup('remove')
  assert.equal(existsSync(script), false, "setup's removal takes the script")
}))

test("a connect changes only the script's hash in setup's record, and changes nothing when the record names the script under another spelling", () => withSetup('codex', ({ f, run, recordFile }) => {
  const { script, current, head } = setupBoard(f)
  const old = head + taggedBoard(...SETUP_0_25_1)
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  const entry = (key, text) => `${JSON.stringify(key)}: ${JSON.stringify(digest(text))}`
  const written = `${JSON.stringify({ ...record, files: { ...record.files, [script]: digest(old) } }, null, 2)}\n`
  // The person's own spacing and a number above JavaScript's safe range: a parse and a rewrite would change both.
  const odd = written.replace('{\n', '{   "count" :  12345678901234567890123,\n\n').replace('\n}\n', '\n   }  \n')
  writeFileSync(script, old)
  writeFileSync(recordFile, odd)
  run('connect')
  assert.equal(digest(readFileSync(script, 'utf8')), digest(current), 'the script takes the current build')
  assert.equal(readFileSync(recordFile, 'utf8'), odd.replace(entry(script, old), entry(script, current)), "only the script's hash changes")
  // The same path with a `.` folder in it: setup's removal looks up the exact path, so this entry would not take the script.
  const other = `${dirname(script)}${script.includes('\\') ? '\\' : '/'}.${script.includes('\\') ? '\\' : '/'}agent-board.mjs`
  const spelled = written.replace(JSON.stringify(script), JSON.stringify(other))
  writeFileSync(script, old)
  writeFileSync(recordFile, spelled)
  const output = run('connect')
  assert.equal(digest(readFileSync(script, 'utf8')), digest(old), 'the script stays as it was')
  assert.equal(readFileSync(recordFile, 'utf8'), spelled, 'the record stays as it was')
  const named = output.result.problems.filter(problem => problem.args?.includes(script))
  assert.deepEqual(named.map(problem => [problem.key, problem.message]), [[`setupBoardKept:${script}`, 'connectSetupBoardKept']])
  assert.equal(output.result.text.split('\n').filter(line => line.includes(script)).length, 1, 'one line names it')
}))

// Windows finds a path in any letter case: a setup run with `--home` spelled in other case records the script that way,
// and the hash moves under that spelling, the one setup's removal looks up (#2432).
test("on Windows a connect brings setup's script to the current build when setup's record spells its path in other letter case", { skip: process.platform === 'win32' ? false : 'only Windows paths ignore letter case' }, () => withSetup('codex', ({ f, run, recordFile }) => {
  const { script, current, head } = setupBoard(f)
  const old = head + taggedBoard(...SETUP_0_25_1)
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  const spelled = script.toUpperCase()
  const files = Object.fromEntries(Object.entries(record.files).map(([file, hash]) => file === script ? [spelled, digest(old)] : [file, hash]))
  assert.ok(spelled in files, "the record lists the script")
  const written = `${JSON.stringify({ ...record, files }, null, 2)}\n`
  writeFileSync(script, old)
  writeFileSync(recordFile, written)
  const output = run('connect')
  assert.equal(digest(readFileSync(script, 'utf8')), digest(current), "setup's script runs the current build")
  const entry = text => `${JSON.stringify(spelled)}: ${JSON.stringify(digest(text))}`
  assert.equal(readFileSync(recordFile, 'utf8'), written.replace(entry(old), entry(current)), "only the hash changes, under the record's own spelling")
  assert.equal(output.result.problems.some(problem => problem.args?.includes(script)), false)
}))

// A progress.md the person picked by hand in setup's settings line is theirs: it stays, and only the build changes. The
// record names the bytes setup wrote, not the edited ones, so it stays as it is, and setup's removal leaves the script as
// it did before the connect (#2432).
test("a connect keeps the progress.md the person set by hand in setup's board script and brings the rest to the current build", () => withSetup('codex', ({ f, run, recordFile }) => {
  const { script, head, body } = setupBoard(f)
  const old = head + taggedBoard(...SETUP_0_25_1)
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  const written = `${JSON.stringify({ ...record, files: { ...record.files, [script]: digest(old) } }, null, 2)}\n`
  writeFileSync(recordFile, written)
  const settings = JSON.parse(head.slice('globalThis.AGENT_BOARD = '.length))
  const line = `globalThis.AGENT_BOARD = ${JSON.stringify({ ...settings, path: join(f.home, 'notes', 'progress.md') })}\n`
  writeFileSync(script, line + taggedBoard(...SETUP_0_25_1))
  const output = run('connect')
  assert.equal(digest(readFileSync(script, 'utf8')), digest(line + body), 'the hand-set progress.md stays, with the current build')
  assert.equal(readFileSync(recordFile, 'utf8'), written, "setup's record stays on the bytes setup wrote")
  assert.equal(output.result.problems.some(problem => problem.args?.includes(script)), false)
}))

// #2488: setup 0.25.1's own install, written by that release's bundle run as setup runs it (scripts/setup-codex.mjs): its
// board script, its hook worker agent-board-hook.mjs, one file for every agent setup set up in the folder, and a record per
// agent naming the bytes of each. A board script of this build leaves a message's acceptance to the worker only when the
// worker takes it (#1886), which 0.25.1's does not, so with only the script updated (#2432) the board could read Delivered
// for a message the agent never got.
const HOOK_ACCEPTS = 'AGENT_BOARD_HOOK_ACCEPTS'
const isCurrentWorker = text => text.includes(HOOK_ACCEPTS)
// `homeAs`: the spelling of the home setup is given with --home; `data`: a data folder setup is given with --data-dir.
const withOldSetup = (agents, check, { homeAs = home => home, data } = {}) => fixture(async f => {
  const env = setupEnv(f.home)
  const release = join(f.home, 'setup-0.25.1', 'agent-board.mjs')
  mkdirSync(dirname(release))
  writeFileSync(release, taggedBoard(...SETUP_0_25_1))
  const setupHome = homeAs(f.home)
  const dataArgs = data === undefined ? [] : ['--data-dir', data(f.home)]
  for (const agent of agents) {
    mkdirSync(join(f.home, SETUP_SIGNS[agent]), { recursive: true })
    const installed = spawnSync(process.execPath, [release, '--codex-setup', '--home', setupHome, ...dataArgs, '--json', '--agent', agent, '--apply'], { cwd: f.home, env, encoding: 'utf8', windowsHide: true, timeout: 30000 })
    assert.equal(installed.status, 0, installed.stderr + installed.stdout)
  }
  const folder = data === undefined ? join(setupHome, '.agent-board') : data(f.home)
  const script = join(folder, 'agent-board.mjs'), worker = join(folder, 'agent-board-hook.mjs')
  const records = agents.map(agent => join(folder, `install-${agent}.json`))
  const oldWorker = readFileSync(worker, 'utf8')
  assert.equal(isCurrentWorker(oldWorker), false, "setup 0.25.1's worker leaves the acceptance to the board script")
  const hashOf = (record, file = worker) => JSON.parse(readFileSync(record, 'utf8')).files[file]
  for (const record of records) assert.equal(hashOf(record), digest(oldWorker), `${basename(record)} names the worker's bytes`)
  const command = (mode, extra = {}) => f.command(f.request(mode, { lang: 'en', openclawVersion: '2026.10.1' }), { cwd: f.home, env: { ...env, ...extra } })
  const run = (mode, extra) => {
    const result = command(mode, extra)
    assert.equal(result.status, 0, result.stderr + result.stdout)
    return JSON.parse(result.stdout)
  }
  // Setup from this tree: its next run, or its removal through the script in its folder.
  const setup = (agent, action) => {
    const done = spawnSync(process.execPath, action === 'apply' ? [resolve('scripts/setup-agent.mjs'), '--home', setupHome, ...dataArgs, '--agent', agent, '--apply', '--json'] : [script, '--codex-remove', '--agent', agent, '--apply'], {
      cwd: f.home, env, encoding: 'utf8', windowsHide: true, timeout: 30000,
    })
    assert.equal(done.status, 0, done.stderr + done.stdout)
    return done.stdout
  }
  // Setup's record of the worker set to name these bytes.
  const recordWorker = (record, text) => {
    const saved = JSON.parse(readFileSync(record, 'utf8'))
    writeFileSync(record, `${JSON.stringify({ ...saved, files: { ...saved.files, [worker]: digest(text) } }, null, 2)}\n`)
  }
  await check({ f, env, command, run, setup, setupHome, folder, script, worker, records, oldWorker, hashOf, recordWorker })
})
// The problems of a connect's output that name a file, and the lines of its reply that do.
const naming = (output, file) => output.result.problems.filter(problem => problem.args?.includes(file)).map(problem => [problem.key, problem.message])
const linesNaming = (output, file) => output.result.text.split('\n').filter(line => line.includes(file)).length
const withPreload = (f, name, source) => {
  const file = join(f.home, `intercept-${name}.mjs`)
  writeFileSync(file, `import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, resolve } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
const same = (file, other) => typeof file === 'string' && resolve(file).toLowerCase() === resolve(other).toLowerCase()
const denied = () => Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
const read = fs.readFileSync, rename = fs.renameSync
${source}
syncBuiltinESMExports()
`)
  return { NODE_OPTIONS: `--import=${pathToFileURL(file).href}` }
}

test("after setup 0.25.1, a connect brings setup's hook worker to the board script's build, and setup's next run changes neither", () => withOldSetup(['codex'], ({ run, setup, script, worker, records: [record], oldWorker, hashOf }) => {
  // A connect by hand on setup 0.25.1's files; then the session start's connect, after an earlier connect updated only the script.
  for (const mode of ['connect', 'auto']) {
    const output = run(mode)
    const updated = readFileSync(worker, 'utf8')
    assert.ok(isCurrentWorker(updated), `${mode}: setup's worker takes the acceptance after its own write to the agent`)
    assert.equal(hashOf(record), digest(updated), `${mode}: setup's record names the worker's new bytes`)
    assert.equal(hashOf(record, script), digest(readFileSync(script, 'utf8')), `${mode}: and the board script's`)
    assert.deepEqual(naming(output, worker), [], mode)
    assert.equal(output.state.owned[worker], undefined, `${mode}: the plugin does not take setup's worker as its own`)
    if (mode === 'connect') {
      writeFileSync(worker, oldWorker)
      writeFileSync(record, readFileSync(record, 'utf8').replace(digest(updated), digest(oldWorker)))
    }
  }
  // Setup rewrites a file of its own that is not what it writes: the connect wrote setup's own worker for this home and script.
  const worked = readFileSync(worker, 'utf8'), board = readFileSync(script, 'utf8')
  setup('codex', 'apply')
  assert.equal(readFileSync(worker, 'utf8'), worked, "setup's next run keeps the worker as the connect wrote it")
  assert.equal(readFileSync(script, 'utf8'), board, 'and the board script')
  assert.equal(hashOf(record), digest(worked), 'and its record names the same bytes')
}))

test("after setup 0.25.1 and a connect that updates its hook worker, setup's removal takes the worker and nothing of the person's", () => withOldSetup(['codex'], ({ f, run, setup, folder, script, worker, records: [record] }) => {
  const notes = join(folder, 'my-notes.txt')
  writeFileSync(notes, 'the person\'s own file in setup\'s folder\n')
  run('connect')
  assert.ok(isCurrentWorker(readFileSync(worker, 'utf8')), 'the connect updates the worker')
  const saved = JSON.parse(readFileSync(record, 'utf8'))
  const key = file => resolve(file).toLowerCase()
  const setups = new Set([...Object.keys(saved.files), record].map(key))
  const before = snapshot(f.home)
  setup('codex', 'remove')
  assert.equal(existsSync(worker), false, "setup's removal takes the worker")
  assert.equal(existsSync(script), false, 'and the board script')
  const after = snapshot(f.home)
  assert.deepEqual(Object.keys(before).filter(file => !(file in after) && !setups.has(key(file))), [], "setup's removal takes no file of the person's")
  assert.equal(readFileSync(notes, 'utf8'), 'the person\'s own file in setup\'s folder\n')
}))

test("a remove leaves setup's hook worker and setup's records as they are", () => withOldSetup(['codex'], ({ run, worker, records: [record], oldWorker }) => {
  run('connect')
  const updated = readFileSync(worker, 'utf8')
  assert.ok(isCurrentWorker(updated), 'the connect updates the worker')
  // Setup 0.25.1's worker and hash back: the plugin's remove takes its own connection away and changes nothing of setup's.
  writeFileSync(worker, oldWorker)
  writeFileSync(record, readFileSync(record, 'utf8').replace(digest(updated), digest(oldWorker)))
  const recorded = readFileSync(record, 'utf8')
  run('remove')
  assert.equal(readFileSync(worker, 'utf8'), oldWorker, 'the worker stays')
  assert.equal(readFileSync(record, 'utf8'), recorded, "and setup's record")
}))

test("after setup 0.25.1 for two agents that share one hook worker, a connect moves the worker's hash in each record that names it", () => withOldSetup(['codex', 'antigravity'], ({ run, setup, worker, records, oldWorker, hashOf }) => {
  const [codex, antigravity] = records
  // Antigravity's record names other bytes for the worker, as one an earlier setup run may have left; Codex's names these.
  const other = readFileSync(antigravity, 'utf8').replace(digest(oldWorker), 'f'.repeat(64))
  writeFileSync(antigravity, other)
  const output = run('connect')
  const updated = readFileSync(worker, 'utf8')
  assert.ok(isCurrentWorker(updated), 'one write updates the worker both agents run')
  for (const record of records) assert.equal(hashOf(record), digest(updated), `${basename(record)} names the new bytes`)
  assert.deepEqual(naming(output, worker), [])
  // Each agent's removal leaves the worker while the other still uses it; the last one takes it.
  setup('codex', 'remove')
  assert.ok(existsSync(worker), "Codex's removal leaves the worker Antigravity runs")
  assert.equal(existsSync(codex), false)
  setup('antigravity', 'remove')
  assert.equal(existsSync(worker), false, "Antigravity's removal takes it")
}))

test("after setup 0.25.1 whose only record is DeepSeek's, a connect brings setup's hook worker to the current build and setup's removal takes it", () => withOldSetup(['deepseek'], ({ run, setup, folder, worker, records: [record], hashOf }) => {
  assert.deepEqual(readdirSync(folder).filter(name => /^install-.*\.json$/.test(name)), ['install-deepseek.json'], "DeepSeek's is the only setup record")
  const output = run('connect')
  const updated = readFileSync(worker, 'utf8')
  assert.ok(isCurrentWorker(updated), "setup's worker runs the current build")
  assert.equal(hashOf(record), digest(updated), "DeepSeek's record names the new bytes")
  assert.deepEqual(naming(output, worker), [])
  setup('deepseek', 'remove')
  assert.equal(existsSync(worker), false, "setup's removal takes the worker")
}))

test("a connect leaves setup's edited hook worker as it is and names it in one line that says to rename it and run setup again", () => withOldSetup(['codex'], ({ run, setup, worker, records: [record], oldWorker, hashOf, recordWorker }) => {
  // The worker edited after setup wrote it; then the worker as setup wrote it, with setup's record of it edited.
  for (const [text, hash] of [[`${oldWorker}// Synthetic personal edit\n`, digest(oldWorker)], [oldWorker, 'e'.repeat(64)]]) {
    writeFileSync(worker, text)
    const saved = JSON.parse(readFileSync(record, 'utf8'))
    writeFileSync(record, `${JSON.stringify({ ...saved, files: { ...saved.files, [worker]: hash } }, null, 2)}\n`)
    // Said again by the next connect, in one line each time.
    for (const time of ['first', 'next']) {
      const output = run('connect')
      assert.equal(readFileSync(worker, 'utf8'), text, `${time}: the worker stays`)
      assert.equal(hashOf(record), hash, `${time}: and setup's record of it`)
      assert.deepEqual(naming(output, worker), [[`setupWorkerKept:${worker}`, 'connectSetupWorkerKept']], time)
      assert.equal(linesNaming(output, worker), 1, `${time}: one line names it`)
      const line = output.result.text.split('\n').find(one => one.includes(worker))
      assert.match(line, /rename it and run setup again, with the same --home and --data-dir as before if you gave it any/, `${time}: it says what to do`)
    }
  }
  // What the line says: with the edited copy renamed, setup writes this build's worker.
  renameSync(worker, `${worker}.mine`)
  recordWorker(record, oldWorker)
  setup('codex', 'apply')
  assert.ok(isCurrentWorker(readFileSync(worker, 'utf8')), "setup's run writes the current worker")
}))

test("a connect leaves a hook worker written for another home or another board script as it is and names it in one line", () => withOldSetup(['codex'], ({ f, run, script, worker, records: [record], oldWorker, hashOf, recordWorker }) => {
  // A folder that is not there (a link since deleted reads the same), then the same folder there.
  const home = join(f.home, 'another-home'), folder = join(f.home, 'elsewhere')
  // Outside Windows a backslash is a letter of a name, so these two name other folders than the home and setup's folder.
  const backslashed = process.platform === 'win32' ? [] : [[f.home, f.home.replace(/\/(?=[^/]+$)/, '\\')], [script, `${f.home}\\.agent-board/agent-board.mjs`]]
  for (const [from, to, made] of [[f.home, home], [f.home, home, home], [script, join(folder, 'agent-board.mjs')], [script, join(folder, 'agent-board.mjs'), folder], ...backslashed]) {
    if (made !== undefined) mkdirSync(made)
    const text = oldWorker.split(JSON.stringify(from)).join(JSON.stringify(to))
    assert.notEqual(text, oldWorker, `the worker names ${basename(from)}`)
    writeFileSync(worker, text)
    recordWorker(record, text)
    const output = run('connect')
    assert.equal(readFileSync(worker, 'utf8'), text, 'the worker stays')
    assert.equal(hashOf(record), digest(text), "and setup's record of it")
    assert.deepEqual(naming(output, worker), [[`setupWorkerKept:${worker}`, 'connectSetupWorkerKept']])
    assert.equal(linesNaming(output, worker), 1, 'one line names it')
  }
}))

test("a connect that keeps setup's board script leaves its hook worker unnamed, and the connect after the script is setup's again updates both", () => withOldSetup(['codex'], ({ run, script, worker, records: [record], oldWorker, hashOf }) => {
  const original = readFileSync(script, 'utf8')
  writeFileSync(script, `${original}\n// Synthetic personal edit\n`)
  const kept = run('connect')
  assert.equal(readFileSync(worker, 'utf8'), oldWorker, 'the worker stays beside the kept script')
  assert.deepEqual(naming(kept, script).map(([key]) => key), [`setupBoardKept:${script}`], 'the script is named')
  assert.deepEqual(naming(kept, worker), [], 'the worker is not')
  writeFileSync(script, original)
  const output = run('connect')
  const updated = readFileSync(worker, 'utf8')
  assert.ok(isCurrentWorker(updated), 'the worker takes the build of the script beside it')
  assert.equal(hashOf(record), digest(updated))
  assert.deepEqual(naming(output, worker), [])
}))

test("a connect that already brought setup's hook worker to this build writes nothing more, and one that finds no worker writes none", () => withOldSetup(['codex'], ({ run, worker, records: [record] }) => {
  run('connect')
  assert.ok(isCurrentWorker(readFileSync(worker, 'utf8')), 'the first connect updates the worker')
  const past = Math.floor(Date.now() / 1000) - 3600
  for (const file of [worker, record]) utimesSync(file, past, past)
  const output = run('connect')
  for (const file of [worker, record]) assert.equal(Math.floor(statSync(file).mtimeMs / 1000), past, `${basename(file)} is not written again`)
  assert.deepEqual(naming(output, worker), [])
  unlinkSync(worker)
  const missing = run('connect')
  assert.equal(existsSync(worker), false, 'no worker is created')
  assert.deepEqual(naming(missing, worker), [])
}))

test("a second setup writer that changes setup's hook worker while a connect updates it keeps its copy, and the next connect updates that copy", () => withOldSetup(['codex'], ({ f, command, run, worker, records: [record], oldWorker, hashOf, recordWorker }) => {
  // The second writer: another setup run, landing right after the connect read the worker, or after it also read setup's
  // record. Like setup, it writes the worker and then its record. Read before the record, the worker is no longer the bytes
  // the record names, so it is kept as an edit; read after, the connect's write finds it changed and fails.
  for (const [after, key, message] of [['worker', 'setupWorkerKept', 'connectSetupWorkerKept'], ['record', 'writeFailed', 'connectBoardFailed']]) {
    writeFileSync(worker, oldWorker)
    recordWorker(record, oldWorker)
    const other = `${oldWorker}// Synthetic second writer after the ${after}\n`
    const raced = command('connect', withPreload(f, `second-worker-writer-${after}`, `const options = ${JSON.stringify({ worker, record, other, after })}
let isWorkerRead = false, held = false
fs.readFileSync = function (file, ...rest) {
  const text = read.call(this, file, ...rest)
  if (same(file, options.worker)) isWorkerRead = true
  if (!held && isWorkerRead && same(file, options[options.after])) {
    held = true
    fs.writeFileSync(options.worker, options.other)
    const saved = JSON.parse(read.call(fs, options.record, 'utf8'))
    saved.files[options.worker] = createHash('sha256').update(options.other).digest('hex')
    fs.writeFileSync(options.record, JSON.stringify(saved, null, 2) + '\\n')
  }
  return text
}`))
    assert.equal(raced.status, 0, raced.stderr + raced.stdout)
    const output = JSON.parse(raced.stdout)
    assert.equal(readFileSync(worker, 'utf8'), other, `after the ${after}: the second writer's copy stays`)
    assert.equal(hashOf(record), digest(other), `after the ${after}: and its record`)
    assert.deepEqual(naming(output, worker), [[`${key}:${worker}`, message]], `after the ${after}`)
    assert.equal(linesNaming(output, worker), 1, `after the ${after}: one line names it`)
    assert.equal(output.state.pending, undefined, `after the ${after}: no step is left for a later run to recover`)
    const next = run('connect')
    const updated = readFileSync(worker, 'utf8')
    assert.ok(isCurrentWorker(updated), `after the ${after}: the next connect brings the second writer's copy to this build`)
    assert.equal(hashOf(record), digest(updated), `after the ${after}: and setup's record names it`)
    assert.deepEqual(naming(next, worker), [], `after the ${after}`)
  }
}))

test("a connect that cannot read or write setup's hook worker names it in one line, and the next connect updates it", () => withOldSetup(['codex'], ({ f, command, run, folder, worker, records: [record], oldWorker, hashOf, recordWorker }) => {
  // A preload refuses the connect's read of the worker, or its write over the worker, as a denied disk would.
  for (const [failure, key, message] of [['read', 'unreadable', 'connectBoardReadFailed'], ['write', 'writeFailed', 'connectBoardFailed']]) {
    writeFileSync(worker, oldWorker)
    recordWorker(record, oldWorker)
    const failed = command('connect', withPreload(f, `setup-worker-${failure}`, `const options = ${JSON.stringify({ worker, failure })}
fs.readFileSync = function (file, ...rest) {
  if (options.failure === 'read' && same(file, options.worker)) throw denied()
  return read.call(this, file, ...rest)
}
fs.renameSync = function (from, to) {
  if (options.failure === 'write' && same(to, options.worker)) throw denied()
  return rename.call(this, from, to)
}`))
    assert.equal(failed.status, 0, failed.stderr + failed.stdout)
    const output = JSON.parse(failed.stdout)
    assert.equal(readFileSync(worker, 'utf8'), oldWorker, `${failure}: the worker stays as it was`)
    assert.equal(hashOf(record), digest(oldWorker), `${failure}: and setup's record of it`)
    assert.deepEqual(naming(output, worker), [[`${key}:${worker}`, message]], failure)
    assert.equal(linesNaming(output, worker), 1, `${failure}: one line names it`)
    assert.equal(output.state.pending, undefined, `${failure}: no step is left for a later run to recover`)
    assert.deepEqual(readdirSync(folder).filter(name => name.endsWith('.tmp')), [], `${failure}: no temporary file is left`)
    const next = run('connect')
    const updated = readFileSync(worker, 'utf8')
    assert.ok(isCurrentWorker(updated), `${failure}: the next connect updates the worker`)
    assert.equal(hashOf(record), digest(updated), `${failure}: and setup's record names it`)
    assert.deepEqual(naming(next, worker), [], failure)
  }
}))

test("a connect stopped after setup's hook worker landed and before its records is finished by the next connect, so setup's removal takes the worker", () => withOldSetup(['codex'], ({ f, command, run, setup, worker, records: [record], oldWorker, hashOf, recordWorker }) => {
  // Stopped: the connect's process ends right after the worker's rename. Refused: the rename over the record fails. Changed:
  // another writer changes the record after the connect read it.
  for (const way of ['stopped', 'refused', 'changed']) {
    writeFileSync(worker, oldWorker)
    recordWorker(record, oldWorker)
    const result = command('connect', withPreload(f, `worker-then-record-${way}`, `const options = ${JSON.stringify({ worker, record, way })}
let isLanded = false
fs.renameSync = function (from, to) {
  if (isLanded && options.way === 'refused' && same(to, options.record)) throw denied()
  const result = rename.call(this, from, to)
  if (!isLanded && same(to, options.worker)) {
    isLanded = true
    if (options.way === 'stopped') process.kill(process.pid, 'SIGKILL')
    if (options.way === 'changed') fs.writeFileSync(options.record, read.call(fs, options.record, 'utf8').replace('{', '{\\n  "note": "another writer",'))
  }
  return result
}`))
    if (way === 'stopped') {
      assert.notEqual(result.status, 0, 'the connect stopped')
      // The stopped process held the install lock; an old lock whose owner is gone is taken back.
      utimesSync(f.lock, new Date(0), new Date(0))
    } else {
      assert.equal(result.status, 0, result.stderr + result.stdout)
      assert.deepEqual(naming(JSON.parse(result.stdout), record), [[`writeFailed:${record}`, 'connectBoardFailed']], way)
    }
    const landed = readFileSync(worker, 'utf8')
    assert.ok(isCurrentWorker(landed), `${way}: the worker stays on this build`)
    assert.equal(hashOf(record), digest(oldWorker), `${way}: setup's record still names the old bytes`)
    const next = run('connect')
    assert.equal(readFileSync(worker, 'utf8'), landed, `${way}: the next connect writes no worker`)
    assert.equal(hashOf(record), digest(landed), `${way}: and moves setup's record to the worker's bytes`)
    if (way === 'changed') assert.equal(JSON.parse(readFileSync(record, 'utf8')).note, 'another writer', "the other writer's change stays")
    assert.deepEqual([...naming(next, worker), ...naming(next, record)], [], way)
  }
  setup('codex', 'remove')
  assert.equal(existsSync(worker), false, "setup's removal takes the worker")
}))

// The record still names the old bytes there, and the worker holds exactly what setup writes, so setup's removal takes it.
test("setup's removal right after a connect that could not move the worker's hash takes the worker", () => withOldSetup(['cursor'], ({ f, command, setup, worker, records: [record], oldWorker, hashOf }) => {
  const result = command('connect', withPreload(f, 'record-refused', `const options = ${JSON.stringify({ worker, record })}
let isLanded = false
fs.renameSync = function (from, to) {
  if (isLanded && same(to, options.record)) throw denied()
  const result = rename.call(this, from, to)
  if (same(to, options.worker)) isLanded = true
  return result
}`))
  assert.equal(result.status, 0, result.stderr + result.stdout)
  const landed = readFileSync(worker, 'utf8')
  assert.ok(isCurrentWorker(landed), 'the worker landed')
  assert.equal(hashOf(record), digest(oldWorker), "setup's record still names the old bytes")
  setup('cursor', 'remove')
  assert.equal(existsSync(record), false, 'the removal ran')
  assert.equal(existsSync(worker), false, 'and took the worker')
}))

test("a connect whose worker write lands but whose state save then fails keeps setup's records on the new bytes, so setup's removal takes the worker", () => withOldSetup(['codex'], ({ f, command, setup, worker, records: [record], hashOf }) => {
  // The rename over the worker lands; the connect's next save of its own state (legacy-connect.json) is refused once.
  const result = command('connect', withPreload(f, 'save-after-worker', `const options = ${JSON.stringify({ worker })}
let isLanded = false, isRefused = false
fs.renameSync = function (from, to) {
  if (isLanded && !isRefused && typeof to === 'string' && basename(to) === 'legacy-connect.json') {
    isRefused = true
    throw denied()
  }
  const result = rename.call(this, from, to)
  if (same(to, options.worker)) isLanded = true
  return result
}`))
  assert.equal(result.status, 0, result.stderr + result.stdout)
  const output = JSON.parse(result.stdout)
  const updated = readFileSync(worker, 'utf8')
  assert.ok(isCurrentWorker(updated), 'the worker write landed')
  assert.equal(hashOf(record), digest(updated), "setup's record names the new bytes")
  assert.deepEqual(naming(output, worker), [[`writeFailed:${worker}`, 'connectBoardFailed']], 'one line names the failed save')
  setup('codex', 'remove')
  assert.equal(existsSync(worker), false, "setup's removal takes the worker")
}))

// Windows finds a path in any letter case: a setup run with `--home` spelled in other case records the worker that way, and
// the hash moves under that spelling, the one setup's removal looks up.
test("on Windows a connect brings setup's hook worker to the current build when setup's record spells its path in other letter case", { skip: process.platform === 'win32' ? false : 'only Windows paths ignore letter case' }, () => withOldSetup(['codex'], ({ run, worker, records: [record] }) => {
  const saved = JSON.parse(readFileSync(record, 'utf8'))
  const spelled = worker.toUpperCase()
  const files = Object.fromEntries(Object.entries(saved.files).map(([file, hash]) => file === worker ? [spelled, hash] : [file, hash]))
  assert.ok(spelled in files, 'the record lists the worker')
  writeFileSync(record, `${JSON.stringify({ ...saved, files }, null, 2)}\n`)
  const output = run('connect')
  const updated = readFileSync(worker, 'utf8')
  assert.ok(isCurrentWorker(updated), "setup's worker runs the current build")
  assert.equal(JSON.parse(readFileSync(record, 'utf8')).files[spelled], digest(updated), "the hash moves under the record's own spelling")
  assert.deepEqual(naming(output, worker), [])
}))

// Setup run with --home in other letter case writes that spelling into the worker; the connect finds setup's files under its
// own spelling of the home.
test("on Windows a connect brings setup's hook worker to the current build when setup ran with its home in other letter case, and setup's next run leaves it", { skip: process.platform === 'win32' ? false : 'only Windows paths ignore letter case' }, () => withOldSetup(['codex'], ({ f, run, setup, setupHome, worker, records: [record], hashOf }) => {
  assert.notEqual(setupHome, f.home, 'setup ran with another spelling of the home')
  const output = run('connect')
  const updated = readFileSync(worker, 'utf8')
  assert.ok(isCurrentWorker(updated), "setup's worker runs the current build")
  assert.ok(updated.includes(JSON.stringify(setupHome)), 'with the home as setup spelled it')
  assert.equal(hashOf(record), digest(updated), "setup's record names its new bytes")
  assert.deepEqual(output.result.problems.filter(problem => problem.key.toLowerCase().includes('agent-board-hook')), [], 'nothing names the worker')
  setup('codex', 'apply')
  assert.equal(readFileSync(worker, 'utf8'), updated, "setup's next run with that spelling leaves the worker")
}, { homeAs: home => home.toUpperCase() }))

// Setup's own update, from this tree: it asks no host about its hooks and starts no Codex for an agent like Cursor; its one
// question is the daily check's (#1819), answered y.
const setupUpdate = (f, env, ...args) => {
  const done = spawnSync(process.execPath, [resolve('scripts/setup-agent.mjs'), '--update', ...args], { cwd: f.home, env: { ...env, AGENT_BOARD_SETUP_TTY: '1', AGENT_BOARD_TEST_PID: String(process.pid) }, input: 'y\n', encoding: 'utf8', windowsHide: true, timeout: 30000 })
  assert.equal(done.status, 0, done.stderr + done.stdout)
}

// Setup run with --data-dir keeps its records there, and looks for them only in the folder it is given.
test("a connect updates setup's hook worker in a data folder of setup's own and names an edited one there, and setup run again for that folder writes it", () => withOldSetup(['cursor'], ({ f, env, run, folder, worker, records: [record], hashOf }) => {
  assert.notEqual(folder, join(f.home, '.agent-board'), "setup's data folder is not the home's default")
  const first = run('connect')
  const updated = readFileSync(worker, 'utf8')
  assert.ok(isCurrentWorker(updated), 'the connect updates the worker in that folder')
  assert.equal(hashOf(record), digest(updated), "setup's record names its new bytes")
  assert.deepEqual(naming(first, worker), [])
  writeFileSync(worker, `${updated}// Synthetic personal edit\n`)
  const output = run('connect')
  assert.deepEqual(naming(output, worker), [[`setupWorkerKept:${worker}`, 'connectSetupWorkerKept']])
  assert.equal(linesNaming(output, worker), 1, 'one line names it')
  // What the line says, done with the --data-dir setup was given.
  renameSync(worker, `${worker}.mine`)
  setupUpdate(f, env, '--data-dir', folder)
  assert.ok(existsSync(worker) && isCurrentWorker(readFileSync(worker, 'utf8')), "setup's update writes the current worker in that folder")
  assert.equal(existsSync(join(f.home, '.agent-board', 'agent-board-hook.mjs')), false, 'and none in the default folder')
  assert.deepEqual(naming(run('connect'), worker), [], 'the next connect names nothing')
}, { data: home => join(home, 'setup data') }))

// Setup run with --home as a link to the home: its worker and records name the files under the link. The connect reads the
// two paths as the one folder they are, and keeps setup's spelling, so setup's next run with that --home changes nothing.
const withLinkedSetup = (check, options = () => ({})) => {
  let link
  return withOldSetup(['cursor'], check, { homeAs: home => { link = `${home}-link`; symlinkSync(home, link, 'junction'); return link }, ...options(() => link) }).finally(() => {
    // The link only: never a removal that follows it into the home.
    if (link !== undefined) try { rmdirSync(link) } catch { try { unlinkSync(link) } catch {} }
  })
}
const linkedCheck = (...dataArgs) => ({ f, env, run, setupHome, folder, worker, records: [record], hashOf }) => {
  assert.notEqual(setupHome, f.home, 'setup ran with the link')
  assert.ok(worker.startsWith(setupHome), "setup's worker is under the link")
  const output = run('connect')
  const updated = readFileSync(worker, 'utf8')
  assert.ok(isCurrentWorker(updated), "setup's worker runs the current build")
  assert.ok(updated.includes(`'--home', ${JSON.stringify(setupHome)}]`), 'with the home as setup spelled it')
  assert.equal(hashOf(record), digest(updated), "setup's record names its new bytes")
  assert.deepEqual(output.result.problems.filter(problem => JSON.stringify(problem).includes('agent-board-hook')), [], 'nothing names the worker')
  setupUpdate(f, env, '--home', setupHome, ...(dataArgs.length === 0 ? [] : ['--data-dir', folder]))
  assert.equal(readFileSync(worker, 'utf8'), updated, "setup's update with that --home leaves the worker")
  assert.equal(hashOf(record), digest(updated), "and setup's record of it")
  assert.deepEqual(naming(run('connect'), worker), [], 'the next connect names nothing')
}
test("a connect brings setup's hook worker to the current build when setup ran with --home as a link to the home, and setup's next update leaves it", () => withLinkedSetup(linkedCheck()))

test("a connect brings setup's hook worker to the current build when setup ran with a link to the home as both --home and --data-dir, and setup's next update leaves it", () => withLinkedSetup(linkedCheck('--data-dir'), link => ({ data: () => link() })))

// A worker edited to name another home: setup's record still names setup's bytes, so it is kept as an edit.
test("a connect names setup's hook worker edited to name another home, and setup run again writes the worker for its own home", () => withOldSetup(['cursor'], ({ f, env, run, worker, records: [record], oldWorker, hashOf }) => {
  const elsewhere = join(f.home, 'another-home')
  const edited = oldWorker.split(`'--home', ${JSON.stringify(f.home)}]`).join(`'--home', ${JSON.stringify(elsewhere)}]`)
  assert.notEqual(edited, oldWorker, 'the worker names another home')
  writeFileSync(worker, edited)
  const first = run('connect')
  assert.equal(readFileSync(worker, 'utf8'), edited, 'the worker stays')
  assert.deepEqual(naming(first, worker), [[`setupWorkerKept:${worker}`, 'connectSetupWorkerKept']])
  assert.equal(first.result.text.includes(elsewhere), false, 'the line does not send the person to the edited home')
  renameSync(worker, `${worker}.mine`)
  setupUpdate(f, env)
  const written = readFileSync(worker, 'utf8')
  assert.ok(isCurrentWorker(written), "setup's update writes the current worker")
  assert.equal(hashOf(record), digest(written), "setup's record names its bytes")
  assert.deepEqual(naming(run('connect'), worker), [], 'the next connect names nothing')
}))

// The same worker on this build, as setup run for that home would write it, is still named, so a hand edit of the home never
// goes quiet (#2488).
test("a connect names setup's hook worker on this build that names another home", () => withOldSetup(['cursor'], ({ f, run, worker }) => {
  run('connect')
  const current = readFileSync(worker, 'utf8')
  assert.ok(isCurrentWorker(current), 'the connect brings the worker to this build')
  const edited = current.split(JSON.stringify(f.home)).join(JSON.stringify(join(f.home, 'another-home')))
  assert.notEqual(edited, current, 'the worker names another home')
  writeFileSync(worker, edited)
  const output = run('connect')
  assert.deepEqual(naming(output, worker), [[`setupWorkerKept:${worker}`, 'connectSetupWorkerKept']])
  assert.equal(readFileSync(worker, 'utf8'), edited, 'the worker stays')
}))

test("a connect changes only the worker's hash in setup's record, and leaves the worker when the record names it under another spelling", () => withOldSetup(['codex'], ({ run, folder, script, worker, records: [record], oldWorker }) => {
  const entry = (key, text) => `${JSON.stringify(key)}: ${JSON.stringify(digest(text))}`
  const oldScript = readFileSync(script, 'utf8')
  // The person's own spacing and a number above JavaScript's safe range: a parse and a rewrite would change both.
  const odd = readFileSync(record, 'utf8').replace('{\n', '{   "count" :  12345678901234567890123,\n\n').replace(/\n}\n$/, '\n   }  \n')
  writeFileSync(record, odd)
  run('connect')
  const updated = readFileSync(worker, 'utf8'), board = readFileSync(script, 'utf8')
  assert.ok(isCurrentWorker(updated), 'the worker takes the current build')
  const moved = odd.replace(entry(worker, oldWorker), entry(worker, updated)).replace(entry(script, oldScript), entry(script, board))
  assert.equal(readFileSync(record, 'utf8'), moved, "only the worker's and the script's hashes change")
  // The same path with a `.` folder in it: setup's removal looks up the exact path, so this entry would not take the worker.
  const slash = worker.includes('\\') ? '\\' : '/'
  const other = `${folder}${slash}.${slash}agent-board-hook.mjs`
  const spelled = moved.replace(entry(worker, updated), `${JSON.stringify(other)}: ${JSON.stringify(digest(oldWorker))}`)
  writeFileSync(worker, oldWorker)
  writeFileSync(record, spelled)
  const output = run('connect')
  assert.equal(readFileSync(worker, 'utf8'), oldWorker, 'the worker stays as it was')
  assert.equal(readFileSync(record, 'utf8'), spelled, 'and the record')
  assert.deepEqual(naming(output, worker), [[`setupWorkerKept:${worker}`, 'connectSetupWorkerKept']])
  assert.equal(linesNaming(output, worker), 1, 'one line names it')
}))

// A record is read as main reads it for the script (#2554): one holding a byte that is not UTF-8 would be written back with
// U+FFFD in it, so it stays as it is, and the worker it names stays with it.
test("a connect leaves setup's hook worker, and a record naming it that holds an invalid UTF-8 byte, as they are and names the record", () => withOldSetup(['codex'], ({ run, worker, records: [record], oldWorker, recordWorker }) => {
  run('connect')
  assert.equal(isCurrentWorker(readFileSync(worker, 'utf8')), true, 'the first connect updated the worker')
  writeFileSync(worker, oldWorker)
  recordWorker(record, oldWorker)
  const text = `${JSON.stringify({ ...JSON.parse(readFileSync(record, 'utf8')), note: 'before after' }, null, 2)}\n`
  const at = text.indexOf('before after') + 'before'.length
  const bytes = Buffer.concat([Buffer.from(text.slice(0, at)), Buffer.from([0xff]), Buffer.from(text.slice(at))])
  writeFileSync(record, bytes)
  const output = run('connect')
  assert.ok(readFileSync(record).equals(bytes), "the record's bytes are as they were")
  assert.equal(readFileSync(worker, 'utf8'), oldWorker, 'the worker stays as it was')
  assert.deepEqual(naming(output, record), [[`unreadable:${record}`, 'connectBoardReadFailed']])
  assert.equal(linesNaming(output, record), 1, 'one line names it')
}))

// With the progress file in setup's own data folder the plugin's board script is setup's script, so the plugin's writer
// refuses it (its first line is setup's) and setup's own update has to take it (#2538).
test("a connect whose progress file is in setup's data folder brings setup's script, which is also the plugin's board file, to the current build", () => withSetup('codex', ({ f, env, setup, recordFile }) => {
  const { script, current, head } = setupBoard(f)
  const old = head + taggedBoard(...SETUP_0_25_1)
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  const recorded = text => `${JSON.stringify({ ...record, files: { ...record.files, [script]: digest(text) } }, null, 2)}\n`
  writeFileSync(script, old)
  writeFileSync(recordFile, recorded(old))
  const result = f.command(f.request('connect', { lang: 'en', openclawVersion: '2026.10.1', progress: join(f.home, '.agent-board', 'progress.md') }), { cwd: f.home, env })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  const output = JSON.parse(result.stdout)
  assert.equal(digest(readFileSync(script, 'utf8')), digest(current), "setup's script runs the current build")
  assert.equal(readFileSync(recordFile, 'utf8'), recorded(current), "setup's record names the new bytes")
  assert.equal(output.state.owned[script], undefined, "the plugin does not take setup's script as its own")
  assert.equal(output.state.pending, undefined)
  setup('remove')
  assert.equal(existsSync(script), false, "setup's removal takes the script")
}))

// The connect state is saved right after each write. A save that fails after setup's record landed leaves the record on
// the new bytes while the script, never written, stays on the old: the record is counted as moved and gets its bytes back,
// so setup's removal still takes the script (#2538).
test("a connect whose save of its state fails right after setup's record landed puts the record's own bytes back, so setup's removal takes the old script", () => withSetup('codex', ({ f, env, setup, recordFile }) => {
  const { script, head } = setupBoard(f)
  const old = head + taggedBoard(...SETUP_0_25_1)
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  const recorded = text => `${JSON.stringify({ ...record, files: { ...record.files, [script]: digest(text) } }, null, 2)}\n`
  writeFileSync(script, old)
  writeFileSync(recordFile, recorded(old))
  // The rename over the record lands; the connect's next save of its own state (legacy-connect.json) is refused once.
  const intercept = join(f.home, 'intercept-save-after-record.mjs')
  writeFileSync(intercept, `
import fs from 'node:fs'
import { basename, resolve } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
const options = ${JSON.stringify({ recordFile })}
const rename = fs.renameSync
let isLanded = false, isRefused = false
fs.renameSync = function (from, to) {
  if (isLanded && !isRefused && typeof to === 'string' && basename(to) === 'legacy-connect.json') {
    isRefused = true
    throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
  }
  const result = rename.call(this, from, to)
  if (typeof to === 'string' && resolve(to).toLowerCase() === resolve(options.recordFile).toLowerCase()) isLanded = true
  return result
}
syncBuiltinESMExports()
`)
  const result = f.command(f.request('connect', { lang: 'en', openclawVersion: '2026.10.1' }), { cwd: f.home, env: { ...env, NODE_OPTIONS: `--import=${pathToFileURL(intercept).href}` } })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  const output = JSON.parse(result.stdout)
  assert.equal(digest(readFileSync(script, 'utf8')), digest(old), 'the script was never written')
  assert.equal(readFileSync(recordFile, 'utf8'), recorded(old), "setup's record names the old script again")
  const named = output.result.problems.filter(problem => problem.args?.some(arg => arg === script || arg === recordFile))
  assert.deepEqual(named.map(problem => [problem.key, problem.message]), [[`writeFailed:${recordFile}`, 'connectBoardFailed']], 'one line names the failed save')
  assert.equal(output.state.pending, undefined, 'no step is left for a later run to recover')
  setup('remove')
  assert.equal(existsSync(script), false, "setup's removal takes the old script")
}))

// The plugin's board file is setup's script when the progress file is in setup's data folder (#2538). This runs a connect or
// a remove of the plugin with that progress file, the way a person's own setting does.
const connectInSetup = (f, env, mode = 'connect', extra = {}) => {
  const result = f.command(f.request(mode, { lang: 'en', openclawVersion: '2026.10.1', progress: join(f.home, '.agent-board', 'progress.md') }), { cwd: f.home, env: { ...env, ...extra } })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  return JSON.parse(result.stdout)
}
// A preload that appends one character to `log` for each rename over `file`.
const renameCount = (f, name, file, log) => {
  const preload = join(f.home, `intercept-${name}.mjs`)
  writeFileSync(preload, `
import fs from 'node:fs'
import { resolve } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
const options = ${JSON.stringify({ file, log })}
const rename = fs.renameSync
fs.renameSync = function (from, to) {
  if (typeof to === 'string' && resolve(to).toLowerCase() === resolve(options.file).toLowerCase()) fs.appendFileSync(options.log, 'x')
  return rename.call(this, from, to)
}
syncBuiltinESMExports()
`)
  return { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` }
}

test("a second connect after the one that updated setup's script, which is also the plugin's board file, writes nothing to the script or the records and names the script as preserved", () => withSetup('codex', ({ f, env, recordFile }) => {
  const { script, current, head } = setupBoard(f)
  const old = head + taggedBoard(...SETUP_0_25_1)
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  const recorded = text => `${JSON.stringify({ ...record, files: { ...record.files, [script]: digest(text) } }, null, 2)}\n`
  writeFileSync(script, old)
  writeFileSync(recordFile, recorded(old))
  connectInSetup(f, env)
  assert.equal(digest(readFileSync(script, 'utf8')), digest(current), 'the first connect updates the script')
  const log = join(f.home, 'writes-second.log')
  // The connect's own state file counts its runs; everything else in setup's folder stays as it was.
  const settled = () => Object.fromEntries(Object.entries(snapshot(join(f.home, '.agent-board'))).filter(([file]) => basename(file) !== 'legacy-connect.json'))
  const before = settled()
  const second = connectInSetup(f, env, 'connect', renameCount(f, 'second', script, log))
  assert.equal(existsSync(log), false, 'no write over the script')
  assert.deepEqual(settled(), before, "setup's folder is as it was, the script and the record included")
  assert.deepEqual(second.result.problems.filter(problem => problem.args?.some(arg => arg === recordFile)), [], 'no line names the record')
  // As on main: the plugin takes setup's script for a board file that is not ours and names it as preserved (#2538 follows up).
  assert.deepEqual(second.result.problems.filter(problem => problem.args?.some(arg => arg === script)).map(problem => problem.key), [`preserved:${script}`])
}))

test("after a connect that updated setup's script, which is also the plugin's board file, the plugin's removal leaves it and its record, and setup's removal takes it", () => withSetup('codex', ({ f, env, setup, recordFile }) => {
  const { script, current, head } = setupBoard(f)
  const old = head + taggedBoard(...SETUP_0_25_1)
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  const recorded = text => `${JSON.stringify({ ...record, files: { ...record.files, [script]: digest(text) } }, null, 2)}\n`
  writeFileSync(script, old)
  writeFileSync(recordFile, recorded(old))
  const connected = connectInSetup(f, env)
  assert.equal(connected.state.owned[script], undefined, "the plugin does not own setup's script")
  const removed = connectInSetup(f, env, 'remove')
  assert.equal(removed.state.owned[script], undefined)
  assert.equal(digest(readFileSync(script, 'utf8')), digest(current), "the plugin's removal leaves setup's script")
  assert.equal(readFileSync(recordFile, 'utf8'), recorded(current), "the plugin's removal leaves setup's record")
  setup('remove')
  assert.equal(existsSync(script), false, "setup's removal takes the script")
}))

test("when no setup record names the script that is also the plugin's board file, a connect writes it in one form only and the next connect changes nothing", () => withSetup('codex', ({ f, env, recordFile }) => {
  const { script, head } = setupBoard(f)
  const old = head + taggedBoard(...SETUP_0_25_1)
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  const files = { ...record.files }
  delete files[script]
  writeFileSync(recordFile, `${JSON.stringify({ ...record, files }, null, 2)}\n`)
  writeFileSync(script, old)
  const first = join(f.home, 'writes-first.log')
  connectInSetup(f, env, 'connect', renameCount(f, 'first', script, first))
  assert.ok(!existsSync(first) || readFileSync(first, 'utf8').length === 1, 'at most one write over the script in the connect')
  const settled = readFileSync(script, 'utf8')
  const recordBytes = readFileSync(recordFile, 'utf8')
  const next = join(f.home, 'writes-next.log')
  const second = connectInSetup(f, env, 'connect', renameCount(f, 'next', script, next))
  assert.equal(existsSync(next), false, 'the next connect writes nothing over the script')
  assert.equal(readFileSync(script, 'utf8'), settled, 'the script is stable')
  assert.equal(readFileSync(recordFile, 'utf8'), recordBytes, 'the record is stable')
  // With no record naming it, setup's form is not ours to rewrite: the file is left and named, the same line each time.
  assert.deepEqual(second.result.problems.filter(problem => problem.args?.some(arg => arg === script)).map(problem => problem.key), [`preserved:${script}`])
}))

test("a connect whose save of its state fails after the second record naming setup's script landed puts both records' own bytes back, so setup's removal takes the old script", () => withSetup('codex', ({ f, env, setup, recordFile }) => {
  const { script, head } = setupBoard(f)
  const old = head + taggedBoard(...SETUP_0_25_1)
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  const recorded = text => `${JSON.stringify({ ...record, files: { ...record.files, [script]: digest(text) } }, null, 2)}\n`
  // Antigravity's record names the same script, so two records move before the script does.
  const second = join(f.home, '.agent-board', 'install-antigravity.json')
  writeFileSync(script, old)
  writeFileSync(recordFile, recorded(old))
  writeFileSync(second, `${JSON.stringify({ ...record, files: { [script]: digest(old) } }, null, 2)}\n`)
  const secondBytes = readFileSync(second, 'utf8')
  const intercept = join(f.home, 'intercept-save-after-second-record.mjs')
  writeFileSync(intercept, `
import fs from 'node:fs'
import { basename, resolve } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
const options = ${JSON.stringify({ second })}
const rename = fs.renameSync
let isLanded = false, isRefused = false
fs.renameSync = function (from, to) {
  if (isLanded && !isRefused && typeof to === 'string' && basename(to) === 'legacy-connect.json') {
    isRefused = true
    throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
  }
  const result = rename.call(this, from, to)
  if (typeof to === 'string' && resolve(to).toLowerCase() === resolve(options.second).toLowerCase()) isLanded = true
  return result
}
syncBuiltinESMExports()
`)
  const result = f.command(f.request('connect', { lang: 'en', openclawVersion: '2026.10.1' }), { cwd: f.home, env: { ...env, NODE_OPTIONS: `--import=${pathToFileURL(intercept).href}` } })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  const output = JSON.parse(result.stdout)
  assert.equal(digest(readFileSync(script, 'utf8')), digest(old), 'the script was never written')
  assert.equal(readFileSync(recordFile, 'utf8'), recorded(old), 'the first record names the old script again')
  assert.equal(readFileSync(second, 'utf8'), secondBytes, 'the second record names the old script again')
  const named = output.result.problems.filter(problem => problem.args?.some(arg => arg === script || arg === recordFile || arg === second))
  assert.deepEqual(named.map(problem => [problem.key, problem.message]), [[`writeFailed:${second}`, 'connectBoardFailed']], 'one line names the failed save')
  assert.equal(output.state.pending, undefined, 'no step is left for a later run to recover')
  // Setup's removal of one agent leaves a file another agent's record still names; with the second record gone too (its bytes
  // were checked above), the removal of the first takes the old script.
  renameSync(second, `${second}.moved`)
  setup('remove')
  assert.equal(existsSync(script), false, "setup's removal takes the old script")
}))

test("a setup record whose text holds valid multi-byte UTF-8 is updated like any other, not refused", () => withSetup('codex', ({ f, run, setup, recordFile }) => {
  const { script, current, head } = setupBoard(f)
  const old = head + taggedBoard(...SETUP_0_25_1)
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  const text = `${JSON.stringify({ ...record, files: { ...record.files, [script]: digest(old) }, note: 'caf\u00e9 \u4e2d\u6587 \ud83d\ude80' }, null, 2)}\n`
  writeFileSync(script, old)
  writeFileSync(recordFile, text)
  const output = run('connect')
  assert.equal(digest(readFileSync(script, 'utf8')), digest(current), 'the script takes the current build')
  assert.equal(readFileSync(recordFile, 'utf8'), text.replace(digest(old), digest(current)), "only the script's hash changes in the record")
  assert.deepEqual(output.result.problems.filter(problem => problem.args?.some(arg => arg === script || arg === recordFile)), [], 'no line names the record')
  setup('remove')
  assert.equal(existsSync(script), false, "setup's removal takes the script")
}))

// The connect reads a record as text, and an invalid byte reads as U+FFFD: written back with the script's new hash, it would
// put that character into a field that is not the connect's. Such a record is left as its bytes are and named (#2554).
test("after setup 0.25.1 whose only record naming its board is DeepSeek's and holds an invalid UTF-8 byte, a connect leaves that record's bytes and the script as they are and names the record", () => withSetup('deepseek', ({ f, run, recordFile }) => {
  mkdirSync(join(f.home, '.codex'), { recursive: true })
  const { script, head } = setupBoard(f)
  const old = head + taggedBoard(...SETUP_0_25_1)
  writeFileSync(script, old)
  const record = JSON.parse(readFileSync(recordFile, 'utf8'))
  const text = `${JSON.stringify({ ...record, files: { ...record.files, [script]: digest(old) }, note: 'before after' }, null, 2)}\n`
  const at = text.indexOf('before after') + 'before'.length
  // One byte that no UTF-8 text holds, inside the note's string: the text is still JSON once it is read as U+FFFD.
  const bytes = Buffer.concat([Buffer.from(text.slice(0, at)), Buffer.from([0xff]), Buffer.from(text.slice(at))])
  writeFileSync(recordFile, bytes)
  const output = run('connect')
  assert.ok(readFileSync(recordFile).equals(bytes), "the record's bytes are as they were")
  assert.equal(digest(readFileSync(script, 'utf8')), digest(old), 'the script stays as it was')
  const named = output.result.problems.filter(problem => problem.args?.includes(recordFile))
  assert.deepEqual(named.map(problem => [problem.key, problem.message]), [[`unreadable:${recordFile}`, 'connectBoardReadFailed']])
  assert.equal(output.result.text.split('\n').filter(line => line.includes(recordFile)).length, 1, 'one line names it')
}))

const waitFor = async file => {
  const until = Date.now() + 8000
  while (!existsSync(file)) {
    if (Date.now() > until) throw new Error(`FIXTURE_TIMEOUT:${file}`)
    await delay(10)
  }
}
const preload = (f, phase, extra = {}) => {
  const file = join(f.home, `intercept-${phase}.mjs`)
  const reached = join(f.home, `${phase}.reached`), release = join(f.home, `${phase}.release`)
  writeFileSync(file, `
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const options = ${JSON.stringify({ control: f.control, config: f.config, reached, release, phase, ...extra })}
const rename = fs.renameSync
let held = false
fs.renameSync = (from, to) => {
  const value = to === options.control ? JSON.parse(fs.readFileSync(from, 'utf8')) : null
  if (!held && options.phase === 'drift' && value?.pending?.step?.file === options.config) {
    held = true
    fs.writeFileSync(options.config, JSON.stringify({ private: 'NEVER_STAGE_SECRET', external: 'new foreign work' }))
  }
  const result = rename(from, to)
  const pause = options.phase === 'disable' ? to === options.control && value?.disabled && value?.pending?.step : options.phase === 'intent' ? to === options.control && value?.pending && !value.pending.step : options.phase === 'generated' ? to === options.board : options.phase === 'applied' && to === options.config
  if (!held && pause) {
    held = true
    fs.writeFileSync(options.reached, '')
    const until = Date.now() + 10000
    while (!fs.existsSync(options.release)) {
      if (Date.now() > until) throw new Error('FIXTURE_RELEASE_TIMEOUT')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
    }
  }
  return result
}
syncBuiltinESMExports()
`)
  return { file: pathToFileURL(file).href, reached, release }
}
const child = (f, value, intercept) => {
  const process = spawn(globalThis.process.execPath, [...(intercept ? ['--import', intercept.file] : []), f.script, '--legacy-connect-request', JSON.stringify(value)], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  process.stderr.on('data', data => { output += data })
  process.stdout.on('data', data => { output += data })
  return { process, exited: once(process, 'exit'), output: () => output }
}

for (const lang of ['en', 'zh-TW', 'zh-CN']) test(`native legacy connect and remove preserve foreign configuration and own every generated file in ${lang}`, () => fixture(async f => {
  const connected = f.run(f.request('connect', { lang }))
  assert.equal(connected.state.disabled, false)
  assert.ok(connected.result.done.includes('Codex'))
  assert.equal(JSON.parse(readFileSync(f.config)).private, f.foreign.private)
  assert.ok(JSON.stringify(JSON.parse(readFileSync(f.config))).includes('foreign-command'))
  assert.ok(Object.keys(connected.state.owned).some(file => file.endsWith('agent-board.mjs')))
  assert.ok(!readFileSync(f.control, 'utf8').includes(f.foreign.private))
  assert.ok(!readFileSync(f.control, 'utf8').includes('foreign-command'))
  const removed = f.run(f.request('remove', { lang }))
  assert.equal(removed.state.disabled, true)
  assert.deepEqual(JSON.parse(readFileSync(f.config)), f.foreign)
  assert.ok(!existsSync(join(f.home, 'data-a', 'agent-board.mjs')), JSON.stringify(removed.result.problems))
  assert.ok(existsSync(join(f.home, 'data-a', `progress-report.${process.platform === 'win32' ? 'ps1' : 'sh'}`)))
}))

test('a delayed automatic request cannot undo remove and explicit connect re-enables under native authority', () => fixture(async f => {
  const preparedBeforeRemove = f.request('auto', { seed: { disabled: false } })
  f.run(f.request('connect'))
  f.run(f.request('remove'))
  const before = readFileSync(f.config, 'utf8')
  const late = f.run(preparedBeforeRemove)
  assert.equal(late.result, null)
  assert.equal(late.state.disabled, true)
  assert.equal(readFileSync(f.config, 'utf8'), before)
  assert.equal(f.run(f.request('connect')).state.disabled, false)
}))

test('the first disabled automatic seed becomes durable and a missing migrated authority fails closed', () => fixture(async f => {
  const initial = f.run(f.request('auto', { seed: { disabled: true } }))
  assert.equal(initial.result, null)
  assert.equal(JSON.parse(readFileSync(f.control)).disabled, true)
  assert.equal(f.run(f.request('auto', { seed: { disabled: false } })).state.disabled, true)
  const original = readFileSync(f.config, 'utf8')
  unlinkSync(f.control)
  const missing = f.command(f.request('auto', { seed: { disabled: false } }))
  assert.notEqual(missing.status, 0)
  assert.ok((missing.stderr + missing.stdout).includes('MISSING_CONNECT_STATE'))
  assert.equal(readFileSync(f.config, 'utf8'), original)
  assert.equal(existsSync(f.control), false)
}))

test('language and notification metadata use native revisions without changing disable authority', () => fixture(async f => {
  const first = f.run(f.request('auto', { seed: { disabled: true, boardLang: 'en' } }))
  const chosen = f.run(f.request('language', { boardLang: 'zh-TW' }))
  assert.equal(chosen.state.boardLang, 'zh-TW')
  assert.equal(chosen.state.disabled, true)
  f.run(f.request('ack', { acknowledgement: { revision: first.state.revision, keys: ['old'] } }))
  const status = f.run(f.request('status'))
  assert.equal(status.state.revision, chosen.state.revision)
  assert.equal(status.state.boardLang, 'zh-TW')
  assert.deepEqual(status.state.notified, [])
}))

test('native connect preserves edited generated files and rejects drift without staging host bodies', () => fixture(async f => {
  f.run(f.request('connect'))
  const board = join(f.home, 'data-a', 'agent-board.mjs')
  const edited = readFileSync(board, 'utf8') + '\n// Personal edit\n'
  writeFileSync(board, edited)
  const result = f.run(f.request('connect'))
  assert.ok(result.result.problems.some(problem => problem.key === `preserved:${board}`))
  assert.equal(readFileSync(board, 'utf8'), edited)
  const hookBytes = readFileSync(f.config, 'utf8')
  assert.ok(hookBytes.includes('foreign-command'))
  assert.ok(!readFileSync(f.control, 'utf8').includes('NEVER_STAGE_SECRET'))
}))

// The programs that the connect put beside the board, and what a hard stop of the computer can make of them.
const ownPrograms = f => ['agent-board.mjs', 'progress-hook.mjs', 'progress-inbox.ps1', 'progress-inbox.sh', 'progress-report.ps1', 'progress-report.sh'].map(name => join(f.home, 'data-a', name)).filter(file => existsSync(file))
const fillWithZeros = files => { for (const file of files) writeFileSync(file, '\0'.repeat(readFileSync(file).length)) }
const preservedOf = output => output.result.problems.filter(problem => problem.key.startsWith('preserved:')).map(problem => problem.key)

test('the connect of the plugin writes a program of its own again that a computer crash left full of zeros (#2771)', () => fixture(async f => {
  f.run(f.request('connect'))
  const programs = ownPrograms(f), wanted = programs.map(file => readFileSync(file, 'utf8'))
  assert.ok(programs.some(file => file.endsWith('agent-board.mjs')) && programs.some(file => file.includes('progress-report')), programs.join(', '))
  fillWithZeros(programs)
  assert.deepEqual(preservedOf(f.run(f.request('connect'))), [])
  assert.deepEqual(programs.map(file => readFileSync(file, 'utf8')), wanted)
}))

test('a removal of the plugin takes its board program that a computer crash left full of zeros (#2771)', () => fixture(async f => {
  f.run(f.request('connect'))
  const board = join(f.home, 'data-a', 'agent-board.mjs')
  fillWithZeros([board])
  assert.deepEqual(preservedOf(f.run(f.request('remove'))), [])
  assert.equal(existsSync(board), false)
}))

test('a program of the plugin that holds zeros between white space stays and is named (#2771)', () => fixture(async f => {
  f.run(f.request('connect'))
  const board = join(f.home, 'data-a', 'agent-board.mjs'), own = '\t\t \t\n\0'
  writeFileSync(board, own)
  assert.ok(preservedOf(f.run(f.request('connect'))).length > 0)
  assert.equal(readFileSync(board, 'utf8'), own)
}))

test('a file of zeros that the connect never wrote stays and is named (#2771)', () => fixture(async f => {
  const board = join(f.home, 'data-a', 'agent-board.mjs'), zeros = '\0'.repeat(400)
  mkdirSync(dirname(board), { recursive: true })
  writeFileSync(board, zeros)
  assert.ok(preservedOf(f.run(f.request('connect'))).includes(`preserved:${board}`))
  assert.equal(readFileSync(board, 'utf8'), zeros)
}))

test('missing and unsupported Node observations fail closed before creating transaction state', () => fixture(async f => {
  const original = readFileSync(f.config, 'utf8')
  for (const node of [null, 'v16.0.0']) {
    const result = f.command(f.request('remove', { node }))
    assert.notEqual(result.status, 0)
    assert.ok((result.stderr + result.stdout).includes('NODE_REQUIRED'))
    assert.equal(readFileSync(f.config, 'utf8'), original)
    assert.equal(existsSync(f.control), false)
  }
}))

test('a paused live worker fences legacy remove and the independent installer across data roots', () => fixture(async f => {
  const intercept = preload(f, 'intent')
  const held = child(f, f.request('connect'), intercept)
  try {
    await waitFor(intercept.reached)
    utimesSync(f.lock, new Date(0), new Date(0))
    const remove = f.command(f.request('remove', { progress: join(f.home, 'data-b', 'progress.md') }))
    assert.notEqual(remove.status, 0)
    assert.ok((remove.stderr + remove.stdout).includes('LOCK_BUSY'))
    const native = spawnSync(process.execPath, [f.script, '--codex-setup', '--home', f.home, '--data-dir', join(f.home, 'native-other-data'), '--progress-file', join(f.home, 'native-other-data', 'progress.md'), '--codex-dir', join(f.home, '.codex'), '--apply', '--json'], { encoding: 'utf8', windowsHide: true, timeout: 8000 })
    assert.notEqual(native.status, 0)
    assert.ok((native.stderr + native.stdout).includes('LOCK_BUSY'))
    writeFileSync(intercept.release, '')
    assert.equal((await held.exited)[0], 0, held.output())
    assert.equal(f.run(f.request('remove')).state.disabled, true)
  } finally {
    if (held.process.exitCode === null) { held.process.kill(); await held.exited }
  }
}))

test('a killed writer resumes fingerprint journal recovery before removal without retaining credential bodies', () => fixture(async f => {
  const intercept = preload(f, 'applied')
  const held = child(f, f.request('connect'), intercept)
  try {
    await waitFor(intercept.reached)
    const pending = readFileSync(f.control, 'utf8')
    assert.ok(JSON.parse(pending).pending.step)
    assert.ok(!pending.includes('NEVER_STAGE_SECRET'))
    held.process.kill('SIGKILL')
    await held.exited
    utimesSync(f.lock, new Date(0), new Date(0))
    const removed = f.run(f.request('remove'))
    assert.equal(removed.state.pending, undefined)
    assert.equal(removed.state.disabled, true)
    assert.deepEqual(JSON.parse(readFileSync(f.config)), f.foreign)
  } finally {
    if (held.process.exitCode === null && held.process.signalCode === null) { held.process.kill(); await held.exited }
  }
}))

test('configuration drift after the journal is prepared is retained as an explicit recovery conflict', () => fixture(async f => {
  const intercept = preload(f, 'drift')
  const result = f.command(f.request('connect'), { execArgv: [], env: { ...process.env, NODE_OPTIONS: `--import=${intercept.file}` } })
  assert.notEqual(result.status, 0)
  assert.ok((result.stderr + result.stdout).includes('RECOVERY_CONFLICT'))
  assert.equal(JSON.parse(readFileSync(f.config)).external, 'new foreign work')
  assert.ok(JSON.parse(readFileSync(f.control)).pending.step)
  assert.ok(!readFileSync(f.control, 'utf8').includes('NEVER_STAGE_SECRET'))
}))

test('a killed remove keeps its disable intent and a delayed auto finishes recovery without reinstalling', () => fixture(async f => {
  f.run(f.request('connect'))
  const delayed = f.request('auto', { seed: { disabled: false } })
  const intercept = preload(f, 'intent')
  const held = child(f, f.request('remove'), intercept)
  try {
    await waitFor(intercept.reached)
    assert.equal(JSON.parse(readFileSync(f.control)).disabled, true)
    held.process.kill('SIGKILL')
    await held.exited
    utimesSync(f.lock, new Date(0), new Date(0))
    const late = f.run(delayed)
    assert.equal(late.state.disabled, true)
    assert.equal(late.state.pending, undefined)
    assert.equal(late.result, null)
    assert.deepEqual(JSON.parse(readFileSync(f.config)), f.foreign)
  } finally {
    if (held.process.exitCode === null && held.process.signalCode === null) { held.process.kill(); await held.exited }
  }
}))

for (const phase of ['disable', 'intent']) test(`remove intent survives interruption ${phase === 'disable' ? 'before' : 'after'} recovering an older partial connect and retains its ownership`, () => fixture(async f => {
  const board = join(f.home, 'data-a', 'agent-board.mjs')
  const applied = preload(f, 'generated', { board })
  const original = child(f, f.request('connect'), applied)
  let removing
  try {
    await waitFor(applied.reached)
    original.process.kill('SIGKILL')
    await original.exited
    utimesSync(f.lock, new Date(0), new Date(0))
    const owned = JSON.parse(readFileSync(f.control)).owned
    assert.ok(Object.keys(owned).length > 0)
    const recovery = preload(f, phase)
    removing = child(f, f.request('remove', { progress: join(f.home, 'data-b', 'progress.md') }), recovery)
    await waitFor(recovery.reached)
    const interrupted = JSON.parse(readFileSync(f.control))
    assert.equal(interrupted.disabled, true)
    for (const [file, digest] of Object.entries(owned)) assert.equal(interrupted.owned[file], digest)
    if (phase === 'intent') assert.equal(interrupted.owned[board], createHash('sha256').update(readFileSync(board)).digest('hex'))
    removing.process.kill('SIGKILL')
    await removing.exited
    utimesSync(f.lock, new Date(0), new Date(0))
    const delayed = f.run(f.request('auto', { seed: { disabled: false } }))
    assert.equal(delayed.state.disabled, true)
    assert.equal(delayed.state.pending, undefined)
    assert.equal(delayed.result, null)
    assert.deepEqual(JSON.parse(readFileSync(f.config)), f.foreign)
    assert.equal(existsSync(join(f.home, 'data-a', 'agent-board.mjs')), false)
    const enabled = f.run(f.request('connect'))
    assert.equal(enabled.state.disabled, false)
    // The connector's Codex hooks run the hook worker, whose SessionStart hook is only ours (#1838).
    assert.ok(Object.hasOwn(JSON.parse(readFileSync(f.config, 'utf8')).hooks, 'SessionStart'))
  } finally {
    for (const held of [original, removing]) if (held && held.process.exitCode === null && held.process.signalCode === null) { held.process.kill('SIGKILL'); await held.exited }
  }
}))

for (const fault of ['drift', 'bundle']) test(`a remove before pending recovery retains disable intent on ${fault} without replaying connect`, () => fixture(async f => {
  const applied = preload(f, 'applied')
  const held = child(f, f.request('connect'), applied)
  try {
    await waitFor(applied.reached)
    held.process.kill('SIGKILL')
    await held.exited
    utimesSync(f.lock, new Date(0), new Date(0))
    const state = JSON.parse(readFileSync(f.control))
    if (fault === 'drift') writeFileSync(f.config, JSON.stringify({ ...f.foreign, external: 'new foreign work' }))
    else { state.pending.bundle = '0'.repeat(64); writeFileSync(f.control, JSON.stringify(state)) }
    const before = readFileSync(f.config, 'utf8')
    const removed = f.command(f.request('remove'))
    assert.notEqual(removed.status, 0)
    assert.ok((removed.stderr + removed.stdout).includes(fault === 'drift' ? 'RECOVERY_CONFLICT' : 'RECOVERY_BUNDLE_CHANGED'))
    const stopped = JSON.parse(readFileSync(f.control))
    assert.equal(stopped.disabled, true)
    assert.deepEqual(stopped.owned, state.owned)
    assert.ok(stopped.pending)
    assert.equal(readFileSync(f.config, 'utf8'), before)
    assert.notEqual(f.command(f.request('auto')).status, 0)
    assert.equal(JSON.parse(readFileSync(f.control)).disabled, true)
    assert.equal(readFileSync(f.config, 'utf8'), before)
  } finally {
    if (held.process.exitCode === null && held.process.signalCode === null) { held.process.kill('SIGKILL'); await held.exited }
  }
}))

test('initial native status migrates only recognized display metadata and ignores later SDK seeds', () => fixture(async f => {
  const setup = { agents: [{ agent: 'codex', label: 'Codex', hook: 'configured', board: 'ready', unknown: 'ignored' }], problems: [{ key: 'node:missing', message: 'setupNodeMissing', args: [18], unknown: 'ignored' }, { key: 'unknown', message: 'notAStringKey', args: [] }, { key: 'old', text: 'old unstructured prose' }], node: null, unknown: 'ignored' }
  const before = readFileSync(f.config, 'utf8')
  const initial = f.run(f.request('status', { seed: { setup } }))
  assert.deepEqual(JSON.parse(readFileSync(f.control)).setup, { agents: [{ agent: 'codex', label: 'Codex', hook: 'configured', board: 'ready' }], problems: [{ key: 'node:missing', message: 'setupNodeMissing', args: [18] }], node: null })
  assert.equal(initial.state.setup.codexTrusted, false)
  assert.ok(initial.state.setup.problems.some(one => one.key === 'codex:approval'))
  assert.equal(readFileSync(f.config, 'utf8'), before)
  assert.deepEqual(f.run(f.request('status', { seed: { setup: { agents: [], problems: [], node: process.version } } })).state.setup, initial.state.setup)
}))

test('native language preference at an explicit connect wins and delayed automatic seeds cannot revert it', () => fixture(async f => {
  f.run(f.request('connect', { seed: { boardLang: 'en' } }))
  const changed = f.run(f.request('connect', { boardLang: 'zh-TW' }))
  assert.equal(changed.state.boardLang, 'zh-TW')
  const delayed = f.run(f.request('auto', { seed: { boardLang: 'en' } }))
  assert.equal(delayed.state.boardLang, 'zh-TW')
  assert.ok(readFileSync(join(f.home, 'data-a', 'agent-board.mjs'), 'utf8').startsWith('globalThis.AGENT_BOARD = '))
  assert.ok(readFileSync(join(f.home, 'data-a', 'agent-board.mjs'), 'utf8').split('\n')[0].includes('zh-TW'))
}))

test('concurrent native connect and remove serialize their ownership and disable state', () => fixture(async f => {
  const first = child(f, f.request('connect'))
  const second = child(f, f.request('remove'))
  const results = await Promise.all([first.exited, second.exited])
  assert.equal(results[0][0], 0, first.output())
  assert.equal(results[1][0], 0, second.output())
  const state = JSON.parse(readFileSync(f.control))
  assert.equal(state.revision, 2)
  assert.equal(state.pending, undefined)
  const config = readFileSync(f.config, 'utf8')
  assert.equal(Object.hasOwn(JSON.parse(config).hooks ?? {}, 'SessionStart'), !state.disabled)
  assert.equal(JSON.parse(config).private, f.foreign.private)
}))

test('antigravity connect keeps the content and order of third-party hooks through connect and removal', () => fixture(async f => {
  mkdirSync(join(f.home, '.gemini', 'antigravity'), { recursive: true })
  const config = join(f.home, '.gemini', 'config', 'hooks.json')
  const foreign = { 'orca-status': Object.fromEntries(['PreInvocation', 'PostInvocation', 'Stop', 'PostToolUse'].map(event => [event, [{ type: 'command', command: `synthetic-orca-${event}`, timeout: 5 }]])) }
  const original = JSON.stringify(foreign, null, 2) + '\n'
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, original)
  f.run(f.request('connect'))
  const text = readFileSync(config, 'utf8')
  const hooks = JSON.parse(text)
  assert.deepEqual(hooks['orca-status'], foreign['orca-status'])
  assert.equal(Object.keys(hooks)[0], 'orca-status')
  const slice = value => value.slice(value.indexOf('  "orca-status":'), value.indexOf('\n  }') + '\n  }'.length)
  assert.equal(slice(text), slice(original))
  f.run(f.request('remove'))
  assert.equal(readFileSync(config, 'utf8'), original)
}))

test('antigravity connect: the legacy connector writes the Antigravity report hooks next to the skill', () => fixture(async f => {
  mkdirSync(join(f.home, '.gemini', 'antigravity-cli'), { recursive: true })
  const config = join(f.home, '.gemini', 'config', 'hooks.json')
  const foreign = { 'someone-else': { Stop: [{ type: 'command', command: 'foreign-command', timeout: 5 }] } }
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify(foreign))
  f.run(f.request('connect'))
  const hooks = JSON.parse(readFileSync(config, 'utf8'))
  assert.deepEqual(hooks['someone-else'], foreign['someone-else'])
  const worker = join(dirname(f.progress), 'progress-hook.mjs')
  const states = { SessionStart: 'waiting', PreInvocation: 'working', PostInvocation: 'working', Stop: 'waiting' }
  assert.deepEqual(Object.keys(hooks['agent-board']), Object.keys(states))
  for (const [event, entries] of Object.entries(hooks['agent-board'])) {
    assert.equal(entries.length, event === 'Stop' ? 2 : 1)
    assert.equal(entries[0].type, 'command')
    assert.equal(entries[0].timeout, 3)
    const command = generatedHookCommand(entries[0].command).text
    for (const part of [worker, f.progress, '--agent-status', 'antigravity', states[event], '--hook-event', event]) assert.ok(command.includes(part), `${event} lacks ${part}: ${command}`)
    if (event === 'Stop') {
      assert.equal(entries[1].type, 'command')
      assert.equal(entries[1].timeout, 14400)
      const waitCommand = generatedHookCommand(entries[1].command).text
      for (const part of [worker, f.progress, '--agent-status', 'antigravity', 'waiting', '--hook-event', 'StopHold']) assert.ok(waitCommand.includes(part), `StopHold lacks ${part}: ${waitCommand}`)
    }
  }
  assert.ok(existsSync(join(f.home, '.gemini', 'config', 'skills', 'agent-board', 'SKILL.md')))
  assert.ok(existsSync(worker))
  assert.deepEqual(f.run(f.request('status')).state.setup.agents.find(one => one.agent === 'antigravity'), { agent: 'antigravity', label: 'Antigravity', hook: 'configured', board: 'ready' })
  f.run(f.request('remove'))
  const removed = JSON.parse(readFileSync(config, 'utf8'))
  assert.equal(removed['agent-board'], undefined)
  assert.deepEqual(removed['someone-else'], foreign['someone-else'])
  assert.ok(!existsSync(worker))
}))

// The connector's Codex hooks must hand a queued board message over at the turn start, as setup's do (#1838).
const importTs = async path => {
  const resolver = registerHooks({ resolve(specifier, context, next) {
    try { return next(specifier, context) } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
      return next(`${specifier}.ts`, context)
    }
  } })
  try { return await import(path) } finally { resolver.deregister() }
}

test('a connector-wired Codex home hands a queued message over at its next turn start', () => fixture(async f => {
  const session = 'synthetic-codex-connector-session'
  const text = 'Synthetic connector hand-over text'
  f.run(f.request('connect'))
  const hooks = JSON.parse(readFileSync(f.config, 'utf8')).hooks
  const commandOf = event => hooks[event].flatMap(group => group.hooks).map(hook => hook.command).find(command => command !== 'foreign-command')
  const prompt = commandOf('UserPromptSubmit')
  assert.ok(prompt, 'the connector wrote a UserPromptSubmit hook')

  const { defaultMessagesDirectory } = await importTs('../scripts/runtime-folder.ts')
  const { enrollMailbox } = await importTs('../hooks/hook-messages.ts')
  const { queueMessage } = await importTs('../hooks/messaging.ts')
  const env = {
    ...process.env, HOME: f.home, USERPROFILE: f.home, LANG: 'en', CI: '1', NO_COLOR: '1', AGENT_BOARD_SETUP_COMMAND: '',
    AGENT_BOARD_TEST_PID: String(process.pid), XDG_RUNTIME_DIR: join(f.home, 'runtime'),
    LOCALAPPDATA: join(f.home, 'AppData', 'Local'), APPDATA: join(f.home, 'AppData', 'Roaming'),
    HERMES_HOME: join(f.home, '.hermes'), ...codexHomes(join(f.home, '.codex')), CODEX_THREAD_ID: session,
  }
  const directory = defaultMessagesDirectory(f.progress, f.home, env, process.platform)
  const now = Date.now()
  const enrolled = enrollMailbox({ messages: [] }, 'codex', session, 'cli', now, 43_200_000)
  const target = enrolled.mailboxes.find(one => one.agent === 'codex' && one.session === session)
  const queued = queueMessage(enrolled, { id: 'SYNTHETIC-CODEX-1', target: target.id, turn: 'session', text }, 'board', target, now).state
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'messages.json'), JSON.stringify({ version: 2, ...queued }))
  const status = () => JSON.parse(readFileSync(join(directory, 'messages.json'), 'utf8')).messages.find(one => one.id === 'SYNTHETIC-CODEX-1').status

  const call = turn => spawnSync(prompt, { shell: true, cwd: f.home, env, encoding: 'utf8', windowsHide: true, timeout: 30000, input: JSON.stringify({ session_id: session, turn_id: turn, hook_event_name: 'UserPromptSubmit', cwd: f.home, prompt: 'Synthetic prompt', transcript_path: null, model: 'synthetic', permission_mode: 'default' }) })
  // The board's store is in use at the first turn start: its lock names a live process (this test's), so the
  // hand-over is deferred (#902). The worker keeps the board's stderr in its own log, so only the result shows it.
  const lock = join(directory, 'server.lock')
  writeFileSync(lock, String(process.pid))
  const busy = call('synthetic-turn-1')
  rmSync(lock)
  assert.equal(busy.status, 0, busy.stderr)
  assert.ok(!busy.stdout.includes(text), `a deferred turn start prints nothing of the message: ${busy.stdout}`)
  assert.equal(status(), 'queued')
  // The next turn starts with the store free. A slow store may defer it as well, by design; the turn after it then hands the message over.
  let result = call('synthetic-turn-2')
  assert.equal(result.status, 0, result.stderr)
  if (status() !== 'accepted') {
    assert.ok(!result.stdout.includes(text), `a deferred turn start prints nothing of the message: ${result.stdout}`)
    result = call('synthetic-turn-3')
    assert.equal(result.status, 0, result.stderr)
  }
  assert.ok(result.stdout.includes(text), `the turn start prints the message: ${result.stdout}`)
  assert.equal(status(), 'accepted')
  // The worker only delivers: the reporter beside it writes the session's block, so these runs wrote none (#1838).
  assert.ok(!(existsSync(f.progress) ? readFileSync(f.progress, 'utf8') : '').includes('<!-- auto '), 'no block in the board')
  assert.equal(existsSync(join(f.home, '.agent-board', 'sessions')), false, 'no session record')
}))

// The connector's Antigravity hooks must hand a queued board answer over at the next turn start, as the Codex ones do: the
// owner's shape-P run showed Queue and Send on the card while the next turn got nothing (#1838, part 7 of #2430).
test('a connector-wired Antigravity home hands a queued message over at its next turn start', () => fixture(async f => {
  const session = 'synthetic-agy-connector-session'
  const text = 'Synthetic connector hand-over text'
  mkdirSync(join(f.home, '.gemini', 'antigravity'), { recursive: true })
  f.run(f.request('connect'))
  const config = join(f.home, '.gemini', 'config', 'hooks.json')
  const prompt = JSON.parse(readFileSync(config, 'utf8'))['agent-board']?.PreInvocation?.[0]?.command
  assert.ok(prompt, 'the connector wrote a PreInvocation hook')

  const { defaultMessagesDirectory } = await importTs('../scripts/runtime-folder.ts')
  const { enrollMailbox } = await importTs('../hooks/hook-messages.ts')
  const { queueMessage } = await importTs('../hooks/messaging.ts')
  const env = {
    ...process.env, HOME: f.home, USERPROFILE: f.home, LANG: 'en', CI: '1', NO_COLOR: '1', AGENT_BOARD_SETUP_COMMAND: '',
    AGENT_BOARD_TEST_PID: String(process.pid), XDG_RUNTIME_DIR: join(f.home, 'runtime'),
    LOCALAPPDATA: join(f.home, 'AppData', 'Local'), APPDATA: join(f.home, 'AppData', 'Roaming'), HERMES_HOME: join(f.home, '.hermes'),
  }
  const directory = defaultMessagesDirectory(f.progress, f.home, env, process.platform)
  const now = Date.now()
  const enrolled = enrollMailbox({ messages: [] }, 'antigravity', session, 'IDE', now, 43_200_000)
  const target = enrolled.mailboxes.find(one => one.agent === 'antigravity' && one.session === session)
  const queued = queueMessage(enrolled, { id: 'SYNTHETIC-AGY-1', target: target.id, turn: 'session', text }, 'board', target, now).state
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'messages.json'), JSON.stringify({ version: 2, ...queued }))
  const status = () => JSON.parse(readFileSync(join(directory, 'messages.json'), 'utf8')).messages.find(one => one.id === 'SYNTHETIC-AGY-1').status

  // The hook worker drops the board script's stderr, so this preload notes each deferral the script reports there.
  const deferrals = join(f.home, 'deferrals.txt')
  const preload = join(f.home, 'note-deferrals.cjs')
  writeFileSync(deferrals, '')
  writeFileSync(preload, `const { appendFileSync } = require('node:fs'), write = process.stderr.write
process.stderr.write = function (chunk, ...rest) {
  if (String(chunk) === 'board: mailbox deferred\\n') appendFileSync(${JSON.stringify(deferrals)}, 'deferred\\n')
  return write.call(this, chunk, ...rest)
}
`)
  env.NODE_OPTIONS = `--require="${preload.replaceAll('\\', '/')}"`
  const deferred = () => readFileSync(deferrals, 'utf8').split('\n').length - 1

  const transcript = join(f.home, '.gemini', 'antigravity', 'brain', 'synthetic-conversation', '.system_generated', 'logs', 'transcript.jsonl')
  const call = () => spawnSync(prompt, { shell: true, cwd: f.home, env, encoding: 'utf8', windowsHide: true, timeout: 30000, input: JSON.stringify({ conversationId: session, hook_event_name: 'PreInvocation', transcriptPath: transcript }) })
  const handed = result => JSON.parse(result.stdout || '{}').injectSteps?.[0]?.ephemeralMessage?.includes(text) === true
  // A slow store defers a turn start by design (#902) and leaves the message for the next one. Only a turn start that
  // says it was deferred may be followed by another: one that skips the message in silence fails here.
  let result = call()
  for (let turn = 1; turn < 5 && !handed(result); turn++) {
    assert.deepEqual([result.status, status(), deferred()], [0, 'queued', turn], `turn start ${turn}: ${result.stdout}\n${result.stderr}`)
    result = call()
  }
  assert.equal(result.status, 0, result.stderr)
  assert.ok(handed(result), `the turn start gives Antigravity the message: ${result.stdout}\n${result.stderr}`)
  // The print hands it over. The board is told after it, and on a busy computer that can miss its time: the card then reads Unsure.
  assert.ok(['accepted', 'uncertain'].includes(status()), `the board no longer holds the message for a later turn: ${status()}`)
}))

// A Codex home the connector wired before this change has the reporter alone on three events. After the upgrade the
// worker runs first and the reporter still runs after it, so every turn still reaches the inbox and its summary (#1838).
test('a Codex home the connector wired with the reporter alone keeps it beside the worker after an upgrade, and a turn end still reaches the inbox', () => fixture(async f => {
  const { agentHooks } = await importTs('../hooks/connect-pure.ts')
  const isWindows = process.platform === 'win32', folder = dirname(f.progress)
  const old = agentHooks({ home: f.home, sep: isWindows ? '\\' : '/', isWindows, script: join(folder, isWindows ? 'progress-report.ps1' : 'progress-report.sh'), inbox: join(folder, 'progress-inbox'), codexHome: join(f.home, '.codex'), grokHome: '', hermesHome: '', openclawHome: '' }).find(one => one.agent === 'codex' && one.label !== '')
  writeFileSync(f.config, old.edit(JSON.stringify(f.foreign), false))
  const reporters = JSON.parse(readFileSync(f.config, 'utf8')).hooks
  f.run(f.request('connect'))
  const hooks = JSON.parse(readFileSync(f.config, 'utf8')).hooks
  for (const event of ['Stop', 'SessionEnd', 'UserPromptSubmit']) {
    const reporter = reporters[event].flatMap(group => group.hooks).map(hook => hook.command).find(command => command !== 'foreign-command')
    const group = hooks[event].find(one => one.hooks.some(hook => hook.command === reporter))
    assert.ok(group, `${event} still runs the reporter`)
    const commands = group.hooks.map(hook => hook.command)
    assert.equal(commands.length, 2, `${event}: the worker, then the reporter`)
    assert.match(commands[0], /progress-hook\.mjs|-EncodedCommand/, `${event}: the worker runs first`)
    assert.equal(commands[1], reporter)
    assert.equal(hooks[event].flatMap(one => one.hooks).filter(hook => hook.command === reporter).length, 1, `${event}: the reporter once`)
  }
  assert.deepEqual(Object.keys(hooks).sort(), ['SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit'], 'the worker runs on the delivery events only: no plan list, no permission or interrupt event')
  const stop = hooks.Stop.flatMap(group => group.hooks).map(hook => hook.command)
  const ended = spawnSync(stop[stop.length - 1], { shell: true, cwd: f.home, encoding: 'utf8', windowsHide: true, timeout: 30000, input: JSON.stringify({ session_id: 'synthetic-codex-upgrade-session', turn_id: 'synthetic-turn-1', hook_event_name: 'Stop', cwd: f.home, last_assistant_message: 'Synthetic answer', transcript_path: null }) })
  assert.equal(ended.status, 0, ended.stderr)
  assert.ok(readdirSync(join(folder, 'progress-inbox')).length > 0, 'the turn end left its record in the inbox')
}))

test('a hook of the person\'s own that runs a progress-hook.mjs of theirs stays through a Codex connect and its removal', () => fixture(async f => {
  const own = 'node ./tools/progress-hook.mjs --hook-version 1 --hook-event UserPromptSubmit --agent codex --progress-file ./synthetic-progress.md'
  const mine = { ...f.foreign, hooks: { ...f.foreign.hooks, UserPromptSubmit: [{ hooks: [{ type: 'command', command: own }] }] } }
  writeFileSync(f.config, JSON.stringify(mine))
  f.run(f.request('connect'))
  const commands = JSON.parse(readFileSync(f.config, 'utf8')).hooks.UserPromptSubmit.flatMap(group => group.hooks).map(hook => hook.command)
  assert.ok(commands.includes(own), 'connect keeps the person\'s hook')
  assert.ok(commands.length > 1, 'connect adds its own beside it')
  f.run(f.request('remove'))
  assert.deepEqual(JSON.parse(readFileSync(f.config, 'utf8')), mine)
}))

test('connecting a Codex home twice changes nothing, and removing it takes every hook of ours out', () => fixture(async f => {
  f.run(f.request('connect'))
  const first = readFileSync(f.config, 'utf8')
  f.run(f.request('connect'))
  assert.equal(readFileSync(f.config, 'utf8'), first)
  assert.ok(Object.keys(JSON.parse(first).hooks).length > 1)
  f.run(f.request('remove'))
  assert.deepEqual(JSON.parse(readFileSync(f.config, 'utf8')), f.foreign)
}))

// A personal hook is told from ours by what the connector wrote (its record, or what it would write now), never by its text (#1838).
const lookalike = (agent, event) => `node ./tools/progress-hook.mjs eval(Buffer.from('eA==','base64').toString('utf8')) --hook-version 1 --hook-event ${event} --codex-event --agent ${agent} --progress-file ./synthetic-progress.md`

test('a personal Codex hook carrying every worker mark and its own progress-hook.mjs stays through a Codex connect and its removal', () => fixture(async f => {
  const prompt = lookalike('codex', 'UserPromptSubmit'), stop = lookalike('codex', 'Stop')
  const mine = { ...f.foreign, hooks: { ...f.foreign.hooks, UserPromptSubmit: [{ hooks: [{ type: 'command', command: prompt }] }], Stop: [...f.foreign.hooks.Stop, { hooks: [{ type: 'command', command: stop }] }] } }
  writeFileSync(f.config, JSON.stringify(mine))
  f.run(f.request('connect'))
  const connected = JSON.parse(readFileSync(f.config, 'utf8')).hooks
  for (const [event, own] of [['UserPromptSubmit', prompt], ['Stop', stop]]) assert.ok(connected[event].flatMap(group => group.hooks).some(hook => hook.command === own), `${event}: the person's hook is kept`)
  assert.ok(connected.UserPromptSubmit.flatMap(group => group.hooks).length > 1, 'connect adds its own beside it')
  f.run(f.request('remove'))
  assert.deepEqual(JSON.parse(readFileSync(f.config, 'utf8')), mine)
}))

test('a Gemini hook that runs a progress-hook.mjs of the person\'s own is never touched by a connect or its removal', () => fixture(async f => {
  mkdirSync(join(f.home, '.gemini'))
  const settings = join(f.home, '.gemini', 'settings.json')
  const own = lookalike('gemini', 'BeforeAgent')
  const mine = { theme: 'synthetic', hooks: { BeforeAgent: [{ hooks: [{ type: 'command', command: own }] }] } }
  writeFileSync(settings, JSON.stringify(mine))
  f.run(f.request('connect'))
  const connected = JSON.parse(readFileSync(settings, 'utf8')).hooks.BeforeAgent.flatMap(group => group.hooks).map(hook => hook.command)
  assert.ok(connected.includes(own), 'connect keeps the person\'s hook')
  assert.ok(connected.length > 1, 'connect adds its own beside it')
  f.run(f.request('remove'))
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), mine)
}))

// Codex's hooks.json as an earlier connect that ran another Node would have left it, with the commands it would have recorded.
const earlierConnect = async f => {
  const { agentHooks, codexWorkerCommands } = await importTs('../hooks/connect-pure.ts')
  const isWindows = process.platform === 'win32', folder = dirname(f.progress)
  const context = { home: f.home, sep: isWindows ? '\\' : '/', isWindows, script: join(folder, isWindows ? 'progress-report.ps1' : 'progress-report.sh'), inbox: join(folder, 'progress-inbox'), board: join(folder, 'agent-board.mjs'), codexHome: join(f.home, '.codex'), grokHome: '', hermesHome: '', openclawHome: '', node: isWindows ? 'C:\\synthetic\\other\\node.exe' : '/synthetic/other/node', progress: f.progress }
  const earlier = agentHooks(context).find(one => one.agent === 'codex' && one.label !== '')
  const workers = codexWorkerCommands(context)
  assert.equal(workers.length, 4)
  return { workers, config: earlier.edit(JSON.stringify(f.foreign), false) }
}
const commandsOf = config => Object.values(JSON.parse(config).hooks).flatMap(groups => groups.flatMap(group => group.hooks.map(hook => hook.command)))
// The key the connect record holds a hooks.json under: the home's real path, with slashes, lower case on Windows.
const recordKey = file => {
  let folder = dirname(file)
  try { folder = realpathSync.native(folder) } catch {}
  const key = join(folder, basename(file)).replace(/\\/g, '/')
  return process.platform === 'win32' ? key.toLowerCase() : key
}
// A second path to the same program: a hard link is nothing new for a virus scanner to read; a copy where the folders are on different drives.
// The programs live outside the fixture folders, one private set for this run of the file. On a GitHub Windows runner
// provjobd.exe opens the program file of each process that starts and still held the node.exe under node-c after that process
// had ended, so the fixture's rmSync failed with EPERM (#2127, run 47011467715). after() removes the set; if the last test
// ran one of them a moment before, the hold can make that fail too, and the folder is left for the runner's own cleanup.
let nodeRoot
const nodePrograms = new Set()
after(() => {
  if (nodeRoot === undefined) return
  try { rmSync(nodeRoot, { recursive: true, force: true }) } catch (error) { if (error.code !== 'EPERM' && error.code !== 'EBUSY') throw error }
})
const nodeCopy = folder => {
  nodeRoot ??= mkdtempSync(join(tmpdir(), 'legacy-connect-node-'))
  const path = join(nodeRoot, folder, basename(process.execPath))
  if (nodePrograms.has(path)) return path
  mkdirSync(dirname(path))
  try { linkSync(process.execPath, path) } catch { copyFileSync(process.execPath, path) }
  nodePrograms.add(path)
  return path
}
// A copied program can take a virus scanner more than a minute the first time it runs the connector.
const runWithNode = (f, node, value) => {
  const result = spawnSync(node, [f.script, '--legacy-connect-request', JSON.stringify(value)], { encoding: 'utf8', windowsHide: true, timeout: 240000, env: { ...process.env, HERMES_HOME: join(f.home, '.hermes') } })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  return JSON.parse(result.stdout)
}
// On Windows a command is PowerShell's encoded launch, so the worker's name is looked for in its decoded text too.
const workersOf = file => commandsOf(readFileSync(file, 'utf8')).filter(command => command.replace(/-EncodedCommand\s+([A-Za-z0-9+/]+={0,2})/, (_, encoded) => Buffer.from(encoded, 'base64').toString('utf16le')).includes('progress-hook.mjs'))

test('a Codex removal takes out a worker command an earlier connect recorded, though this connect would write it with another Node path', () => fixture(async f => {
  f.run(f.request('connect'))
  const state = JSON.parse(readFileSync(f.control, 'utf8'))
  assert.deepEqual(Object.keys(state.codexCommands), [recordKey(f.config)], 'the record is kept per hooks.json')
  assert.equal(state.codexCommands[recordKey(f.config)].length, 4, 'the connect recorded the four worker commands it wrote')
  const earlier = await earlierConnect(f)
  assert.ok(earlier.workers.every(command => !state.codexCommands[recordKey(f.config)].includes(command)), 'the earlier commands differ from today\'s')
  writeFileSync(f.config, earlier.config)
  writeFileSync(f.control, JSON.stringify({ ...state, codexCommands: { [recordKey(f.config)]: earlier.workers } }))
  f.run(f.request('remove'))
  assert.deepEqual(JSON.parse(readFileSync(f.config, 'utf8')), f.foreign)
  assert.equal(JSON.parse(readFileSync(f.control, 'utf8')).codexCommands, undefined, 'the record goes with the hooks')
}))

test('with the connect record missing, a Codex worker command that differs from today\'s is left in place with its worker and board files', () => fixture(async f => {
  f.run(f.request('connect'))
  const { codexCommands: _record, ...state } = JSON.parse(readFileSync(f.control, 'utf8'))
  const earlier = await earlierConnect(f)
  writeFileSync(f.config, earlier.config)
  writeFileSync(f.control, JSON.stringify(state))
  const { result } = f.run(f.request('remove'))
  const left = commandsOf(readFileSync(f.config, 'utf8')).filter(command => command !== 'foreign-command')
  assert.deepEqual([...left].sort(), [...earlier.workers].sort(), 'the reporters came out, the workers no record names stayed')
  // The commands left still run these files, so they stay too, and the person is told.
  const folder = dirname(f.progress)
  assert.ok(existsSync(join(folder, 'progress-hook.mjs')), 'the worker file stays')
  assert.ok(existsSync(join(folder, 'agent-board.mjs')), 'the board file stays')
  assert.ok(result.problems.some(one => one.key.startsWith('boardRetained:')), 'the retained board is named')
}))

test('reconnecting a Codex home after a second home connected with another Node replaces its old worker, and removal leaves none', () => fixture(async f => {
  // Outside the home, as the other Node tests keep theirs: the runner holds a program that just ran, so the home could not be removed (#2127).
  const other = nodeCopy('reconnect-node-b')
  const homeB = join(f.home, 'codex-b'), configB = join(homeB, 'hooks.json')
  mkdirSync(homeB)
  writeFileSync(configB, JSON.stringify(f.foreign))
  // A copied program can take a virus scanner more than a minute the first time it runs the connector.
  const runWith = (node, value) => {
    const result = spawnSync(node, [f.script, '--legacy-connect-request', JSON.stringify(value)], { encoding: 'utf8', windowsHide: true, timeout: 240000, env: { ...process.env, HERMES_HOME: join(f.home, '.hermes') } })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    return JSON.parse(result.stdout)
  }
  // On Windows a command is PowerShell's encoded launch, so the worker's name is looked for in its decoded text too.
  const decodedOf = command => command.replace(/-EncodedCommand\s+([A-Za-z0-9+/]+={0,2})/, (_, encoded) => Buffer.from(encoded, 'base64').toString('utf16le'))
  const workersIn = file => commandsOf(readFileSync(file, 'utf8')).filter(command => decodedOf(command).includes('progress-hook.mjs'))
  const folder = dirname(f.progress), worker = join(folder, 'progress-hook.mjs'), board = join(folder, 'agent-board.mjs')
  const records = () => JSON.parse(readFileSync(f.control, 'utf8')).codexCommands
  f.run(f.request('connect'))
  runWith(other, f.request('connect', { dirs: { codex: homeB } }))
  assert.deepEqual(Object.keys(records()).sort(), [recordKey(f.config), recordKey(configB)].sort(), 'each home has an entry of its own')
  const first = workersIn(f.config)
  runWith(other, f.request('connect'))
  const second = workersIn(f.config)
  assert.equal(second.length, 4, 'one worker command per event, no second set')
  assert.ok(second.every(command => !first.includes(command)), 'the old workers are replaced by the new Node\'s')
  assert.deepEqual(Object.keys(records()).sort(), [recordKey(f.config), recordKey(configB)].sort())
  f.run(f.request('remove'))
  assert.deepEqual(JSON.parse(readFileSync(f.config, 'utf8')), f.foreign, 'the first home holds only the person\'s hooks')
  assert.deepEqual(Object.keys(records()), [recordKey(configB)], 'the second home is still recorded')
  assert.ok(existsSync(worker) && existsSync(board), 'the files the second home runs stay')
  f.run(f.request('remove', { dirs: { codex: homeB } }))
  assert.deepEqual(JSON.parse(readFileSync(configB, 'utf8')), f.foreign)
  assert.equal(JSON.parse(readFileSync(f.control, 'utf8')).codexCommands, undefined, 'the record is gone')
  assert.equal(existsSync(worker) || existsSync(board), false, 'with no hook left the files go')
}))

test('a person\'s hook that names our worker path keeps the worker files on removal and is never taken', () => fixture(async f => {
  f.run(f.request('connect'))
  const worker = join(dirname(f.progress), 'progress-hook.mjs')
  const mine = `node "${worker}" --personal`
  const config = JSON.parse(readFileSync(f.config, 'utf8'))
  config.hooks.Stop.push({ hooks: [{ type: 'command', command: mine }] })
  writeFileSync(f.config, JSON.stringify(config))
  f.run(f.request('connect'))
  assert.ok(commandsOf(readFileSync(f.config, 'utf8')).includes(mine), 'connect keeps the person\'s hook')
  const { result } = f.run(f.request('remove'))
  assert.deepEqual(commandsOf(readFileSync(f.config, 'utf8')).filter(command => command !== 'foreign-command'), [mine], 'only the person\'s hook is left')
  assert.ok(existsSync(worker) && existsSync(join(dirname(f.progress), 'agent-board.mjs')), 'the files the hook runs stay')
  assert.ok(result.problems.some(one => one.key.startsWith('boardRetained:')))
}))

test('a removal keeps both files when the old hooks sit under a path with an apostrophe and the record is lost', () => fixture(async f => {
  // A POSIX shell quotes an apostrophe as '\'' so the worker's path never appears in the command as one piece.
  const progress = join(f.home, 'it\'s-data', 'progress.md')
  f.run(f.request('connect', { progress }))
  const { codexCommands: _record, ...state } = JSON.parse(readFileSync(f.control, 'utf8'))
  writeFileSync(f.control, JSON.stringify(state))
  const { result } = runWithNode(f, nodeCopy('node-b'), f.request('remove', { progress }))
  assert.equal(workersOf(f.config).length, 4, 'the workers no record names stayed')
  const folder = dirname(progress)
  assert.ok(existsSync(join(folder, 'progress-hook.mjs')), 'the worker file stays')
  assert.ok(existsSync(join(folder, 'agent-board.mjs')), 'the board file stays')
  assert.ok(result.problems.some(one => one.key.startsWith('boardRetained:')), 'the retained board is named')
}))

test('the same Codex home under another spelling reuses its record', () => fixture(async f => {
  const home = join(f.home, '.codex')
  // A link where there are links; on Windows the same folder in capitals.
  let alias = home.toUpperCase()
  if (process.platform !== 'win32') { alias = join(f.home, 'codex-link'); symlinkSync(home, alias) }
  f.run(f.request('connect'))
  runWithNode(f, nodeCopy('node-b'), f.request('connect', { dirs: { codex: alias } }))
  assert.equal(workersOf(f.config).length, 4, 'one worker command per event, no second set')
  assert.equal(Object.keys(JSON.parse(readFileSync(f.control, 'utf8')).codexCommands).length, 1, 'one entry for the one home')
  runWithNode(f, nodeCopy('node-c'), f.request('remove'))
  assert.deepEqual(JSON.parse(readFileSync(f.config, 'utf8')), f.foreign, 'no worker is left')
  assert.equal(JSON.parse(readFileSync(f.control, 'utf8')).codexCommands, undefined, 'the record is gone')
}))

test('a connect past the home limit fails Codex and leaves the state loadable', () => fixture(async f => {
  f.run(f.request('connect'))
  const seed = (name, isLive) => Object.fromEntries(Array.from({ length: 64 }, (_, index) => {
    const file = join(f.home, name, `h${index}`, 'hooks.json'), command = `synthetic-worker-${index}`
    if (isLive) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } }))
    }
    return [recordKey(file), [command]]
  }))
  const state = JSON.parse(readFileSync(f.control, 'utf8'))
  const homeNew = join(f.home, 'codex-new'), configNew = join(homeNew, 'hooks.json')
  mkdirSync(homeNew)
  writeFileSync(configNew, JSON.stringify(f.foreign))
  writeFileSync(f.control, JSON.stringify({ ...state, codexCommands: seed('live', true) }))
  const { result } = f.run(f.request('connect', { dirs: { codex: homeNew } }))
  assert.ok(result.problems.some(one => one.key === `writeFailed:${configNew}`), 'Codex is named as not connected')
  assert.equal(readFileSync(configNew, 'utf8'), JSON.stringify(f.foreign), 'its hooks.json is unwritten')
  assert.equal(Object.keys(JSON.parse(readFileSync(f.control, 'utf8')).codexCommands).length, 64, 'no entry was dropped')
  f.run(f.request('status'))
  // With every file gone the same limit leaves room: the stale entries are cleared first.
  writeFileSync(f.control, JSON.stringify({ ...JSON.parse(readFileSync(f.control, 'utf8')), codexCommands: seed('gone', false) }))
  const again = f.run(f.request('connect', { dirs: { codex: homeNew } }))
  assert.equal(again.result.problems.some(one => one.key === `writeFailed:${configNew}`), false)
  assert.equal(workersOf(configNew).length, 4, 'Codex is connected')
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(f.control, 'utf8')).codexCommands), [recordKey(configNew)], 'the stale entries are gone')
}))

test('a reconnect of a hand-wired Codex home with the same Node, past the home limit, leaves the state loadable (#2118)', () => fixture(async f => {
  f.run(f.request('connect'))
  const wired = readFileSync(f.config, 'utf8')
  assert.equal(workersOf(f.config).length, 4, 'the home holds today\'s worker commands')
  const live = Object.fromEntries(Array.from({ length: 64 }, (_, index) => {
    const file = join(f.home, 'live', `h${index}`, 'hooks.json'), command = `synthetic-worker-${index}`
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } }))
    return [recordKey(file), [command]]
  }))
  // The home is wired as a connect would wire it, but the record has no entry for it: 64 other live homes fill it.
  writeFileSync(f.control, JSON.stringify({ ...JSON.parse(readFileSync(f.control, 'utf8')), codexCommands: live }))
  const { result } = f.run(f.request('connect'))
  assert.equal(readFileSync(f.config, 'utf8'), wired, 'the same Node leaves the hooks.json as it was')
  assert.ok(result.problems.some(one => one.key === `writeFailed:${f.config}`), 'Codex is named as not recorded')
  f.run(f.request('status'))
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(f.control, 'utf8')).codexCommands).sort(), Object.keys(live).sort(), 'no 65th entry was saved')
}))

test('a hand-wired Codex home the full record could not take keeps the worker and board files after the recorded homes are removed (#2118)', () => fixture(async f => {
  f.run(f.request('connect'))
  const live = Object.fromEntries(Array.from({ length: 64 }, (_, index) => {
    const file = join(f.home, 'live', `h${index}`, 'hooks.json'), command = `synthetic-worker-${index}`
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } }))
    return [recordKey(file), [command]]
  }))
  writeFileSync(f.control, JSON.stringify({ ...JSON.parse(readFileSync(f.control, 'utf8')), codexCommands: live }))
  const { result } = f.run(f.request('connect'))
  assert.ok(result.problems.some(one => one.key === `writeFailed:${f.config}`), 'the full record could not take the home')
  // All but one recorded home are taken out (by hand, as their removals would leave the record), then the last one is removed.
  const [lastKey, lastCommands] = Object.entries(live)[0]
  writeFileSync(f.control, JSON.stringify({ ...JSON.parse(readFileSync(f.control, 'utf8')), codexCommands: { [lastKey]: lastCommands } }))
  const removed = f.run(f.request('remove', { dirs: { codex: dirname(lastKey) } }))
  assert.equal(JSON.parse(readFileSync(f.control, 'utf8')).codexCommands, undefined, 'no recorded home is left')
  assert.equal(workersOf(f.config).length, 4, 'the unrecorded home still runs the worker')
  const folder = dirname(f.progress)
  assert.ok(existsSync(join(folder, 'progress-hook.mjs')) && existsSync(join(folder, 'agent-board.mjs')), 'the files its hooks run stay')
  assert.ok(removed.result.problems.some(one => one.key.startsWith('boardRetained:')), 'the retained board is named')
  // Once its own removal takes its hooks out, nothing runs the files and they go.
  f.run(f.request('remove'))
  assert.deepEqual(JSON.parse(readFileSync(f.config, 'utf8')), f.foreign, 'its hooks are taken out')
  assert.equal(existsSync(join(folder, 'progress-hook.mjs')) || existsSync(join(folder, 'agent-board.mjs')), false, 'with no hook left the files go')
  assert.equal(JSON.parse(readFileSync(f.control, 'utf8')).codexUnrecorded, undefined, 'the mark is gone')
}))

test('a hand-wired Codex home that neither the full record nor the full mark could take keeps the worker and board files after every known home is removed (#2118)', () => fixture(async f => {
  f.run(f.request('connect'))
  const homes = (name, command) => Array.from({ length: 64 }, (_, index) => {
    const file = join(f.home, name, `h${index}`, 'hooks.json')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: command(index) }] }] } }))
    return file
  })
  const live = Object.fromEntries(homes('live', index => `synthetic-worker-${index}`).map((file, index) => [recordKey(file), [`synthetic-worker-${index}`]]))
  // 64 other hand-wired homes already fill the mark: each still runs a progress-hook.mjs.
  const marked = homes('marked', index => `node ./synthetic-${index}/progress-hook.mjs`).map(recordKey)
  writeFileSync(f.control, JSON.stringify({ ...JSON.parse(readFileSync(f.control, 'utf8')), codexCommands: live, codexUnrecorded: marked }))
  const { result } = f.run(f.request('connect'))
  assert.ok(result.problems.some(one => one.key === `writeFailed:${f.config}`), 'the full record could not take the home')
  assert.equal(JSON.parse(readFileSync(f.control, 'utf8')).codexUnrecorded.length, 64, 'the mark stays within its limit')
  // Every known home is taken out (by hand, as their removals would leave the state), then the last recorded one is removed.
  const [lastKey, lastCommands] = Object.entries(live)[0]
  writeFileSync(f.control, JSON.stringify({ ...JSON.parse(readFileSync(f.control, 'utf8')), codexCommands: { [lastKey]: lastCommands }, codexUnrecorded: undefined }))
  const removed = f.run(f.request('remove', { dirs: { codex: dirname(lastKey) } }))
  assert.equal(workersOf(f.config).length, 4, 'the home known nowhere still runs the worker')
  const folder = dirname(f.progress)
  assert.ok(existsSync(join(folder, 'progress-hook.mjs')) && existsSync(join(folder, 'agent-board.mjs')), 'the files its hooks run stay')
  assert.ok(removed.result.problems.some(one => one.key.startsWith('boardRetained:')), 'the retained board is named')
}))

const unreadableSkip = { skip: process.platform === 'win32' ? 'a test cannot deny a folder read on Windows without changing its access list' : process.getuid?.() === 0 ? 'root ignores the unreadable folder this test needs' : false }

test('a recorded Codex home whose folder cannot be read keeps its entry through a connect and a removal of another home (#2119)', unreadableSkip, () => fixture(async f => {
  const parent = join(f.home, 'locked'), homeA = join(parent, 'codex-a'), configA = join(homeA, 'hooks.json')
  mkdirSync(homeA, { recursive: true })
  writeFileSync(configA, JSON.stringify(f.foreign))
  f.run(f.request('connect', { dirs: { codex: homeA } }))
  const keyA = recordKey(configA)
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(f.control, 'utf8')).codexCommands), [keyA], 'the first home is recorded')
  assert.equal(workersOf(configA).length, 4, 'its hooks run the worker')
  const folder = dirname(f.progress)
  // Beside it, an entry whose folder is gone: that one clears.
  const gone = join(f.home, 'gone', 'codex-g', 'hooks.json')
  const state = JSON.parse(readFileSync(f.control, 'utf8'))
  writeFileSync(f.control, JSON.stringify({ ...state, codexCommands: { ...state.codexCommands, [gone]: ['synthetic-worker-gone'] } }))
  chmodSync(parent, 0o000)
  try {
    f.run(f.request('connect'))
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(f.control, 'utf8')).codexCommands).sort(), [keyA, recordKey(f.config)].sort(), 'the unreadable home keeps its entry beside the new one, and the gone one clears')
    f.run(f.request('remove'))
    assert.deepEqual(JSON.parse(readFileSync(f.config, 'utf8')), f.foreign, 'the other home is taken out')
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(f.control, 'utf8')).codexCommands), [keyA], 'the unreadable home is still recorded')
    assert.ok(existsSync(join(folder, 'progress-hook.mjs')) && existsSync(join(folder, 'agent-board.mjs')), 'the files its hooks run stay')
  } finally {
    chmodSync(parent, 0o755)
  }
}))

test('a Codex home whose folder cannot be read keeps its own entry and the files its hooks run through its connect and its removal (#2119)', unreadableSkip, () => fixture(async f => {
  const parent = join(f.home, 'locked'), homeA = join(parent, 'codex-a'), configA = join(homeA, 'hooks.json')
  mkdirSync(homeA, { recursive: true })
  writeFileSync(configA, JSON.stringify(f.foreign))
  const dirs = { codex: homeA }
  f.run(f.request('connect', { dirs }))
  const keyA = recordKey(configA)
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(f.control, 'utf8')).codexCommands), [keyA], 'the home is recorded')
  const folder = dirname(f.progress)
  chmodSync(parent, 0o000)
  try {
    f.run(f.request('connect', { dirs }))
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(f.control, 'utf8')).codexCommands), [keyA], 'a connect keeps its entry')
    const { result } = f.run(f.request('remove', { dirs }))
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(f.control, 'utf8')).codexCommands ?? {}), [keyA], 'a removal keeps its entry')
    assert.ok(existsSync(join(folder, 'progress-hook.mjs')) && existsSync(join(folder, 'agent-board.mjs')), 'the files its hooks run stay')
    assert.ok(result.problems.some(one => one.key.startsWith('boardRetained:')), 'the retained board is named')
  } finally {
    chmodSync(parent, 0o755)
  }
  assert.equal(workersOf(configA).length, 4, 'its hooks still run the worker')
}))

test('a recorded worker copied under another Codex event by hand is still taken out after a reconnect with another Node and a removal with a third (#2120)', () => fixture(async f => {
  f.run(f.request('connect'))
  const config = JSON.parse(readFileSync(f.config, 'utf8'))
  const copied = workersOf(f.config)[0]
  config.hooks.PostToolUse = [{ hooks: [{ type: 'command', command: copied }] }]
  writeFileSync(f.config, JSON.stringify(config))
  runWithNode(f, nodeCopy('node-b'), f.request('connect'))
  const after = JSON.parse(readFileSync(f.config, 'utf8'))
  assert.deepEqual(after.hooks.PostToolUse.flatMap(group => group.hooks).map(hook => hook.command), [copied], 'the copy stays under its own event')
  assert.ok(!after.hooks.Stop.flatMap(group => group.hooks).some(hook => hook.command === copied), 'the reconnect replaced the managed events')
  assert.ok(JSON.parse(readFileSync(f.control, 'utf8')).codexCommands[recordKey(f.config)].includes(copied), 'the record keeps the copy the file still holds')
  runWithNode(f, nodeCopy('node-c'), f.request('remove'))
  assert.deepEqual(JSON.parse(readFileSync(f.config, 'utf8')), f.foreign, 'no worker is left')
}))

test('a removal keeps the worker and board files while a Codex hook names the worker with escapes (#2120)', () => fixture(async f => {
  f.run(f.request('connect'))
  const folder = dirname(f.progress), worker = join(folder, 'progress-hook.mjs')
  // The person rewrote the file by hand: our hooks are gone, and their own hook spells the worker's name with an escape.
  const mine = { ...f.foreign, hooks: { ...f.foreign.hooks, UserPromptSubmit: [{ hooks: [{ type: 'command', command: `node ${worker} --personal` }] }] } }
  const text = JSON.stringify(mine).replace('progress-hook.mjs --personal', 'progress-hook\\u002emjs --personal')
  assert.ok(!text.includes('progress-hook.mjs') && JSON.stringify(JSON.parse(text)).includes('progress-hook.mjs'), 'only the parsed file names the worker')
  writeFileSync(f.config, text)
  const { result } = f.run(f.request('remove'))
  assert.equal(readFileSync(f.config, 'utf8'), text, 'the person\'s file is left as it is')
  assert.ok(existsSync(worker) && existsSync(join(folder, 'agent-board.mjs')), 'the files the hook runs stay')
  assert.ok(result.problems.some(one => one.key.startsWith('boardRetained:')), 'the retained board is named')
}))

test('a removal of a malformed hooks.json with recorded workers says Codex failed', () => withSetup('codex', async ({ f, run, recordFile }) => {
  const record = readFileSync(recordFile, 'utf8')
  unlinkSync(recordFile)
  run('connect')
  const earlier = await earlierConnect(f)
  const state = JSON.parse(readFileSync(f.control, 'utf8'))
  writeFileSync(f.control, JSON.stringify({ ...state, codexCommands: { [recordKey(f.config)]: earlier.workers } }))
  // Text that is not JSON and names neither the reporter nor the worker: only the record says it holds workers.
  writeFileSync(f.config, 'not json {{{')
  writeFileSync(recordFile, record)
  const { result } = run('remove')
  assert.ok(result.problems.some(one => one.key === `removeFailed:${f.config}`), 'the file is named as not taken out')
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(f.control, 'utf8')).codexCommands), [recordKey(f.config)], 'the entry is kept')
  const folder = dirname(f.progress)
  assert.ok(existsSync(join(folder, 'progress-hook.mjs')) && existsSync(join(folder, 'agent-board.mjs')), 'both files stay')
}))

test('failed connects never forget installed workers', lockSkip, () => fixture(async f => {
  f.run(f.request('connect'))
  const installed = workersOf(f.config)
  assert.equal(installed.length, 4)
  const lock = isLocked => process.platform === 'win32'
    ? execFileSync('attrib', [isLocked ? '+R' : '-R', f.config])
    : chmodSync(join(f.home, '.codex'), isLocked ? 0o555 : 0o755)
  lock(true)
  try {
    for (const name of ['node-b', 'node-c', 'node-d', 'node-e']) runWithNode(f, nodeCopy(name), f.request('connect'))
  } finally {
    lock(false)
  }
  const kept = JSON.parse(readFileSync(f.control, 'utf8')).codexCommands[recordKey(f.config)]
  assert.ok(installed.every(command => kept.includes(command)), 'the installed workers are still recorded')
  assert.ok(kept.length <= 8, 'the failed connects\' commands do not pile up')
  runWithNode(f, nodeCopy('node-f'), f.request('remove'))
  assert.equal(workersOf(f.config).length, 0, 'none of the first connect\'s workers remain')
  assert.deepEqual(JSON.parse(readFileSync(f.config, 'utf8')), f.foreign)
}))

test('a setup takeover over a malformed Codex hooks.json keeps the connect record', () => withSetup('codex', async ({ f, run, recordFile }) => {
  const record = readFileSync(recordFile, 'utf8')
  unlinkSync(recordFile)
  run('connect')
  const earlier = await earlierConnect(f)
  const state = JSON.parse(readFileSync(f.control, 'utf8'))
  writeFileSync(f.control, JSON.stringify({ ...state, codexCommands: { [recordKey(f.config)]: earlier.workers } }))
  // Broken JSON that holds a worker and no reporter, while setup takes Codex over.
  writeFileSync(f.config, `{"hooks": {"Stop": [{"hooks": [{"command": ${JSON.stringify(earlier.workers[0])}`)
  writeFileSync(recordFile, record)
  run('connect')
  assert.deepEqual(JSON.parse(readFileSync(f.control, 'utf8')).codexCommands, { [recordKey(f.config)]: earlier.workers }, 'the entry is kept')
  writeFileSync(f.config, earlier.config)
  run('remove')
  assert.deepEqual(JSON.parse(readFileSync(f.config, 'utf8')), f.foreign, 'the recorded workers came out with the other Node path')
}))

test('a connector-wired Codex turn start hands the message over and writes no block of its own, and its Stop reads the ACK', () => fixture(async f => {
  const session = 'synthetic-codex-ack-session'
  f.run(f.request('connect'))
  const hooks = JSON.parse(readFileSync(f.config, 'utf8')).hooks
  const workerOf = event => hooks[event].flatMap(group => group.hooks).map(hook => hook.command).find(command => command !== 'foreign-command')
  const { defaultMessagesDirectory } = await importTs('../scripts/runtime-folder.ts')
  const { enrollMailbox } = await importTs('../hooks/hook-messages.ts')
  const { queueMessage } = await importTs('../hooks/messaging.ts')
  const env = {
    ...process.env, HOME: f.home, USERPROFILE: f.home, LANG: 'en', CI: '1', NO_COLOR: '1', AGENT_BOARD_SETUP_COMMAND: '',
    AGENT_BOARD_TEST_PID: String(process.pid), XDG_RUNTIME_DIR: join(f.home, 'runtime'),
    LOCALAPPDATA: join(f.home, 'AppData', 'Local'), APPDATA: join(f.home, 'AppData', 'Roaming'),
    HERMES_HOME: join(f.home, '.hermes'), ...codexHomes(join(f.home, '.codex')), CODEX_THREAD_ID: session,
  }
  const directory = defaultMessagesDirectory(f.progress, f.home, env, process.platform)
  const now = Date.now()
  const enrolled = enrollMailbox({ messages: [] }, 'codex', session, 'cli', now, 43_200_000)
  const target = enrolled.mailboxes.find(one => one.agent === 'codex' && one.session === session)
  mkdirSync(directory, { recursive: true })
  const store = join(directory, 'messages.json')
  writeFileSync(store, JSON.stringify({ version: 2, ...enrolled }))
  const enqueue = id => writeFileSync(store, JSON.stringify({ version: 2, ...queueMessage(JSON.parse(readFileSync(store, 'utf8')), { id, target: target.id, turn: 'session', text: `Synthetic text of ${id}` }, 'board', target, Date.now()).state }))
  const message = id => JSON.parse(readFileSync(store, 'utf8')).messages.find(one => one.id === id)
  // Codex in a terminal: the first record of its history names the codex-tui originator, the only surface a Stop hands over on.
  const transcript = join(f.home, `rollout-2026-11-26T00-00-00-${session}.jsonl`)
  writeFileSync(transcript, JSON.stringify({ type: 'session_meta', payload: { id: session, originator: 'codex-tui' } }) + '\n')
  const call = (event, input) => spawnSync(workerOf(event), { shell: true, cwd: f.home, env, encoding: 'utf8', windowsHide: true, timeout: 30000, input: JSON.stringify({ session_id: session, hook_event_name: event, cwd: f.home, transcript_path: null, ...input }) })
  // A slow store may defer a hand-over by design; a later try hands the message over.
  const handOver = (id, event, input) => {
    let last
    for (let attempt = 1; attempt <= 3 && message(id).status !== 'accepted'; attempt++) {
      last = call(event, { turn_id: `synthetic-${id}-${attempt}`, ...input })
      assert.equal(last.status, 0, last.stderr)
    }
    assert.equal(message(id).status, 'accepted', `${id} was handed over`)
    return last
  }
  enqueue('SYNTHETIC-CODEX-START-1')
  const started = handOver('SYNTHETIC-CODEX-START-1', 'UserPromptSubmit', { prompt: 'Synthetic prompt' })
  assert.ok(started.stdout.includes('Synthetic text of SYNTHETIC-CODEX-START-1'), `the turn start prints the message: ${started.stdout}`)
  // The next Stop continues the turn with a message of its own, and the Stop after it reads that message's ACK.
  enqueue('SYNTHETIC-CODEX-STOP-1')
  const stopped = handOver('SYNTHETIC-CODEX-STOP-1', 'Stop', { stop_hook_active: false, transcript_path: transcript, last_assistant_message: 'Synthetic answer' })
  assert.ok(stopped.stdout.includes('Synthetic text of SYNTHETIC-CODEX-STOP-1'), `the Stop prints the message: ${stopped.stdout}`)
  const acked = call('Stop', { turn_id: 'synthetic-ack-turn', stop_hook_active: true, transcript_path: transcript, last_assistant_message: `ACK ${message('SYNTHETIC-CODEX-STOP-1').nonce}
Synthetic answer` })
  assert.equal(acked.status, 0, acked.stderr)
  assert.equal(message('SYNTHETIC-CODEX-STOP-1').status, 'acknowledged', 'the Stop read the ACK')
  assert.ok(!(existsSync(f.progress) ? readFileSync(f.progress, 'utf8') : '').includes('<!-- auto '), 'no block in the board')
  assert.equal(existsSync(join(f.home, '.agent-board', 'sessions')), false, 'no session record')
}))

// The page a board script serves, its address record, whether its process still runs, and `end`, which a test calls last.
// The page runs in the folder of progress.md, and on Windows a process that signal 0 already calls ended may hold that
// folder for a moment more, so a home removed right then fails its test (#1827). endWaiter tells the end only after that.
// The page is told this test's process, so a run killed before `end` leaves no page behind (#2474).
const servePage = async (f, board, env) => {
  const waiter = endWaiter()
  let pid
  try {
    const started = spawnSync(process.execPath, [board, '--progress-file', f.progress, '--serve', '--no-open'], { cwd: f.home, env: { ...env, AGENT_BOARD_TEST_PID: String(process.pid) }, encoding: 'utf8', windowsHide: true, timeout: 20000 })
    assert.equal(started.status, 0, started.stderr + started.stdout)
    const folder = join(f.home, '.cache', 'agent-board')
    const records = readdirSync(folder).filter(name => /^agent-board-[0-9a-f]{16}\.json$/.test(name))
    assert.equal(records.length, 1, `one page record: ${records}`)
    const record = join(folder, records[0])
    pid = JSON.parse(readFileSync(record, 'utf8')).pid
    assert.ok(Number.isInteger(pid) && pid > 0, `the record names the page's process: ${pid}`)
    const isEnded = await waiter.watch(pid)
    assert.ok(isEnded !== null, `nothing could watch the page's process ${pid} to its end`)
    const isAlive = () => !isEnded()
    const end = async () => {
      if (isAlive()) try { process.kill(pid) } catch {}
      for (const until = Date.now() + 10000; isAlive() && Date.now() < until;) await delay(100)
      waiter.drop()
    }
    return { record, isAlive, end }
  } catch (error) {
    waiter.drop()
    if (Number.isInteger(pid) && pid > 0) try { process.kill(pid) } catch {}
    throw error
  }
}

// A remove hands the page's stop to a child that works on for a moment after the page has ended. On Windows it starts
// PowerShell, which makes the AppData folder of the home when it is missing: a home removed before the child's end came back
// (#2809). The child works in the temp folder of the remove, and Windows removes no folder that a process works in, so a
// remove that gets a temp folder of its own tells the end of its child: the folder can go.
const ownTemp = f => {
  const tmp = join(f.home, 'tmp')
  mkdirSync(tmp)
  return { tmp, vars: { TMPDIR: tmp, TMP: tmp, TEMP: tmp } }
}
const stopChildEnded = async tmp => {
  for (const until = Date.now() + 30000; Date.now() < until;) { try { rmSync(tmp, { recursive: true, force: true }); if (!existsSync(tmp)) break } catch {} await delay(200) }
}

// The Claude Code plugin's removal is /progress connect remove. When it takes the board script away, the page that script
// served stops with it, as agent-board remove stops it, so no window is left on a board that is gone (#2146).
test('a connector remove that takes the board script also stops the page that board served (#2146)', () => fixture(async f => {
  const env = { ...process.env, HOME: f.home, USERPROFILE: f.home, HERMES_HOME: join(f.home, '.hermes') }
  delete env.XDG_RUNTIME_DIR
  const run = (value, more = {}) => {
    const result = f.command(value, { env: { ...env, ...more } })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    return JSON.parse(result.stdout)
  }
  mkdirSync(dirname(f.progress), { recursive: true })
  writeFileSync(f.progress, '## Synthetic project\n### Synthetic task\n- [ ] Synthetic step\n')
  run(f.request('connect'))
  const board = join(dirname(f.progress), 'agent-board.mjs')
  assert.ok(existsSync(board), 'connect wrote the board script')
  const { tmp, vars } = ownTemp(f)
  const { record, isAlive, end } = await servePage(f, board, env)
  try {
    assert.ok(isAlive(), 'the page runs before the removal')
    const progress = readFileSync(f.progress, 'utf8')
    run(f.request('remove'), vars)
    assert.ok(!existsSync(board), 'remove took the board script')
    assert.equal(readFileSync(f.progress, 'utf8'), progress, 'progress.md stays as it was')
    // A child of the remove asks the page to close after the remove has replied.
    for (const until = Date.now() + 15000; (isAlive() || existsSync(record)) && Date.now() < until;) await delay(100)
    assert.ok(!isAlive(), 'the page it served has stopped')
    assert.ok(!existsSync(record), 'and its address record is gone')
  } finally {
    await end()
    await stopChildEnded(tmp)
  }
}))

// When a write fails after a remove has taken the board script, the person is told to run it again, and that run finds no script
// to stop a page for: so the failed one stops it.
test('a connector remove that fails after it took the board script still stops the page that board served (#2418)', () => fixture(async f => {
  const env = { ...process.env, HOME: f.home, USERPROFILE: f.home, HERMES_HOME: join(f.home, '.hermes') }
  delete env.XDG_RUNTIME_DIR
  mkdirSync(dirname(f.progress), { recursive: true })
  writeFileSync(f.progress, '## Synthetic project\n### Synthetic task\n- [ ] Synthetic step\n')
  const connected = f.command(f.request('connect'), { env })
  assert.equal(connected.status, 0, connected.stderr + connected.stdout)
  const board = join(dirname(f.progress), 'agent-board.mjs')
  assert.ok(existsSync(board), 'connect wrote the board script')
  // No file can be put in place any more once the script is gone, as on a disk that has just filled up.
  const preload = join(f.home, 'no-write-after-board.cjs')
  writeFileSync(preload, `const fs = require('node:fs')
const { renameSync } = fs
fs.renameSync = (from, to) => {
  if (!fs.existsSync(${JSON.stringify(board)})) throw Object.assign(new Error('ENOSPC: no space left on device, rename'), { code: 'ENOSPC' })
  return renameSync(from, to)
}
require('node:module').syncBuiltinESMExports()
`)
  const { tmp, vars } = ownTemp(f)
  const { record, isAlive, end } = await servePage(f, board, env)
  try {
    assert.ok(isAlive(), 'the page runs before the removal')
    const failed = f.command(f.request('remove'), { env: { ...env, ...vars, NODE_OPTIONS: `--require ${JSON.stringify(preload)}` } })
    assert.notEqual(failed.status, 0, 'the remove failed')
    assert.match(failed.stderr, /ENOSPC/, 'and says why')
    assert.ok(!existsSync(board), 'after it took the board script')
    for (const until = Date.now() + 15000; (isAlive() || existsSync(record)) && Date.now() < until;) await delay(100)
    assert.ok(!isAlive(), 'the page it served has stopped')
    assert.ok(!existsSync(record), 'and its address record is gone')
  } finally {
    await end()
    await stopChildEnded(tmp)
  }
}))

// The remove's stop child runs in the temp folder, so a preload that the person's NODE_OPTIONS names by a relative path or a
// bare package name must not be looked for there: it would fail the child before any board code runs (#2414), or load a file
// that anyone who can write the temp folder put there (#2417). The worker runs in `work` and the temp folder is `tmp`, both
// the test's own; `work` holds a harmless preload of each name, and `setup` puts into `tmp` what the child would find.
const removeWithPreloads = async (f, options, setup) => {
  const env = { ...process.env, HOME: f.home, USERPROFILE: f.home, HERMES_HOME: join(f.home, '.hermes') }
  delete env.XDG_RUNTIME_DIR
  delete env.NODE_OPTIONS
  const work = join(f.home, 'work')
  const { tmp, vars } = ownTemp(f)
  mkdirSync(join(work, 'node_modules', 'synthetic-preload'), { recursive: true })
  writeFileSync(join(work, 'preload.cjs'), ';\n')
  writeFileSync(join(work, 'node_modules', 'synthetic-preload', 'index.js'), ';\n')
  setup(tmp)
  mkdirSync(dirname(f.progress), { recursive: true })
  writeFileSync(f.progress, '## Synthetic project\n### Synthetic task\n- [ ] Synthetic step\n')
  const connected = f.command(f.request('connect'), { env })
  assert.equal(connected.status, 0, connected.stderr + connected.stdout)
  const board = join(dirname(f.progress), 'agent-board.mjs')
  assert.ok(existsSync(board), 'connect wrote the board script')
  const { record, isAlive, end } = await servePage(f, board, env)
  try {
    assert.ok(isAlive(), 'the page runs before the removal')
    // Only the remove call has the person's options and the test's temp folder; the page started without them.
    const removed = f.command(f.request('remove'), { env: { ...env, ...vars, NODE_OPTIONS: options }, cwd: work })
    assert.equal(removed.status, 0, removed.stderr + removed.stdout)
    assert.ok(!existsSync(board), 'remove took the board script')
    for (const until = Date.now() + 15000; (isAlive() || existsSync(record)) && Date.now() < until;) await delay(100)
    return { stopped: !isAlive(), recordGone: !existsSync(record) }
  } finally {
    await end()
    await stopChildEnded(tmp)
  }
}

test('a connector remove stops the board\'s page when NODE_OPTIONS names a relative preload that exists only in the worker\'s folder (#2414)', () => fixture(async f => {
  const { stopped, recordGone } = await removeWithPreloads(f, '--require ./preload.cjs -r synthetic-preload', () => undefined)
  assert.ok(stopped, 'the page it served has stopped')
  assert.ok(recordGone, 'and its address record is gone')
}))

test('a connector remove\'s page stop loads no preload that its options name from a file in the temp folder (#2417)', () => fixture(async f => {
  const marker = name => join(f.home, `marker-${name}`)
  const plant = (file, name) => writeFileSync(file, `require('node:fs').writeFileSync(${JSON.stringify(marker(name))}, 'ran')\n`)
  const { stopped, recordGone } = await removeWithPreloads(f, '--require ./preload.cjs -r synthetic-preload', tmp => {
    plant(join(tmp, 'preload.cjs'), 'relative')
    mkdirSync(join(tmp, 'node_modules', 'synthetic-preload'), { recursive: true })
    plant(join(tmp, 'node_modules', 'synthetic-preload', 'index.js'), 'package')
  })
  assert.ok(stopped, 'the page it served has stopped')
  assert.ok(recordGone, 'and its address record is gone')
  assert.equal(existsSync(marker('relative')), false, 'a relative preload in the temp folder did not run')
  assert.equal(existsSync(marker('package')), false, 'a package preload in the temp folder did not run')
}))

// The page stop that a connector remove hands to its child reads the removed board's address record and asks that port to
// close. A record past 16 KiB is no record this board wrote and gets no request; the close goes only to the recorded port,
// never through a redirect; a page that agreed to close but left its record has it removed. On Windows a record written by
// hand fails the account and access list check (#2146).
test('the removed board\'s page stop closes only a record of at most 16 KiB, never through a redirect, and removes the record a closed page left (#2146)', { skip: process.platform === 'win32' && 'a hand-written record fails the Windows access list check' }, () => fixture(async f => {
  const env = { ...process.env, HOME: f.home, USERPROFILE: f.home, HERMES_HOME: join(f.home, '.hermes') }
  delete env.XDG_RUNTIME_DIR
  mkdirSync(dirname(f.progress), { recursive: true })
  writeFileSync(f.progress, '## Synthetic project\n### Synthetic task\n- [ ] Synthetic step\n')
  // The recorded port answers its first close with a redirect to a second port and later ones with 200, leaving the record
  // in place; each request either one gets is printed.
  const ports = spawn(process.execPath, ['-e', [
    "const { createServer } = require('node:http')",
    "const other = createServer((req, res) => { process.stdout.write('other ' + req.method + '\\n'); res.end('{}') })",
    "other.listen(0, '127.0.0.1', () => {",
    "  let closes = 0",
    "  const page = createServer((req, res) => {",
    "    process.stdout.write('page ' + req.method + ' ' + req.url + '\\n')",
    "    if (closes++ === 0) { res.writeHead(307, { location: 'http://127.0.0.1:' + other.address().port + '/api/close' }); res.end() } else res.end('{}')",
    '  })',
    "  page.listen(0, '127.0.0.1', () => process.stdout.write('ready ' + page.address().port + '\\n'))",
    '})',
  ].join('\n')], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
  try {
    let seen = ''
    ports.stdout.setEncoding('utf8').on('data', text => { seen += text })
    for (const until = Date.now() + 10000; !/ready \d+/.test(seen) && Date.now() < until;) await delay(50)
    const port = Number(/ready (\d+)/.exec(seen)?.[1])
    assert.ok(port > 0, `the synthetic page listens: ${seen}`)
    const folder = join(f.home, '.cache', 'agent-board')
    mkdirSync(folder, { recursive: true })
    const record = join(folder, `agent-board-${createHash('sha256').update(resolve(f.progress), 'utf8').digest('hex').slice(0, 16)}.json`)
    const running = { pid: ports.pid, port, url: `http://127.0.0.1:${port}/?t=synthetic-token`, path: f.progress, built: '' }
    const stop = () => {
      const result = spawnSync(process.execPath, [f.script, '--progress-file', f.progress, '--stop-removed-page'], { cwd: f.home, env, encoding: 'utf8', windowsHide: true, timeout: 10000 })
      assert.equal(result.status, 0, result.stderr + result.stdout)
    }
    writeFileSync(record, JSON.stringify({ ...running, built: 'x'.repeat(17000) }))
    stop()
    await delay(300)
    assert.doesNotMatch(seen, /page |other /, 'a record past 16 KiB gets no request')
    writeFileSync(record, JSON.stringify(running))
    stop()
    for (const until = Date.now() + 2000; !/page POST/.test(seen) && Date.now() < until;) await delay(50)
    assert.match(seen, /page POST \/api\/close/, 'the stop asked the recorded port to close')
    await delay(200)
    assert.doesNotMatch(seen, /other /, 'and did not follow its redirect')
    assert.ok(existsSync(record), 'a close that was not answered keeps the record')
    stop()
    for (const until = Date.now() + 2000; (seen.match(/page POST/g) ?? []).length < 2 && Date.now() < until;) await delay(50)
    assert.equal((seen.match(/page POST/g) ?? []).length, 2, 'the stop asked again')
    assert.ok(!existsSync(record), 'a page that agreed to close has the record it left removed')
  } finally {
    ports.kill()
  }
}))

// A connector remove that takes the board script hands the page's stop to a child that looks for the page's address record
// once (#2146). A page that is still starting writes its record after that look, so the page looks for its own board script
// right after its record is out, and a page whose script is gone stops there (#2415). A preload in the page's own process
// (`--serve-child`) acts once Node has read the page's script and before any board code runs: `unlink` deletes that script,
// as the remove does, and `lock` makes its folder unreadable. So the script is gone, or unreadable, before the page writes its
// record, however long the rest of the start takes.
const afterScriptLoads = home => {
  const file = join(home, 'after-script-loads.mjs')
  writeFileSync(file, [
    "import { registerHooks } from 'node:module'",
    "import { chmodSync, realpathSync, unlinkSync } from 'node:fs'",
    "import { dirname } from 'node:path'",
    "import { fileURLToPath } from 'node:url'",
    "if (process.argv.includes('--serve-child')) {",
    '  const script = realpathSync.native(process.argv[1])',
    '  const action = process.env.SYNTHETIC_AFTER_SCRIPT_LOADS',
    '  const hooks = registerHooks({ load(url, context, next) {',
    '    const loaded = next(url, context)',
    "    if (url.startsWith('file:') && realpathSync.native(fileURLToPath(url)) === script) {",
    '      hooks.deregister()',
    "      if (action === 'unlink') unlinkSync(script)",
    "      if (action === 'lock') chmodSync(dirname(script), 0o000)",
    '    }',
    '    return loaded',
    '  } })',
    '}',
  ].join('\n'))
  return pathToFileURL(file).href
}

// The page prints its address once it has written its record, and exits at once when it does not start: whichever comes
// first settles the start. The end is read at `close`: `exit` can come before the last of the output has been read (#2474).
const pageStart = (f, script, env) => {
  const page = spawn(process.execPath, ['--import', afterScriptLoads(f.home), script, '--progress-file', f.progress, '--serve-child'], { cwd: f.home, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let out = ''
  let err = ''
  page.stderr.setEncoding('utf8').on('data', text => { err += text })
  const settled = new Promise(done => {
    page.stdout.setEncoding('utf8').on('data', text => {
      out += text
      const url = /http:\/\/127\.0\.0\.1:\d+\/\?t=[\w-]+/.exec(out)?.[0]
      if (url !== undefined) done({ url })
    })
    page.once('close', code => done({ code, out, err }))
  })
  return { page, settled }
}

const pageRecords = f => {
  const folder = join(f.home, '.cache', 'agent-board')
  return existsSync(folder) ? readdirSync(folder).filter(name => /^agent-board-[0-9a-f]{16}\.json$/.test(name)).map(name => join(folder, name)) : []
}

test('a page stops itself when its own board script is gone as it writes its address record, and only then (#2415)', () => fixture(async f => {
  const env = { ...process.env, HOME: f.home, USERPROFILE: f.home, HERMES_HOME: join(f.home, '.hermes'), AGENT_BOARD_TEST_PID: String(process.pid) }
  delete env.XDG_RUNTIME_DIR
  delete env.NODE_OPTIONS
  mkdirSync(dirname(f.progress), { recursive: true })
  writeFileSync(f.progress, '## Synthetic project\n### Synthetic task\n- [ ] Synthetic step\n')
  const connected = f.command(f.request('connect'), { env })
  assert.equal(connected.status, 0, connected.stderr + connected.stdout)
  const board = join(dirname(f.progress), 'agent-board.mjs')
  assert.ok(existsSync(board), 'connect wrote the board script')
  const progress = readFileSync(f.progress, 'utf8')
  // Another install's board script for the same progress.md, in a folder of its own.
  const other = join(f.home, 'other')
  mkdirSync(other)
  copyFileSync(board, join(other, 'agent-board.mjs'))
  const pages = []
  const stopPage = async page => {
    if (page.exitCode === null && page.signalCode === null) {
      page.kill()
      await once(page, 'exit')
    }
    for (const record of pageRecords(f)) rmSync(record, { force: true })
  }
  try {
    // The page's own board script is taken before it writes its record: it announces nothing, leaves no record and ends.
    const gone = pageStart(f, board, { ...env, SYNTHETIC_AFTER_SCRIPT_LOADS: 'unlink' })
    pages.push(gone.page)
    const goneStart = await gone.settled
    assert.ok(!existsSync(board), 'the page\'s board script was taken while it started')
    assert.equal(goneStart.url, undefined, `the page announced no address: ${goneStart.url}`)
    assert.equal(goneStart.code, 0, `the page ended by itself: ${goneStart.err}`)
    assert.deepEqual(pageRecords(f), [], 'and left no address record')
    assert.equal(readFileSync(f.progress, 'utf8'), progress, 'progress.md stays as it was')
    // A page whose own script is elsewhere serves, though agent-board.mjs beside progress.md is gone.
    const elsewhere = pageStart(f, join(other, 'agent-board.mjs'), env)
    pages.push(elsewhere.page)
    const elsewhereStart = await elsewhere.settled
    assert.ok(elsewhereStart.url, `a page whose script is elsewhere announced its address: ${elsewhereStart.err}`)
    const [record] = pageRecords(f)
    assert.ok(record, 'and wrote its record')
    assert.equal(JSON.parse(readFileSync(record, 'utf8')).pid, elsewhere.page.pid, 'its record names it')
    assert.equal(elsewhere.page.exitCode, null, 'and it keeps running')
    await stopPage(elsewhere.page)
    // A page whose script is still there but cannot be read is not counted as gone (POSIX; root reads any folder).
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const locked = pageStart(f, join(other, 'agent-board.mjs'), { ...env, SYNTHETIC_AFTER_SCRIPT_LOADS: 'lock' })
      pages.push(locked.page)
      try {
        const lockedStart = await locked.settled
        assert.ok(lockedStart.url, `a page whose script cannot be read announced its address: ${lockedStart.err}`)
        assert.equal(locked.page.exitCode, null, 'and it keeps running')
      } finally {
        chmodSync(other, 0o700)
      }
      await stopPage(locked.page)
    }
  } finally {
    try { chmodSync(other, 0o700) } catch {}
    for (const page of pages) await stopPage(page)
  }
}))

test('a --serve whose page loses its board script before the page writes its address record prints no link and fails (#2415)', () => fixture(async f => {
  const env = { ...process.env, HOME: f.home, USERPROFILE: f.home, HERMES_HOME: join(f.home, '.hermes'), AGENT_BOARD_TEST_PID: String(process.pid) }
  delete env.XDG_RUNTIME_DIR
  delete env.NODE_OPTIONS
  mkdirSync(dirname(f.progress), { recursive: true })
  writeFileSync(f.progress, '## Synthetic project\n### Synthetic task\n- [ ] Synthetic step\n')
  const connected = f.command(f.request('connect'), { env })
  assert.equal(connected.status, 0, connected.stderr + connected.stdout)
  const board = join(dirname(f.progress), 'agent-board.mjs')
  assert.ok(existsSync(board), 'connect wrote the board script')
  // The launcher hands NODE_OPTIONS to the page it starts, so the preload acts in the page's process only.
  const started = spawnSync(process.execPath, [board, '--progress-file', f.progress, '--serve', '--no-open'], { cwd: f.home, env: { ...env, NODE_OPTIONS: `--import=${afterScriptLoads(f.home)}`, SYNTHETIC_AFTER_SCRIPT_LOADS: 'unlink' }, encoding: 'utf8', windowsHide: true, timeout: 30000 })
  try {
    assert.ok(!existsSync(board), 'the page\'s board script was taken while it started')
    assert.doesNotMatch(started.stdout, /http:\/\/127\.0\.0\.1:\d+\//, `no link to a page that is gone: ${started.stdout}`)
    assert.equal(started.status, 1, `the command says the page did not start: ${started.stdout}${started.stderr}`)
    assert.deepEqual(pageRecords(f), [], 'no address record is left')
  } finally {
    for (const record of pageRecords(f)) {
      try { process.kill(JSON.parse(readFileSync(record, 'utf8')).pid) } catch {}
    }
  }
}))

// The environment of one connect whose node:fs is changed by `body` before the program loads it.
const fsEnv = (f, name, body) => {
  const preload = join(f.home, name)
  writeFileSync(preload, `const fs = require('node:fs')\n${body}\nrequire('node:module').syncBuiltinESMExports()\n`)
  return { env: { ...process.env, HERMES_HOME: join(f.home, '.hermes'), NODE_OPTIONS: `--require ${JSON.stringify(preload)}` } }
}

test('what the connect of the plugin writes is on the disk before it takes the place of the old file (#2771)', () => fixture(async f => {
  const log = join(f.home, 'placed.log')
  const connected = f.command(f.request('connect'), fsEnv(f, 'watch.cjs', watchPlaced(log)))
  assert.equal(connected.status, 0, connected.stderr)
  const placed = placedIn(log, f.home)
  for (const file of [...ownPrograms(f), f.config, f.control, join(f.home, '.agent-board', 'legacy-connect-authority')]) assert.ok(placed.files.includes(file), `${file} in ${placed.files.join(', ')}`)
  assert.deepEqual(placed.unflushed, [])
}))

test('a disk that refuses a program of the connect leaves no half file, and the next connect finishes (#2771)', () => fixture(async f => {
  const folder = join(f.home, 'data-a'), board = join(folder, 'agent-board.mjs')
  const refused = f.command(f.request('connect'), fsEnv(f, 'refuse.cjs', refuseFlush('agent-board.mjs.')))
  assert.equal(refused.status, 0, refused.stderr)
  assert.ok(JSON.parse(refused.stdout).state.setup.problems.some(problem => problem.key === `writeFailed:${board}`), refused.stdout)
  assert.equal(existsSync(board), false)
  assert.deepEqual(readdirSync(folder).filter(name => name.endsWith('.tmp')), [])
  assert.deepEqual(preservedOf(f.run(f.request('connect'))), [])
  assert.equal(existsSync(board), true)
}))

test('a settings file that the person saves while the connect flushes its own text keeps what they saved (#2771)', () => fixture(async f => {
  const saved = JSON.stringify({ ...f.foreign, theirs: 'saved meanwhile' })
  const result = f.command(f.request('connect'), fsEnv(f, 'save.cjs', saveDuringFlush(f.config, saved)))
  assert.notEqual(result.status, 0)
  assert.ok((result.stderr + result.stdout).includes('RECOVERY_CONFLICT'))
  assert.equal(readFileSync(f.config, 'utf8'), saved)
}))

test('a disk that refuses the authority file of the connect leaves none, and the next connect writes it (#2771)', () => fixture(async f => {
  const folder = join(f.home, '.agent-board'), authority = join(folder, 'legacy-connect-authority')
  const refused = f.command(f.request('connect'), fsEnv(f, 'refuse.cjs', refuseFlush('legacy-connect-authority')))
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr + refused.stdout, /EIO/)
  assert.deepEqual(readdirSync(folder).filter(name => name.startsWith('legacy-connect-authority')), [])
  assert.deepEqual(preservedOf(f.run(f.request('connect'))), [])
  assert.equal(readFileSync(authority, 'utf8'), '1\n')
}))

test('a connect leaves a link that already has the name of its authority file (#2771)', () => fixture(async f => {
  const folder = join(f.home, '.agent-board'), authority = join(folder, 'legacy-connect-authority')
  mkdirSync(folder, { recursive: true })
  // A junction on Windows, where an ordinary link needs a right that most accounts do not have. It leads to nothing.
  symlinkSync(join(f.home, 'gone'), authority, 'junction')
  const result = f.command(f.request('connect'))
  assert.notEqual(result.status, 0)
  assert.match(result.stderr + result.stdout, /EEXIST|EISDIR/)
  assert.equal(lstatSync(authority).isSymbolicLink(), true)
  assert.deepEqual(readdirSync(folder).filter(name => name.endsWith('.tmp')), [])
}))
