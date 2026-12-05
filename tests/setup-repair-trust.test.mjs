import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { bootstrap, locales, fixture, terminal } from './helpers/setup-fixture.mjs'
import { setupPrograms } from './helpers/setup-programs.mjs'

// Keep host-backed repair controls below the unchanged per-file CI budget.
const boardCheck = (f, args) => spawnSync(process.execPath, [join(f.root, 'data', 'agent-board.mjs'), '--home', f.env.HOME, '--data-dir', join(f.root, 'data'), '--progress-file', f.env.CLAUDE_PROGRESS_FILE, ...args], { env: f.env, encoding: 'utf8', windowsHide: true, timeout: 30_000 })

test('a repaired Codex setup writes no trust of its own and keeps the trust step, since trust is not known before the yes (#1278)', () => {
  for (const [index, lang] of locales.entries()) fixture((setup, f) => {
    const commands = setupPrograms(f.root, f.env, ['codex'])
    const args = ['--agent', 'codex', '--lang', lang]
    setup(...args, '--apply')
    const bin = join(f.root, 'synthetic bin', process.platform === 'win32' ? 'codex.cmd' : 'codex')
    const trust = boardCheck(f, ['--codex-trust', '--agent', 'codex', '--codex-bin', bin, '--apply'])
    assert.equal(trust.status, 0, trust.stderr)
    rmSync(join(f.env.CODEX_HOME, 'hooks.json'))
    const repaired = setup(...args, '--apply')
    // A files-only repair starts no Codex (#2195), so it cannot know the trust held and keeps the trust step in Next steps.
    assert.match(repaired.split(bootstrap[index].next)[1] ?? '', /--codex-trust/)
    rmSync(join(f.env.CODEX_HOME, 'hooks.json'))
    rmSync(join(f.env.CODEX_HOME, 'synthetic-trust.json'))
    const untrusted = setup(...args, '--apply')
    assert.match(untrusted.split(bootstrap[index].next)[1] ?? '', /--codex-trust/)
    assert.equal(commands.calls().filter(call => call.method === 'config/batchWrite').length, 1, 'only the explicit synthetic trust step writes trust')
  })
})

test('a terminal repair ends with only the repaired agent session steps in every language (#1278)', () => {
  for (const [index, lang] of locales.entries()) terminal(f => {
    const args = ['--agent', 'codex,cursor,opencode,antigravity', '--lang', lang]
    assert.equal(f.invoke([...args, '--apply']).status, 0)
    rmSync(join(f.env.CODEX_HOME, 'hooks.json'))
    const repaired = f.invoke(args, 'y\n')
    assert.equal(repaired.status, 0, repaired.stderr)
    // After a yes the steps follow the question line, with no heading (#2146).
    const next = repaired.stdout.split('[Y/n] ').pop()
    assert.ok(next.includes('Codex'))
    for (const host of ['Cursor', 'OpenCode', 'Antigravity', 'Claude Code']) assert.ok(!next.includes(host), `unrepaired ${host} needs no session step`)
  }, ['codex'])
})

test('a preview that adds a new agent beside an untrusted Codex keeps the Codex trust step in Next steps and in the terminal list (#1278)', () => {
  fixture((setup, f) => {
    setupPrograms(f.root, f.env, ['codex'])
    setup('--agent', 'codex', '--lang', 'en', '--apply')
    const preview = setup('--agent', 'codex,cursor', '--lang', 'en')
    assert.match(preview.split(bootstrap[0].next)[1] ?? '', /--codex-trust/, preview)
  })
  terminal(f => {
    assert.equal(f.invoke(['--agent', 'codex', '--lang', 'en', '--apply']).status, 0)
    const asked = f.invoke(['--agent', 'codex,cursor', '--lang', 'en'], 'n\n')
    assert.equal(asked.status, 0, asked.stderr)
    // The preview names each approval on its own line before the question, with no "This will:" block (#2146).
    const list = asked.stdout.split(bootstrap[0].question)[0] ?? ''
    // Trust is not known before the yes (#2195): the list says what the yes does, asking Codex at the one path printed.
    const [before, after] = bootstrap[0].trustPartAt.replace('{host}', 'Codex').split('{codex}')
    assert.ok(list.includes(before) && list.includes(after), asked.stdout)
  }, ['codex'])
})
