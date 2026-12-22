import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { bootstrap, fixture } from './helpers/setup-fixture.mjs'
import { commandIn, runPrinted } from './helpers/setup-command-fixture.mjs'

const launcher = fileURLToPath(new URL('../bin/agent-board.mjs', import.meta.url))
const quote = word => `'${word.replaceAll("'", process.platform === 'win32' ? "''" : "'\\''")}'`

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

// #2464: setup and host options before setup or remove run the command cleanly, both in an empty home and over an installed board.
test('setup options before setup or remove give the same result as after the command (#2464)', () => fixture((unused, f) => {
  const customCodex = join(f.root, 'custom-codex')
  const run = words => {
    const result = spawnSync(process.execPath, [launcher, ...words], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
    assert.ifError(result.error)
    return { status: result.status, stdout: result.stdout.replaceAll(f.root, '<root>'), stderr: result.stderr.replaceAll(f.root, '<root>') }
  }
  const setupAfter = run(['setup', '--agent', 'codex', '--lang', 'en'])
  assert.equal(setupAfter.status, 0, setupAfter.stderr)
  assert.ok(setupAfter.stdout.includes('--apply'), setupAfter.stdout)
  assert.ok(setupAfter.stdout.includes('Codex:'), setupAfter.stdout)
  assert.deepEqual(run(['--agent', 'codex', 'setup', '--lang', 'en']), setupAfter)

  const customCodexAfter = run(['setup', '--codex-dir', customCodex, '--agent', 'codex', '--lang', 'en'])
  assert.equal(customCodexAfter.status, 0, customCodexAfter.stderr)
  assert.deepEqual(run(['--codex-dir', customCodex, 'setup', '--agent', 'codex', '--lang', 'en']), customCodexAfter)

  // A folder whose name starts with one dash is still --codex-dir's value, as setup reads it, so setup stays the command.
  const dashCodexAfter = run(['setup', '--codex-dir', '-work', '--agent', 'codex', '--lang', 'en'])
  assert.equal(dashCodexAfter.status, 0, dashCodexAfter.stderr)
  assert.ok(dashCodexAfter.stdout.includes('-work'), dashCodexAfter.stdout)
  assert.deepEqual(run(['--codex-dir', '-work', 'setup', '--agent', 'codex', '--lang', 'en']), dashCodexAfter)

  const emptyRemoveCodex = run(['remove', '--agent', 'codex', '--lang', 'en'])
  assert.equal(emptyRemoveCodex.status, 0, emptyRemoveCodex.stderr)
  assert.deepEqual(run(['--agent', 'codex', 'remove', '--lang', 'en']), emptyRemoveCodex)

  const emptyRemoveLang = run(['remove', '--lang', 'en'])
  assert.equal(emptyRemoveLang.status, 0, emptyRemoveLang.stderr)
  assert.deepEqual(run(['--lang', 'en', 'remove']), emptyRemoveLang)

  // With a board already installed in the account home, leading setup options still reach setup or remove rather than opening the board.
  const apply = run(['setup', '--agent', 'codex', '--lang', 'en', '--apply'])
  assert.equal(apply.status, 0, apply.stderr)
  const installedSetup = run(['setup', '--agent', 'codex', '--lang', 'en'])
  assert.equal(installedSetup.status, 0, installedSetup.stderr)
  assert.deepEqual(run(['--agent', 'codex', 'setup', '--lang', 'en']), installedSetup)
  const installedCustomCodex = run(['setup', '--codex-dir', customCodex, '--agent', 'codex', '--lang', 'en'])
  assert.equal(installedCustomCodex.status, 0, installedCustomCodex.stderr)
  assert.deepEqual(run(['--codex-dir', customCodex, 'setup', '--agent', 'codex', '--lang', 'en']), installedCustomCodex)

  const removeLang = run(['remove', '--lang', 'en'])
  assert.equal(removeLang.status, 0, removeLang.stderr)
  assert.deepEqual(run(['--lang', 'en', 'remove']), removeLang)

  const removeAgent = run(['remove', '--agent', 'codex', '--lang', 'en'])
  assert.equal(removeAgent.status, 0, removeAgent.stderr)
  assert.deepEqual(run(['--agent', 'codex', 'remove', '--lang', 'en']), removeAgent)
}))

test('a setup option value or --apply never moves setup or remove (#2464)', () => fixture((unused, f) => {
  const data = join(f.root, 'chosen data')
  mkdirSync(data)
  writeFileSync(join(data, 'agent-board.mjs'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)))\n')
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const run = words => {
    const result = spawnSync(process.execPath, [launcher, ...words], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
    assert.ifError(result.error)
    return result
  }
  // Option values named setup or remove stay option values for the board rather than running setup or remove.
  for (const [option, value] of [['--agent', 'setup'], ['--codex-dir', 'remove'], ['--codex-bin', 'setup']]) {
    const result = run(['--data-dir', data, option, value, '--print'])
    assert.equal(result.status, 0, result.stderr)
    const argv = JSON.parse(result.stdout)
    assert.equal(argv[0], option)
    assert.equal(argv[1], value)
    assert.ok(argv.includes('--print'), result.stdout)
  }
  // --apply stops the search, so setup or remove after --apply is not moved.
  for (const words of [['--apply', 'setup'], ['--agent', 'codex', '--apply', 'setup'], ['--apply', 'remove']]) {
    const installed = run(['--data-dir', data, ...words])
    assert.equal(installed.status, 0, installed.stderr)
    assert.deepEqual(JSON.parse(installed.stdout), [...words, '--data-dir', data])
    const empty = run(['--lang', 'en', ...words])
    assert.equal(empty.status, 1, words.join(' '))
    assert.ok(empty.stderr.includes('not set up'), empty.stderr)
  }
  // Each stopper the classification test below lists keeps setup where it stands when the launcher runs: the board gets both words as typed.
  for (const stopper of ['--apply', '--fix', '--remove', '--update', '--stop', '--doctor']) {
    const result = run(['--data-dir', data, stopper, 'setup'])
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), [stopper, 'setup', '--data-dir', data])
  }
  for (const stopper of ['--help', '-h']) {
    const result = run(['--lang', 'en', stopper, 'setup'])
    assert.equal(result.status, 0, result.stderr)
    assert.ok(result.stdout.includes('agent-board --help all'), result.stdout)
  }
  for (const stopper of ['--version', '-v']) {
    const result = run([stopper, 'setup'])
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), `agent-board ${version}`)
  }
  // -- stops the search even after a setup option, and --version/--help keep their precedence.
  for (const words of [['--agent', 'codex', '--', 'setup'], ['--agent', '--', 'setup']]) {
    const result = run(['--data-dir', data, ...words])
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), [...words, '--data-dir', data])
  }
  const ver = run(['--agent', 'codex', 'setup', '--version'])
  assert.equal(ver.status, 0, ver.stderr)
  assert.equal(ver.stdout.trim(), `agent-board ${version}`)
  const help = run(['--agent', 'codex', 'setup', '--help'])
  assert.equal(help.status, 0, help.stderr)
  assert.ok(help.stdout.includes('agent-board --help all'), help.stdout)
}))

