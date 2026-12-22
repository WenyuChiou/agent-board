import { codexHomes } from './codex-env.mjs'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { removeTree } from './remove-tree.mjs'
import { setupPrograms } from './setup-programs.mjs'

const installer = fileURLToPath(new URL('../../scripts/setup-agent.mjs', import.meta.url))
const launcher = fileURLToPath(new URL('../../bin/agent-board.mjs', import.meta.url))
const source = readFileSync(installer, 'utf8')
const start = source.indexOf('const summaries = ') + 'const summaries = '.length
export const bootstrap = JSON.parse(source.slice(start, source.indexOf('\nconst summary = ', start)))
export const locales = ['en', 'zh-TW', 'zh-CN']

// One synthetic world: every home and config folder inside a new temp folder, and a PATH with only Node and the system.
const world = () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-board-setup-guidance-'))
  const env = { ...process.env }
  for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'OPENCODE_CONFIG_DIR', 'HERMES_HOME', 'GROK_HOME', 'OPENCLAW_STATE_DIR', 'DSH_HOME', 'TMP', 'TEMP', 'TMPDIR']) {
    env[name] = join(root, name)
    mkdirSync(env[name], { recursive: true, mode: 0o700 })
  }
  Object.assign(env, codexHomes(env.CODEX_HOME))
  env.CLAUDE_PROGRESS_FILE = join(root, 'progress.md')
  env.AGENT_BOARD_SETUP_COMMAND = ''
  for (const name of ['CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'AGENT_BOARD_AGENT', 'AGENT_BOARD_SESSION_ID', 'AGENT_BOARD_SETUP_TTY', 'AGENT_BOARD_TEST_CODEX_FAIL', 'AGENT_BOARD_TEST_CLAUDE_FAIL']) delete env[name]
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key]
  env.PATH = [dirname(process.execPath), ...(process.platform === 'win32' ? [join(process.env.SystemRoot || 'C:\\Windows', 'System32'), process.env.SystemRoot || 'C:\\Windows'] : ['/usr/bin', '/bin'])].join(delimiter)
  const argsOf = (file, prefix, args) => [file, ...prefix, '--home', env.HOME, '--data-dir', join(root, 'data'), '--progress-file', env.CLAUDE_PROGRESS_FILE, ...args]
  return { root, env, argsOf }
}

