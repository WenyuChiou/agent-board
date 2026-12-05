import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { bootstrap, fixture, locales } from './helpers/setup-fixture.mjs'
import { commandIn, runPrinted, syntheticCodex } from './helpers/setup-command-fixture.mjs'

const launcher = fileURLToPath(new URL('../bin/agent-board.mjs', import.meta.url))
const quote = word => `'${word.replaceAll("'", process.platform === 'win32' ? "''" : "'\\''")}'`

test('a copied launcher trust preview selects its explicit install over a board beside progress', () => {
  for (const [index, lang] of locales.entries()) fixture((unused, f) => {
    f.env.PATH = ''
    const custom = join(f.root, 'custom Codex configuration')
    const said = f.launch('--agent', 'codex', '--codex-dir', custom, '--lang', lang, '--apply')
    const installed = readFileSync(join(f.root, 'data', 'agent-board.mjs'), 'utf8')
    const end = installed.indexOf('\n')
    const prelude = JSON.parse(installed.slice('globalThis.AGENT_BOARD = '.length, end))
    // A plugin-style board beside progress has its own root, without this Codex install's records.
    writeFileSync(join(f.root, 'agent-board.mjs'), `globalThis.AGENT_BOARD = ${JSON.stringify({ ...prelude, codexRoot: f.root })}\n${installed.slice(end + 1)}`)
    const line = said.split(/\r?\n/).find(one => one.includes('--codex-trust')) ?? ''
    const prefix = 'npx @wenyuchiou/agent-board'
    const printed = line.slice(line.indexOf(prefix))
    assert.ok(printed.startsWith(prefix))
    const { commands, bin } = syntheticCodex(f, custom)
    const config = join(custom, 'config.toml')
    writeFileSync(config, '# synthetic untrusted profile\n')
    const direct = `${process.platform === 'win32' ? '& ' : ''}${quote(process.execPath)} ${quote(launcher)}`
    const result = runPrinted(printed.replace(prefix, direct).replace(bootstrap[index].codexPath, bin) + ' --json', f)
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    assert.ok(JSON.parse(result.stdout).changes > 0)
    assert.equal(readFileSync(config, 'utf8'), '# synthetic untrusted profile\n')
    assert.equal(commands.calls().some(call => call.method === 'config/batchWrite'), false)
  })
})

