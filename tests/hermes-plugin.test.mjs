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

// The real board script (the committed bundle) in a temporary home, with its messages folder.
const realBoard = async home => {
  const { defaultMessagesDirectory } = await importTs('../scripts/runtime-folder.ts')
  const root = join(home, '.agent-board')
  const board = join(root, 'agent-board.mjs')
  mkdirSync(root, { recursive: true })
  writeFileSync(board, bundleFromDir(new URL('..', import.meta.url)))
  const progress = join(root, 'progress.md')
  writeFileSync(progress, '')
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, LANG: 'en', CI: '1', NO_COLOR: '1', AGENT_BOARD_SETUP_COMMAND: '',
    AGENT_BOARD_TEST_PID: String(process.pid), XDG_RUNTIME_DIR: join(home, 'runtime'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'), APPDATA: join(home, 'AppData', 'Roaming'),
  }
  const directory = defaultMessagesDirectory(progress, home, env, process.platform)
  mkdirSync(directory, { recursive: true })
  // One --mailbox call as the plugin makes it (board_call): its last JSON line.
  const mailbox = (action, session, extra = []) => {
    const done = spawnSync(process.execPath, [board, '--mailbox', action, '--agent', 'hermes', '--home', home, '--progress-file', progress, '--session', session, '--surface', 'CLI', ...extra], { encoding: 'utf8', env, windowsHide: true, timeout: 30000 })
    assert.equal(done.status, 0, done.stderr)
    return JSON.parse(done.stdout.trim().split(/\r?\n/).at(-1))
  }
  return { board, progress, env, directory, mailbox }
}

test('hermes-plugin: an answer queued while Hermes is idle is injected once, with its ACK line', async () => {
  run(['Idle.test_idle_injected_once'])
  const home = mkdtempSync(join(tmpdir(), 'hermes-plugin-'))
  try {
    const { enrollMailbox } = await importTs('../hooks/hook-messages.ts')
    const { queueMessage } = await importTs('../hooks/messaging.ts')
    const { board, progress, env, directory } = await realBoard(home)
    const session = 'synthetic-hermes-session'
    const now = Date.now()
    const enrolled = enrollMailbox({ messages: [] }, 'hermes', session, 'CLI', now, 43_200_000)
    const target = enrolled.mailboxes[0]
    const queued = queueMessage(enrolled, { id: 'hermes-board-answer', target: target.id, turn: 'session', text: 'Synthetic board answer' }, 'board', target, now).state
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

test('hermes-plugin: an ACK the board could not save yet (board not running, no mailbox) is asked again, and the next answer still goes in', () => { run(['AckRetry']) })

test('hermes-plugin: an ACK the board decided on (dismissed, expired, another nonce) ends after one call, and a busy store is asked again', () => { run(['AckEnds']) })

test('hermes-plugin: an ACK still unsaved 30 minutes after its take is dropped once, and nothing is injected twice', () => { run(['AckDropped']) })

test('hermes-plugin: an ACK owed for one session holds back neither the next session\'s answer nor a second owed ACK', () => { run(['AckOwedElsewhere']) })

test('hermes-plugin: exit waits out a take that runs 25 seconds, so the mailbox ends only after its claim went back', () => { run(['ExitSlowTake']) })

test('hermes-plugin: the stand-in board answers an ACK with the codes the real board script gives, and the plugin ends only the board\'s decisions', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hermes-plugin-'))
  try {
    const { enrollMailbox, takeMailboxMessage } = await importTs('../hooks/hook-messages.ts')
    const { queueMessage, dismissMessage } = await importTs('../hooks/messaging.ts')
    const { directory, mailbox } = await realBoard(home)
    const session = 'synthetic-hermes-session'
    const now = Date.now()
    const enrolled = enrollMailbox({ messages: [] }, 'hermes', session, 'CLI', now, 43_200_000)
    const target = enrolled.mailboxes[0]
    const queued = queueMessage(enrolled, { id: 'hermes-dismissed', target: target.id, turn: 'session', text: 'Synthetic board answer' }, 'board', target, now).state
    const taken = takeMailboxMessage(queued, 'hermes', session, 'CLI', now, 43_200_000, 'abc123')
    writeFileSync(join(directory, 'messages.json'), JSON.stringify({ version: 2, ...dismissMessage(taken.state, 'hermes-dismissed', now) }))
    const flags = ['--id', 'hermes-dismissed', '--nonce', taken.message.nonce]
    const dismissed = mailbox('ack', session, flags)
    const offline = mailbox('ack', 'synthetic-session-with-no-mailbox', flags)
    // Another record in the store with a damaged id: the ACK's own message is fine, the store read is not.
    const file = join(directory, 'messages.json')
    const good = readFileSync(file, 'utf8')
    const whole = JSON.parse(good)
    writeFileSync(file, JSON.stringify({ ...whole, messages: [...whole.messages, { ...whole.messages[0], id: 'damaged id!' }] }))
    const damaged = mailbox('ack', session, flags)
    writeFileSync(file, good)
    // A hub still starting: its lock names a live process and its owner record is still empty.
    writeFileSync(join(directory, 'server.lock'), String(process.pid))
    writeFileSync(join(directory, 'server.owner'), '')
    const starting = mailbox('ack', session, flags)
    for (const answer of [dismissed, offline, starting, damaged]) assert.equal(answer.ok, false)
    const codes = { dismissed: dismissed.code, offline: offline.code, starting: starting.code, damaged: damaged.code }
    run(['RealCodes'], { ...process.env, HERMES_PLUGIN_CODES: JSON.stringify(codes) })
  } finally { rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) }
})

// The real board script with one queued answer for a synthetic Hermes session, for a case of hermes_plugin_test.py.
const realCase = async (name, queue) => {
  const home = mkdtempSync(join(tmpdir(), 'hermes-plugin-'))
  try {
    const { enrollMailbox } = await importTs('../hooks/hook-messages.ts')
    const { queueMessage } = await importTs('../hooks/messaging.ts')
    const { board, progress, env, directory } = await realBoard(home)
    const session = 'synthetic-hermes-session'
    const now = Date.now()
    const enrolled = enrollMailbox({ messages: [] }, 'hermes', session, 'CLI', now, 43_200_000)
    const state = queue ? queueMessage(enrolled, { id: 'hermes-board-answer', target: enrolled.mailboxes[0].id, turn: 'session', text: 'Synthetic board answer' }, 'board', enrolled.mailboxes[0], now).state : enrolled
    writeFileSync(join(directory, 'messages.json'), JSON.stringify({ version: 2, ...state }))
    const config = { node: process.execPath, board, home, progress, session, directory, message: 'hermes-board-answer' }
    run([name], { ...env, HERMES_PLUGIN_BOARD: JSON.stringify(config) })
    return JSON.parse(readFileSync(join(directory, 'messages.json'), 'utf8'))
  } finally { rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) }
}

