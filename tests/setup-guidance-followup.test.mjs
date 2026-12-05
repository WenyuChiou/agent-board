import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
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

test('a setup with no Codex program says so once, in one short line that repeats the setup command as run and has no path to fill in, in every language', () => {
  for (const [index, lang] of locales.entries()) terminal(f => {
    // No Codex program: no approval part is promised (#1801), and the one line says to install Codex and run setup again (#2310).
    const missing = bootstrap[index].codexMissing
    const start = missing.slice(0, missing.indexOf('{'))
    const end = missing.slice(missing.indexOf('}') + 1)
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
      const said = result.stdout.split(/\r?\n/).filter(one => one.includes(start))
      assert.equal(said.length, 1, `${name} says it once\n${result.stdout}`)
      assert.ok(said[0].endsWith(end), said[0])
      const command = said[0].slice(said[0].indexOf(start) + start.length, said[0].length - end.length)
      // The words are short; the setup command is the person's own, so it keeps their folders and language once each.
      assert.ok(said[0].length - command.length < 100, `${name}: ${said[0].length - command.length} characters besides the command`)
      for (const flag of ['--home', '--data-dir', '--progress-file', '--lang', '--agent']) assert.equal(command.split(flag).length - 1, 1, `${name}: ${flag} once in ${command}`)
      assert.ok(command.includes(`--lang ${lang}`) && command.includes('--agent codex'), command)
      assert.equal(command.split('--codex-dir').length - 1, name === 'a custom Codex folder' ? 1 : 0, command)
      assert.equal(command.endsWith(' --apply'), name === 'an apply', command)
      assert.ok(!result.stdout.includes('--codex-bin') && !result.stdout.includes(bootstrap[index].codexPath), `${name} leaves no placeholder to edit\n${result.stdout}`)
    }
    assert.equal(f.commands.calls().length, 0, 'no real host is reached')
  }, [])
})
