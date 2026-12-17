import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { bootstrap, claudeCalls, locales, succeeded, terminal } from './helpers/setup-fixture.mjs'

// #2561: Claude Code is here and its plugin is not, but setup has no claude program to start (the terminal can run setup for
// a person whose PATH does not hold it). "connects through its plugin" must not read as done: the output names the two plugin
// commands, before the question and again after the yes.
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
