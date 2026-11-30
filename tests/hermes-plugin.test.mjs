import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { bundleFromDir } from '../scripts/bundle-text.mjs'

// The board's Hermes Agent plugin (#233): the plugin is Python, so each test here runs its cases in
// tests/hermes_plugin_test.py with a stand-in Hermes `ctx` (and, for most, a stand-in board). One test also runs the
// real board script's --mailbox calls against a message store in a temporary folder. Nothing runs Hermes or a model,
// and every id and word is synthetic.
const python = process.platform === 'win32' ? 'python' : 'python3'
const cases = fileURLToPath(new URL('./hermes_plugin_test.py', import.meta.url))
const run = (names, env = process.env) => {
  const result = spawnSync(python, ['-B', cases, ...names], { encoding: 'utf8', env, windowsHide: true, timeout: 60000 })
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  return result
}
const importTs = async path => {
  const resolver = registerHooks({ resolve(specifier, context, next) {
    try { return next(specifier, context) } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
      return next(`${specifier}.ts`, context)
    }
  } })
  try { return await import(path) } finally { resolver.deregister() }
}

test('hermes-plugin: an answer queued while Hermes is idle is injected once, with its ACK line', async () => {
  run(['Idle.test_idle_injected_once'])
  const home = mkdtempSync(join(tmpdir(), 'hermes-plugin-'))
  try {
    const { defaultMessagesDirectory } = await importTs('../scripts/runtime-folder.ts')
    const { enrollMailbox } = await importTs('../hooks/hook-messages.ts')
    const { queueMessage } = await importTs('../hooks/messaging.ts')
    const root = join(home, '.agent-board')
    const board = join(root, 'agent-board.mjs')
    mkdirSync(root, { recursive: true })
    writeFileSync(board, bundleFromDir(new URL('..', import.meta.url)))
    const progress = join(root, 'progress.md')
    writeFileSync(progress, '')
    const session = 'synthetic-hermes-session'
    const env = {
      ...process.env, HOME: home, USERPROFILE: home, LANG: 'en', CI: '1', NO_COLOR: '1', AGENT_BOARD_SETUP_COMMAND: '',
      AGENT_BOARD_TEST_PID: String(process.pid), XDG_RUNTIME_DIR: join(home, 'runtime'),
      LOCALAPPDATA: join(home, 'AppData', 'Local'), APPDATA: join(home, 'AppData', 'Roaming'),
    }
    const directory = defaultMessagesDirectory(progress, home, env, process.platform)
    const now = Date.now()
    const enrolled = enrollMailbox({ messages: [] }, 'hermes', session, 'CLI', now, 43_200_000)
    const target = enrolled.mailboxes[0]
    const queued = queueMessage(enrolled, { id: 'hermes-board-answer', target: target.id, turn: 'session', text: 'Synthetic board answer' }, 'board', target, now).state
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'messages.json'), JSON.stringify({ version: 2, ...queued }))
    const config = { node: process.execPath, board, home, progress, session }
    const result = run(['Idle.test_real_board_idle'], { ...env, HERMES_PLUGIN_BOARD: JSON.stringify(config) })
    const { nonce } = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1))
    const message = JSON.parse(readFileSync(join(directory, 'messages.json'), 'utf8')).messages.find(one => one.id === 'hermes-board-answer')
    assert.equal(message.nonce, nonce)
    assert.equal(message.status, 'acknowledged')
    assert.match(message.reply, new RegExp(`^ACK ${nonce}`))
  } finally { rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) }
})

test('hermes-plugin: while a turn runs the answer waits and is injected once at the next idle', () => { run(['Waits']) })

test('hermes-plugin: a turn that starts while a take is in flight gets no injection, and the claim goes back', () => { run(['TakeInFlight']) })

test('hermes-plugin: a give-back that fails keeps the claim for the next idle inside its lease only, once', () => { run(['Kept']) })

test('hermes-plugin: repeated ticks and a failed accept never inject the same answer twice', () => { run(['Once']) })

test('hermes-plugin: a second answer waits for the first one\'s turn to end and is injected once', () => { run(['Second']) })

test('hermes-plugin: the ACK line of the turn\'s reply settles the card, and no ACK or another nonce settles nothing', () => { run(['Ack']) })

test('hermes-plugin: an ACK the board did not save is asked again at the next tick, and one it refused is not', () => { run(['AckOwed']) })

test('hermes-plugin: an interrupted or failed turn sends no ACK and frees the next idle', () => { run(['Interrupted']) })

test('hermes-plugin: inject_message returning False hands the claim back and injects nothing', () => { run(['Refused']) })

test('hermes-plugin: a board that is not running or answers deferred injects nothing and is asked again', () => { run(['BoardDown']) })

test('hermes-plugin: the live record names the process and the current session, follows a session change and is removed on exit', () => { run(['Record.test_live_record', 'Register']) })

test('hermes-plugin: a live record left by a crashed process does not stop the next start writing its own', () => { run(['Record.test_crashed_record']) })

test('hermes-plugin: a session change with a claim or a pending ACK gives the new session nothing of the old one', () => { run(['SessionChange']) })

test('hermes-plugin: CLI exit during a pending delivery ends the mailbox, removes the record and injects nothing', () => { run(['Exit', 'ExitDuringTake']) })
