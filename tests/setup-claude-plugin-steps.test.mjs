import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { bootstrap, claudeCalls, locales, succeeded, terminal } from './helpers/setup-fixture.mjs'

// #2561: Claude Code is here and its plugin is not, but setup has no claude program to start (the terminal can run setup for
// a person whose PATH does not hold it). "connects through its plugin" must not read as done: the output names the two plugin
// commands, before the question and again after the yes.
const installerPath = fileURLToPath(new URL('../scripts/setup-agent.mjs', import.meta.url))
const commands = /claude plugin marketplace add WenyuChiou\/agent-board[^\n]*claude plugin install agent-board@agent-board/

test('terminal setup names Claude Code\'s two plugin commands before the question and after the yes when it cannot run them (#2561)', () => {
  // A new home for each language: a second run in the same home has nothing left to ask.
  for (const [index, lang] of locales.entries()) {
    terminal(f => {
      const result = f.invoke(['--agent', 'codex', '--lang', lang], 'yes\n')
      succeeded(result)
      const [asked, closing] = result.stdout.split('[Y/n] ')
      assert.match(asked, commands, `${lang} before the question:\n${result.stdout}`)
      assert.match(closing, commands, `${lang} after the yes:\n${result.stdout}`)
      // The line is setup's own words for the step, in the language asked for.
      assert.ok(asked.includes(bootstrap[index].plugin) && closing.includes(bootstrap[index].plugin), `${lang}\n${result.stdout}`)
      assert.deepEqual(claudeCalls(f), [], 'setup starts no claude program it has not found')
    }, ['codex'])
  }
})

test('an installed plugin gets no plugin commands in the terminal setup (#2561)', () => terminal(f => {
  mkdirSync(join(f.env.CLAUDE_CONFIG_DIR, 'plugins'), { recursive: true })
  writeFileSync(join(f.env.CLAUDE_CONFIG_DIR, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'agent-board@agent-board': [{ scope: 'user', version: '0.26.0' }] } }))
  const result = f.invoke(['--agent', 'codex', '--lang', 'en'], 'yes\n')
  succeeded(result)
  assert.doesNotMatch(result.stdout, /claude plugin/)
}, ['codex']))

// Another account's home that holds a .claude folder: setup does not run that account's claude, and a bare `claude plugin ...` typed
// in the operator's shell would install for the operator, so the two commands are left out (as before #2561).
test('another account\'s --home gets no plugin commands to type in the operator\'s shell (#2561)', () => terminal(f => {
  const other = join(f.root, 'other-account')
  mkdirSync(join(other, '.claude'), { recursive: true })
  mkdirSync(join(other, '.codex'), { recursive: true })
  const env = { ...f.env }
  delete env.CLAUDE_CONFIG_DIR
  delete env.CODEX_HOME
  const result = spawnSync(process.execPath, [installerPath, '--home', other, '--data-dir', join(f.root, 'data-other'), '--progress-file', f.env.CLAUDE_PROGRESS_FILE, '--agent', 'codex', '--lang', 'en'], { env, input: 'yes\n', encoding: 'utf8', windowsHide: true, timeout: 30_000 })
  assert.ifError(result.error)
  succeeded(result)
  assert.match(result.stdout, /\[Y\/n\] /, result.stdout)
  assert.doesNotMatch(result.stdout, /claude plugin/, result.stdout)
  assert.deepEqual(claudeCalls(f), [])
}, ['codex']))
