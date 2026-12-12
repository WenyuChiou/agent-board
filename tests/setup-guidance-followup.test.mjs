import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, copyFileSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { bootstrap, locales, fixture, terminal } from './helpers/setup-fixture.mjs'
import { setupPrograms } from './helpers/setup-programs.mjs'

const boardCheck = (f, args) => spawnSync(process.execPath, [join(f.root, 'data', 'agent-board.mjs'), '--home', f.env.HOME, '--data-dir', join(f.root, 'data'), '--progress-file', f.env.CLAUDE_PROGRESS_FILE, ...args], { env: f.env, encoding: 'utf8', windowsHide: true, timeout: 30_000 })

test('the setup fixture removes its folder again when Windows still holds it once (#1766)', () => {
  let calls = 0
  let folder
  const removeFolder = (path, options) => {
    calls++
    if (calls === 1) throw Object.assign(new Error('synthetic busy folder'), { code: 'EPERM' })
    return rmSync(path, options)
  }
  fixture((setup, f) => { folder = f.root }, { removeFolder })
  assert.equal(calls, 2)
  assert.equal(existsSync(folder), false)
})

test('an unreachable detected Codex retains locate advice instead of a failing doctor command in every language', () => {
  for (const lang of locales) fixture((setup, f) => {
    const commands = setupPrograms(f.root, f.env, ['codex'])
    // Windows discovery accepts a native executable, not the .cmd stand-in used by explicit trust tests.
    if (process.platform === 'win32') copyFileSync(process.execPath, join(f.root, 'synthetic bin', 'codex.exe'))
    setup('--agent', 'codex', '--lang', lang, '--apply')
    f.env.AGENT_BOARD_TEST_CODEX_FAIL = '1'
    const result = boardCheck(f, ['--agent', 'codex', '--codex-doctor', '--lang', lang])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /where\.exe codex/)
    assert.equal(result.stdout.split(/\r?\n/).some(line => line.includes('node ') && line.includes('--codex-trust')), false, 'an unreachable executable is not advertised as a reached host')
    assert.equal(commands.calls().some(call => call.method === 'config/batchWrite'), false)
  })
})

test('a terminal repair says already trusted hooks are still trusted without trusting them twice in every language', () => {
  for (const [index, lang] of locales.entries()) terminal(f => {
    assert.equal(f.invoke(['--agent', 'codex', '--lang', lang, '--apply']).status, 0)
    const bin = join(f.root, 'synthetic bin', process.platform === 'win32' ? 'codex.cmd' : 'codex')
    const trust = boardCheck(f, ['--agent', 'codex', '--codex-trust', '--codex-bin', bin, '--apply'])
    assert.equal(trust.status, 0, trust.stderr)
    rmSync(join(f.env.CODEX_HOME, 'hooks.json'))
    f.commands.clear()
    const result = f.invoke(['--agent', 'codex', '--lang', lang], 'y\n')
    assert.equal(result.status, 0, result.stderr)
    const part = bootstrap[index].trustPart.replace('{host}', 'Codex')
    // The approval was listed; Codex says nothing is left to approve, which is a success like the others: Codex is on the one
    // line of what was set up, and no approval line follows (#1806, #2146).
    assert.ok(result.stdout.includes(bootstrap[index].setUpDone.replace('{parts}', 'Codex')), 'Codex is named as set up')
    assert.ok(!result.stdout.split(bootstrap[index].question).pop().includes(part), `no approval line after the yes\n${result.stdout}`)
    assert.ok(!result.stdout.includes(bootstrap[index].partDone.replace('{part}', part)), 'no approval is called done that wrote nothing')
    assert.equal(f.commands.calls().some(call => call.method === 'config/batchWrite'), false, 'read-only confirmation avoids another trust write')
  }, ['codex'])
})

test('a setup with no Codex program says so once, in one line under 160 characters with no path to fill in, in every language', () => {
  for (const [index, lang] of locales.entries()) terminal(f => {
    // No Codex program: no approval part is promised (#1801), and the one line says to install Codex and run the same setup
    // command again (#2310). It copies no command, so explicit folders cannot make it long or point it elsewhere.
    const missing = bootstrap[index].codexMissing
    const custom = join(f.root, 'custom Codex configuration')
    // Nos first: a yes writes the files, and a later run would have nothing left to ask.
    const runs = {
      'a custom Codex folder': f.invoke(['--agent', 'codex', '--codex-dir', custom, '--lang', lang], 'n\n'),
      'a no': f.invoke(['--agent', 'codex', '--lang', lang], 'n\n'),
      'a yes': f.invoke(['--agent', 'codex', '--lang', lang], 'y\n'),
      'an apply': f.invoke(['--agent', 'codex', '--lang', lang, '--apply']),
    }
    for (const [name, result] of Object.entries(runs)) {
      assert.equal(result.stderr, '', name)
      const said = result.stdout.split(/\r?\n/).filter(one => one.includes(missing))
      assert.equal(said.length, 1, `${name} says it once\n${result.stdout}`)
      assert.ok(said[0].length < 160, `${name}: ${said[0].length} characters`)
      assert.ok(!result.stdout.includes('--codex-bin') && !result.stdout.includes(bootstrap[index].codexPath), `${name} leaves no placeholder to edit\n${result.stdout}`)
    }
    assert.equal(f.commands.calls().length, 0, 'no real host is reached')
  }, [])
})