// #2464: keep the launcher's leading-option lists in step with scripts/board-cli.ts so setup/remove options move commands
// safely while actions such as --apply stop the search (mirrors boardViews/boardValueViews in tests/npm-package.test.mjs).
test('every board option is classified for leading-option command lookup, and the launcher lists are pinned (#2464)', () => {
  const cli = readFileSync(new URL('../scripts/board-cli.ts', import.meta.url), 'utf8')
  const set = name => {
    const body = cli.match(new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]\\)`))?.[1]
    assert.ok(body, `${name} in scripts/board-cli.ts`)
    return [...body.matchAll(/'(-[^']+)'/g)].map(one => one[1])
  }
  const boolFlags = new Set(set('BOOL_FLAGS'))
  const valueFlags = new Set(set('VALUE_FLAGS'))
  const board = new Set([...boolFlags, ...valueFlags, '--days', '--lan'])
  const launcherText = readFileSync(launcher, 'utf8')
  const readLauncherSet = name => {
    const body = launcherText.match(new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]\\)`))?.[1]
    assert.ok(body, `${name} in bin/agent-board.mjs`)
    return [...body.matchAll(/'(-[^']+)'/g)].map(one => one[1])
  }
  const valueOptions = readLauncherSet('VALUE_OPTIONS')
  const plainOptions = readLauncherSet('PLAIN_OPTIONS')
  assert.deepEqual(valueOptions.sort(), [
    '--agent', '--codex-bin', '--codex-dir', '--data-dir', '--deepseek-dir', '--grok-dir', '--hermes-dir',
    '--home', '--idle-minutes', '--lang', '--openclaw-dir', '--opencode-dir', '--port', '--progress-file', '--theme',
  ])
  assert.deepEqual(plainOptions.sort(), ['--json', '--no-color', '--plain'])
  assert.deepEqual(valueOptions.filter(option => plainOptions.includes(option)), [], 'value and plain leading options do not overlap')
  assert.deepEqual(valueOptions.filter(option => !valueFlags.has(option)), [], 'every VALUE_OPTIONS entry is in VALUE_FLAGS')
  assert.deepEqual(plainOptions.filter(option => !boolFlags.has(option)), [], 'every PLAIN_OPTIONS entry is in BOOL_FLAGS')
  // Action flags, board-only views/selectors, internal hook/serve/recovery flags, and help/version stop command scanning.
  const notBeforeCommand = [
    '--all', '--allow-resume', '--antigravity-sidecar', '--agent-status', '--apply', '--awaits-ack', '--chat', '--check-conflicts', '--codex-doctor',
    '--codex-event', '--codex-version', '--codex-remove', '--codex-report', '--codex-send', '--codex-setup', '--codex-trust',
    '--cross-project', '--deliver-only', '--doctor', '--fix', '--no-codex-send',
    '--help', '-h', '--hermes-trust', '--hook-recovery-parent', '--hooks-approved', '--html', '--mcp',
    '--no-open', '--plan-event', '--print', '--question-pass', '--quiet-board', '--urgent',
    '--read-trust', '--recover-hooks', '--remove', '--report', '--serve', '--serve-child', '--status', '--version-check',
    '--stop', '--stop-removed-page', '--stopped', '--tidy', '--unsent', '--update', '--version', '-v', '--watch',
    '--cwd', '--days', '--event', '--hook-deadline', '--hook-event', '--hook-started', '--id', '--keys', '--legacy-connect-request', '--mailbox',
    '--messages-dir', '--nonce', '--older', '--project', '--ready-file', '--recovery-owner-created',
    '--recovery-owner-pid', '--recovery-owner-token', '--recovery-previous-token', '--ref', '--removing',
    '--send', '--session', '--setup-version', '--stale-ms', '--state', '--summary-b64', '--surface',
  ]
  const handled = new Set([...valueOptions, ...plainOptions, '--lan'])
  assert.deepEqual(notBeforeCommand.filter(option => handled.has(option)), [], 'handled and notBeforeCommand options do not overlap')
  assert.deepEqual([...board].filter(option => !handled.has(option) && !notBeforeCommand.includes(option)), [], 'every board option is classified for leading-option scanning')
  assert.deepEqual(notBeforeCommand.filter(option => !board.has(option)), [], 'every name in notBeforeCommand is a board option')
  for (const stopper of ['--apply', '--fix', '--remove', '--update', '--stop', '--doctor', '--help', '-h', '--version', '-v']) {
    assert.ok(notBeforeCommand.includes(stopper), `${stopper} must stop command lookup`)
  }
})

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