test('hermes-plugin: an ACK answered INVALID_ID or INVALID_TEXT (a damaged record elsewhere in the store) stays owed, and after the repair the next poll saves it with no second injection', async () => {
  run(['AckStoreCodes'])
  const store = await realCase('StoreDamaged.test_real_damaged_store', true)
  const message = store.messages.find(one => one.id === 'hermes-board-answer')
  assert.equal(message.status, 'acknowledged')
})

test('hermes-plugin: an end the board did not save keeps the live record, asked at most three times 1 s apart inside the close wait, and a later saved end removes it', async () => {
  run(['EndFails.test_three_tries_then_kept', 'EndFails.test_no_answer_then_ok', 'EndFails.test_inside_the_close_wait'])
  await realCase('EndFails.test_real_end_fails_then_ok', false)
})

test('hermes-plugin: an interrupted or failed turn sends no ACK and frees the next idle', () => { run(['Interrupted']) })

test('hermes-plugin: inject_message returning False hands the claim back and injects nothing', () => { run(['Refused']) })

test('hermes-plugin: a board that is not running or answers deferred injects nothing and is asked again', () => { run(['BoardDown']) })

test('hermes-plugin: the live record names the process and the current session, follows a session change and is removed on exit', () => { run(['Record.test_live_record', 'Register']) })

test('hermes-plugin: a live record left by a crashed process does not stop the next start writing its own', () => { run(['Record.test_crashed_record']) })

test('hermes-plugin: a session change with a claim or a pending ACK gives the new session nothing of the old one', () => { run(['SessionChange']) })

test('hermes-plugin: CLI exit during a pending delivery ends the mailbox, removes the record and injects nothing', () => { run(['Exit', 'ExitDuringTake']) })

test('hermes-plugin: a CLI with no running flag gets no injection, and the claim goes back', () => { run(['BusyFlag.test_missing']) })

test('hermes-plugin: a running flag whose read raises gets no injection, and the claim goes back', () => { run(['BusyFlag.test_read_raises']) })

test('hermes-plugin: a running flag that is not exactly False (None, 0, an empty string, 1, a string, an object) gets no injection, and the claim goes back', () => { run(['BusyFlag.test_not_exactly_false']) })

test('hermes-plugin: a running flag that goes missing while a take is in flight gets no injection, and the claim goes back', () => { run(['BusyFlag.test_missing_during_take']) })

test('hermes-plugin: an answer given back for an unreadable running flag is injected once after the flag reads False', () => { run(['BusyFlag.test_flag_reads_false_later']) })

test('hermes-plugin: a claim kept after a failed give-back for an unreadable running flag is injected once inside its lease after the flag reads False, with no second take', () => { run(['BusyFlag.test_kept_claim_injected_once']) })

test('hermes-plugin: a kept claim offered again while the running flag is still unreadable is not injected and goes back', () => { run(['BusyFlag.test_kept_claim_goes_back']) })

test('hermes-plugin: an unreadable running flag is logged once over repeated ticks, and a flag that reads True or False logs nothing', () => { run(['BusyFlag.test_logged_once']) })