const installer = fileURLToPath(new URL('../scripts/setup-agent.mjs', import.meta.url))
const realHelper = fileURLToPath(new URL('../scripts/setup-codex.mjs', import.meta.url))

// A stand-in for the helper setup starts once per agent. Before it applies an agent it copies what setup has printed so far
// (stdout goes to a file the test owns) and then waits a moment, as a slow apply would; the apply itself is the real one.
const slowHelper = (f, out, seen) => {
  const file = join(f.root, 'slow-helper.mjs')
  writeFileSync(file, `import { appendFileSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
const args = process.argv.slice(2)
if (args.includes('--apply')) {
  appendFileSync(${JSON.stringify(seen)}, JSON.stringify(readFileSync(${JSON.stringify(out)}, 'utf8')) + '\\n')
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300)
}
const child = spawnSync(process.execPath, [${JSON.stringify(realHelper)}, ...args], { encoding: 'utf8', windowsHide: true })
process.stdout.write(child.stdout)
process.stderr.write(child.stderr)
process.exitCode = child.status ?? 1
`)
  return file
}

test('setup --apply prints its first line before a slow step ends, then each agent as it finishes, in every language', () => {
  for (const [index, lang] of locales.entries()) fixture((setup, f) => {
    const out = join(f.root, 'stdout.txt'), seen = join(f.root, 'seen.jsonl')
    writeFileSync(out, '')
    writeFileSync(seen, '')
    const helper = slowHelper(f, out, seen)
    const fd = openSync(out, 'a')
    let result
    try {
      result = spawnSync(process.execPath, [installer, '--home', f.env.HOME, '--data-dir', join(f.root, 'data'), '--progress-file', f.env.CLAUDE_PROGRESS_FILE, '--agent', 'codex,hermes', '--lang', lang, '--apply'],
        { env: { ...f.env, AGENT_BOARD_TEST_PID: String(process.pid), AGENT_BOARD_SETUP_HELPER: helper }, stdio: ['ignore', fd, 'pipe'], encoding: 'utf8', windowsHide: true, timeout: 60_000 })
    } finally { closeSync(fd) }
    assert.equal(result.status, 0, result.stderr)
    const snapshots = readFileSync(seen, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    assert.equal(snapshots.length, 2, 'the helper applied two agents')
    const first = bootstrap[index].applyStart.replace('{count}', '2')
    const done = host => bootstrap[index].applyAgentDone.replace('{host}', host)
    assert.equal(snapshots[0], `${first}\n`, 'the first line is on screen before the first slow apply')
    assert.equal(snapshots[1], `${first}\n${done('Codex')}\n`, 'Codex is called done before the second agent applies')
    const progress = `${first}\n${done('Codex')}\n${done('Hermes Agent')}\n`
    const final = readFileSync(out, 'utf8')
    assert.ok(final.startsWith(progress), `the last agent is called done before the result\n${final}`)
    const rest = final.slice(progress.length)
    assert.ok(rest.trim().length > 0 && !rest.includes(done('Codex')), 'the result follows, and no agent is called done twice')
  })
})

test('setup --apply goes on to every agent when whatever reads its output has gone', () => {
  fixture((setup, f) => {
    const out = join(f.root, 'stdout.txt'), seen = join(f.root, 'seen.jsonl')
    writeFileSync(out, '')
    writeFileSync(seen, '')
    const helper = slowHelper(f, out, seen)
    const args = [installer, '--home', f.env.HOME, '--data-dir', join(f.root, 'data'), '--progress-file', f.env.CLAUDE_PROGRESS_FILE, '--agent', 'codex,hermes', '--lang', 'en', '--apply']
    // A parent closes its end of setup's output before setup writes a line, as a pipe into a program that has ended would.
    const parent = `const child = require('node:child_process').spawn(process.execPath, ${JSON.stringify(args)}, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
child.stdout.destroy()
child.on('close', () => {})`
    const result = spawnSync(process.execPath, ['-e', parent], { env: { ...f.env, AGENT_BOARD_TEST_PID: String(process.pid), AGENT_BOARD_SETUP_HELPER: helper }, encoding: 'utf8', windowsHide: true, timeout: 60_000 })
    assert.equal(result.error, undefined)
    const applied = readFileSync(seen, 'utf8').trim().split('\n').filter(Boolean)
    assert.equal(applied.length, 2, 'both agents were applied after the reader had gone')
  })
})

test('a setup --apply of one agent opens with the singular line and calls that agent done once, in every language (#2372)', () => {
  // Each language gets its own new world, so no case relies on files another one leaves behind.
  for (const [index, lang] of locales.entries()) fixture((setup, f) => {
    const out = setup('--agent', 'codex', '--lang', lang, '--apply')
    const first = bootstrap[index].applyStartOne
    const done = bootstrap[index].applyAgentDone.replace('{host}', 'Codex')
    assert.ok(first && first !== bootstrap[index].applyStart, 'the singular line is its own string')
    const lines = out.split(/\r?\n/)
    assert.equal(lines[0], first, `the first line is the singular start line\n${out}`)
    assert.equal(lines.filter(line => line === done).length, 1, `one completion line\n${out}`)
    assert.equal(lines[1], done, `the completion follows the start line\n${out}`)
    assert.ok(lines.slice(2).join('\n').trim().length > 0, `the summary follows\n${out}`)
  })
})