test('the launcher forwards an explicit data root once to the selected installed script', () => fixture((unused, f) => {
  const data = join(f.root, 'selected install')
  mkdirSync(data)
  writeFileSync(join(data, 'agent-board.mjs'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)))\n')
  const result = spawnSync(process.execPath, [launcher, '--data-dir', data, '--progress-file', f.env.CLAUDE_PROGRESS_FILE, '--codex-doctor'], { env: f.env, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  const argv = JSON.parse(result.stdout)
  assert.equal(argv.filter(word => word === '--data-dir').length, 1)
  assert.equal(argv[argv.indexOf('--data-dir') + 1], data)
  assert.equal(argv[argv.indexOf('--progress-file') + 1], f.env.CLAUDE_PROGRESS_FILE)
}))

// A person types the option first as often as last (#2306): the launcher runs the same command either way.
test('an option before doctor or setup gives the same result as after it (#2306)', () => fixture((unused, f) => {
  const data = join(f.root, 'chosen data')
  mkdirSync(data)
  // A stand-in board script that prints what the launcher passed it, so a wrong dispatch shows in its output.
  writeFileSync(join(data, 'agent-board.mjs'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)))\n')
  const run = words => {
    const result = spawnSync(process.execPath, [launcher, ...words], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
    assert.ifError(result.error)
    return { status: result.status, stdout: result.stdout.replaceAll(f.root, '<root>'), stderr: result.stderr.replaceAll(f.root, '<root>') }
  }
  const doctorAfter = run(['doctor', '--data-dir', data, '--lang', 'zh-CN'])
  assert.equal(doctorAfter.status, 0, doctorAfter.stderr)
  assert.ok(JSON.parse(doctorAfter.stdout).includes('--doctor'), doctorAfter.stdout)
  assert.deepEqual(run(['--data-dir', data, '--lang', 'zh-CN', 'doctor']), doctorAfter)
  assert.deepEqual(run(['--lang', 'zh-CN', '--data-dir', data, 'doctor']), doctorAfter)
  const setupAfter = run(['setup', '--lang', 'zh-CN', '--agent', 'codex'])
  assert.equal(setupAfter.status, 0, setupAfter.stderr)
  assert.ok(setupAfter.stdout.includes('--apply'), setupAfter.stdout)
  assert.deepEqual(run(['--lang', 'zh-CN', 'setup', '--agent', 'codex']), setupAfter)
}))

test('--lan before doctor, with or without an address, gives the same result as after it (#2306)', () => fixture((unused, f) => {
  const data = join(f.root, 'chosen data')
  mkdirSync(data)
  writeFileSync(join(data, 'agent-board.mjs'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)))\n')
  const run = words => {
    const result = spawnSync(process.execPath, [launcher, '--data-dir', data, ...words], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
    assert.ifError(result.error)
    return { status: result.status, stdout: result.stdout, stderr: result.stderr }
  }
  // As the board reads --lan, a following word is its address only when it is one, so doctor stays the command.
  const bare = run(['doctor', '--lan'])
  assert.ok(JSON.parse(bare.stdout).includes('--doctor'), bare.stdout)
  assert.deepEqual(run(['--lan', 'doctor']), bare)
  const addressed = run(['doctor', '--lan', '0.0.0.0'])
  assert.ok(JSON.parse(addressed.stdout).includes('0.0.0.0'), addressed.stdout)
  assert.deepEqual(run(['--lan', '0.0.0.0', 'doctor']), addressed)
}))

test('a word that is a launcher option\'s value is never read as the command (#2306)', () => fixture((unused, f) => {
  const data = join(f.root, 'doctor')
  mkdirSync(data)
  writeFileSync(join(data, 'agent-board.mjs'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)))\n')
  const run = words => {
    const result = spawnSync(process.execPath, [launcher, ...words], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
    assert.ifError(result.error)
    return { status: result.status, stdout: result.stdout.replaceAll(f.root, '<root>'), stderr: result.stderr.replaceAll(f.root, '<root>') }
  }
  // The folder is named doctor and given relative to the working folder: it stays the --data-dir value.
  const board = run(['--data-dir', 'doctor', '--print'])
  assert.equal(board.status, 0, board.stderr)
  const argv = JSON.parse(board.stdout)
  assert.equal(argv.includes('--doctor'), false, board.stdout)
  assert.ok(argv.includes('--print'), board.stdout)
  // A home folder named doctor: setup runs with it, as it does with the command first.
  assert.deepEqual(run(['--home', 'doctor', 'setup', '--agent', 'codex', '--lang', 'en']), run(['setup', '--home', 'doctor', '--agent', 'codex', '--lang', 'en']))
}))

test('a line with --version or --help, or a command after --, runs as it did before (#2306)', () => fixture((unused, f) => {
  const data = join(f.root, 'chosen data')
  mkdirSync(data)
  writeFileSync(join(data, 'agent-board.mjs'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)))\n')
  const run = words => {
    const result = spawnSync(process.execPath, [launcher, ...words], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
    assert.ifError(result.error)
    return result
  }
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  // --version wins wherever it stands, as before, also after a leading option and the command.
  for (const words of [['--version', 'setup'], ['--version', '--help', 'setup'], ['--home', 'sandbox', 'setup', '--version', '--help']]) {
    const result = run(words)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), `agent-board ${version}`, words.join(' '))
  }
  const help = run(['--lang', 'en', 'setup', '--help'])
  assert.equal(help.status, 0, help.stderr)
  assert.ok(help.stdout.includes('agent-board --help all'), help.stdout)
  // After --, help is the board's word, not the launcher's command.
  const result = run(['--data-dir', data, '--lang', '--', 'help'])
  assert.equal(result.stdout.includes('agent-board --help all'), false, result.stdout)
  assert.ok(JSON.parse(result.stdout).includes('help'), result.stdout)
}))

test('a copied board command after the sidecar setup of a plugin-connected Antigravity runs the board beside progress (#1356)', () => fixture((unused, f) => {
  // The plugin connected Antigravity: its board sits beside progress, and --data-dir only names where setup keeps its records.
  const control = join(realpathSync(f.env.HOME), '.agent-board')
  mkdirSync(control, { recursive: true })
  mkdirSync(join(f.env.HOME, '.gemini', 'antigravity'), { recursive: true })
  const record = { version: 1, revision: 1, disabled: false, owned: {}, notified: [], connectedProgress: f.env.CLAUDE_PROGRESS_FILE, setup: { agents: [{ agent: 'antigravity', label: 'Antigravity', hook: 'configured', board: 'none' }], problems: [], node: process.version } }
  writeFileSync(join(control, 'legacy-connect.json'), JSON.stringify(record))
  writeFileSync(join(f.root, 'agent-board.mjs'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)))\n')
  const said = f.launch('--agent', 'antigravity', '--antigravity-sidecar', '--lang', 'en', '--apply')
  const printed = commandIn(said, bootstrap[0].board)
  const prefix = 'npx @wenyuchiou/agent-board'
  assert.ok(printed.startsWith(prefix), said)
  assert.ok(!printed.includes(join(f.root, 'data')), printed)
  const direct = `${process.platform === 'win32' ? '& ' : ''}${quote(process.execPath)} ${quote(launcher)}`
  const result = runPrinted(printed.replace(prefix, direct), f)
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  const argv = JSON.parse(result.stdout)
  assert.equal(argv.filter(word => word === '--data-dir').length, 1)
  assert.equal(argv[argv.indexOf('--data-dir') + 1], f.root)
}))
