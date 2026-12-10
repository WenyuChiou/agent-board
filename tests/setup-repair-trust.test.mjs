import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { bootstrap, locales, fixtureAsync, runNode, terminalAsync } from './helpers/setup-fixture.mjs'
import { setupPrograms } from './helpers/setup-programs.mjs'

// Keep host-backed repair controls below the unchanged per-file CI budget: each language has a world of its own, so the
// languages of one test run side by side (#2402).
const boardCheck = (f, args) => runNode([join(f.root, 'data', 'agent-board.mjs'), '--home', f.env.HOME, '--data-dir', join(f.root, 'data'), '--progress-file', f.env.CLAUDE_PROGRESS_FILE, ...args], { env: f.env })

test('a repaired Codex setup writes no trust of its own and keeps the trust step, since trust is not known before the yes (#1278)', async () => {
  await Promise.all(locales.map((lang, index) => fixtureAsync(async (setup, f) => {
    const commands = setupPrograms(f.root, f.env, ['codex'])
    const args = ['--agent', 'codex', '--lang', lang]
    await setup(...args, '--apply')
    const bin = join(f.root, 'synthetic bin', process.platform === 'win32' ? 'codex.cmd' : 'codex')
    const trust = await boardCheck(f, ['--codex-trust', '--agent', 'codex', '--codex-bin', bin, '--apply'])
    assert.equal(trust.status, 0, trust.stderr)
    rmSync(join(f.env.CODEX_HOME, 'hooks.json'))
    const repaired = await setup(...args, '--apply')
    // A files-only repair starts no Codex (#2195), so it cannot know the trust held and keeps the trust step in Next steps.
    assert.match(repaired.split(bootstrap[index].next)[1] ?? '', /--codex-trust/)
    rmSync(join(f.env.CODEX_HOME, 'hooks.json'))
    rmSync(join(f.env.CODEX_HOME, 'synthetic-trust.json'))
    const untrusted = await setup(...args, '--apply')
    assert.match(untrusted.split(bootstrap[index].next)[1] ?? '', /--codex-trust/)
    assert.equal(commands.calls().filter(call => call.method === 'config/batchWrite').length, 1, 'only the explicit synthetic trust step writes trust')
  })))
})

test('a terminal repair ends with only the repaired agent session steps in every language (#1278)', async () => {
  await Promise.all(locales.map(lang => terminalAsync(async f => {
    const args = ['--agent', 'codex,cursor,opencode,antigravity', '--lang', lang]
    assert.equal((await f.invoke([...args, '--apply'])).status, 0)
    rmSync(join(f.env.CODEX_HOME, 'hooks.json'))
    const repaired = await f.invoke(args, 'y\n')
    assert.equal(repaired.status, 0, repaired.stderr)
    // After a yes the steps follow the question line, with no heading (#2146).
    const next = repaired.stdout.split('[Y/n] ').pop()
    assert.ok(next.includes('Codex'))
    for (const host of ['Cursor', 'OpenCode', 'Antigravity', 'Claude Code']) assert.ok(!next.includes(host), `unrepaired ${host} needs no session step`)
  }, ['codex'])))
})

test('a preview that adds a new agent beside an untrusted Codex keeps the Codex trust step in Next steps and in the terminal list (#1278)', async () => {
  const nextSteps = fixtureAsync(async (setup, f) => {
    setupPrograms(f.root, f.env, ['codex'])
    await setup('--agent', 'codex', '--lang', 'en', '--apply')
    const preview = await setup('--agent', 'codex,cursor', '--lang', 'en')
    assert.match(preview.split(bootstrap[0].next)[1] ?? '', /--codex-trust/, preview)
  })
  const terminalList = terminalAsync(async f => {
    assert.equal((await f.invoke(['--agent', 'codex', '--lang', 'en', '--apply'])).status, 0)
    const asked = await f.invoke(['--agent', 'codex,cursor', '--lang', 'en'], 'n\n')
    assert.equal(asked.status, 0, asked.stderr)
    // The preview names each approval on its own line before the question, with no "This will:" block (#2146).
    const list = asked.stdout.split(bootstrap[0].question)[0] ?? ''
    // Trust is not known before the yes (#2195): the list says what the yes does, asking Codex at the one path printed.
    const [before, after] = bootstrap[0].trustPartAt.replace('{host}', 'Codex').split('{codex}')
    assert.ok(list.includes(before) && list.includes(after), asked.stdout)
  }, ['codex'])
  await Promise.all([nextSteps, terminalList])
})