// A child the setup started can still hold the folder for a moment on Windows, so the
// folder is removed with removeTree, which retries EPERM and EBUSY (#1766).
export const fixture = (run, { removeFolder = rmSync } = {}) => {
  const { root, env, argsOf } = world()
  const invoke = (file, prefix, args, input) => spawnSync(process.execPath, argsOf(file, prefix, args), { env, input, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
  const runCommand = (file, prefix, args) => {
    const child = invoke(file, prefix, args)
    assert.equal(child.status, 0, 'synthetic setup failed: ' + JSON.stringify({ status: child.status, signal: child.signal, code: child.error?.code }))
    return child.stdout
  }
  const setup = (...args) => runCommand(installer, [], args)
  const launch = (...args) => runCommand(launcher, ['setup'], args)
  try { return run(setup, { launch, env, root, invoke: (args, input = '\n') => invoke(installer, [], args, input) }) } finally { removeTree(root, { remove: removeFolder }) }
}

// A world as a terminal sees it: the profile folder is the home, setup has a terminal, and the synthetic programs are there.
const asTerminal = (f, programs) => {
  f.env.USERPROFILE = f.env.HOME
  f.env.AGENT_BOARD_SETUP_TTY = '1'
  f.env.AGENT_BOARD_TEST_PID = String(process.pid)
  const commands = setupPrograms(f.root, f.env, programs)
  return { ...f, commands }
}
export const terminal = (run, programs) => fixture((setup, f) => run(asTerminal(f, programs)))

// Node with `args`, as spawnSync runs it above (same result fields, input and 30 s limit), without blocking the test, so
// a test can run several worlds side by side (#2402).
export const runNode = (args, { env, input }) => new Promise(resolve => {
  const child = spawn(process.execPath, args, { env, windowsHide: true })
  let stdout = ''
  let stderr = ''
  let error
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const timer = setTimeout(() => { error = Object.assign(new Error('synthetic setup timed out'), { code: 'ETIMEDOUT' }); child.kill() }, 30_000)
  child.on('error', failure => { error = failure })
  child.on('close', (status, signal) => { clearTimeout(timer); resolve({ status, signal, stdout, stderr, error }) })
  child.stdin.on('error', () => {})
  child.stdin.end(input)
})
// fixture and terminal for worlds that run side by side: setup and invoke return promises.
export const fixtureAsync = async (run, { removeFolder = rmSync } = {}) => {
  const { root, env, argsOf } = world()
  const invoke = (file, prefix, args, input) => runNode(argsOf(file, prefix, args), { env, input })
  const runCommand = async (file, prefix, args) => {
    const child = await invoke(file, prefix, args)
    assert.equal(child.status, 0, 'synthetic setup failed: ' + JSON.stringify({ status: child.status, signal: child.signal, code: child.error?.code }))
    return child.stdout
  }
  const setup = (...args) => runCommand(installer, [], args)
  const launch = (...args) => runCommand(launcher, ['setup'], args)
  try { return await run(setup, { launch, env, root, invoke: (args, input = '\n') => invoke(installer, [], args, input) }) } finally { removeTree(root, { remove: removeFolder }) }
}
export const terminalAsync = (run, programs) => fixtureAsync((setup, f) => run(asTerminal(f, programs)))
// Runs setup and answers yes (or `answer`), with `change` (Node code, `fs` in scope) done once as setup reads the answer:
// after its plans and reads, before the answer. `run` is how setup is started, by default with the fixture's progress file.
export const invokeChanging = (f, args, change, run = f.invoke, answer = 'yes\n') => {
  const preload = join(f.root, 'change-on-answer.cjs'), mark = join(f.root, 'changed')
  rmSync(mark, { force: true })
  writeFileSync(preload, `const fs = require('node:fs')\nconst read = fs.readSync\nfs.readSync = (fd, ...rest) => {\n  if (fd === 0 && !fs.existsSync(${JSON.stringify(mark)})) { fs.writeFileSync(${JSON.stringify(mark)}, ''); ${change} }\n  return read(fd, ...rest)\n}\nrequire('node:module').syncBuiltinESMExports()\n`)
  f.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
  let result
  try { result = run(args, answer) } finally { delete f.env.NODE_OPTIONS }
  assert.ok(existsSync(mark), 'setup read the answer')
  return result
}
export const succeeded = result => {
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
}
export const claudeCalls = f => f.commands.calls().filter(call => call.program === 'claude').map(call => call.args)
export const pluginCommands = [['plugin', 'marketplace', 'add', 'WenyuChiou/agent-board'], ['plugin', 'install', 'agent-board@agent-board']]
export const assertTrusted = (f, stdout = '') => {
  const methods = f.commands.calls().filter(call => call.program === 'codex' && call.method)
  const calls = methods.filter(call => call.method === 'config/batchWrite')
  assert.equal(calls.length, 1, `Codex requests: ${methods.map(call => call.method).join(', ') || '(none)'}\n${stdout}`)
  assert.equal(calls[0].params.edits[0].keyPath, 'hooks.state')
  assert.equal(Object.keys(calls[0].params.edits[0].value).length, 7)
  assert.equal((readFileSync(join(f.env.CODEX_HOME, 'config.toml'), 'utf8').match(/trusted_hash/g) ?? []).length, 7)
  const approvals = JSON.parse(readFileSync(join(f.env.HERMES_HOME, 'shell-hooks-allowlist.json'), 'utf8')).approvals
  const owned = JSON.parse(readFileSync(join(f.root, 'data', 'install-hermes.json'), 'utf8')).groups.hooks
  assert.deepEqual(approvals.map(({ event, command }) => [event, command]), Object.entries(owned))
}
