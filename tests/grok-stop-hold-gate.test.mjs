import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fixture, savedClaims, endedPid, standIn, hookLog, looks } from './helpers/grok-stop-hold.mjs'

// Grok Build's Stop hold (#1404): which Grok may take at all. Every Grok on a session has the same session id, so the hold reads
// the row of the shell Grok ran its hook in, before anything touches the mailbox: only the window Grok lists as that shell's
// parent, or a run with no window, takes. Any other Stop leaves the answer queued and the saved ACK codes alone, and its code
// reaches the hook log only from a fixed set.

const ownCode = /AGENT_BOARD_HOOK_CODE GROK_OWNER_UNKNOWN/

test('grok run nested in a window session never takes its queued answer', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-nested', 'For the window')
  // A `grok -p --resume` of the session started while its window is open: its shell's parent is that headless Grok, which
  // Grok does not list.
  const headless = await standIn(f)
  const nested = await f.run('StopHold', {}, 9000, {}, { shell: true, shellParent: headless.pid })
  assert.equal(nested.status, 0, nested.stderr)
  assert.equal(nested.stdout, '')
  assert.equal(looks(board), 0, 'the nested run asks the board nothing')
  assert.equal(board.one('m-nested').status, 'queued')
  assert.match(hookLog(f), /GROK_NOT_OWNER/)
  // The window's own Stop takes it.
  assert.match(JSON.parse((await f.run('StopHold')).stdout.trim()).reason, /For the window/)
}))

test('grok run nested in a window session leaves its saved ACK code', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-acked', 'Handed to the window')
  assert.equal(JSON.parse((await f.run('StopHold')).stdout.trim()).decision, 'block')
  const nonce = board.one('m-acked').nonce
  assert.deepEqual(savedClaims(f).map(one => one.id), ['m-acked'])
  // A nested run's Stop comes before the window's: its reply has no ACK line, and it must not spend the window's code.
  const headless = await standIn(f)
  const nested = await f.run('StopHold', { lastAssistantMessage: 'No acknowledgement.' }, 9000, {}, { shell: true, shellParent: headless.pid })
  assert.equal(nested.stdout, '')
  assert.deepEqual(savedClaims(f).map(one => one.id), ['m-acked'])
  // The window's continuation Stop then acknowledges it.
  await f.run('StopHold', { stopHookActive: true, lastAssistantMessage: `ACK ${nonce}\nBlue.` })
  assert.equal(board.one('m-acked').status, 'acknowledged')
}))

test('grok Stop whose shell row cannot be read takes nothing', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-no-row')
  const res = await f.run('StopHold', {}, 9000, {}, { shell: true, row: false })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.equal(looks(board), 0)
  assert.equal(board.one('m-no-row').status, 'queued')
  assert.match(hookLog(f), /GROK_OWNER_UNKNOWN/)
}))

test('grok Stop whose shell has gone takes nothing', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-shell-gone')
  const res = await f.run('StopHold', {}, 6000, { AGENT_BOARD_HOOK_PARENT: String(await endedPid()) })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.equal(looks(board), 0)
  assert.equal(board.one('m-shell-gone').status, 'queued')
}))

test('grok Stop from a hook worker that names no shell takes nothing', () => fixture(async f => {
  // A worker older than the gate passes no AGENT_BOARD_HOOK_PARENT.
  const board = await f.startBoard()
  board.queue('m-no-shell')
  const res = await f.run('StopHold', { lastAssistantMessage: 'Done.' }, 6000, { AGENT_BOARD_HOOK_PARENT: '' })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.equal(looks(board), 0)
  assert.equal(board.one('m-no-shell').status, 'queued')
  assert.match(res.stderr, ownCode)
}))

test('grok Stop whose window started after its shell takes nothing', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-reused')
  // The listed pid was reused by a process that started after the shell: it is not the shell's Grok.
  const later = await standIn(f)
  const shellStarted = Date.now() - 5000
  f.addProcess(later.pid, process.pid, Date.now())
  f.openWindow(later.pid)
  const res = await f.run('StopHold', {}, 9000, {}, { shell: true, shellParent: later.pid, shellStarted })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.equal(looks(board), 0)
  assert.equal(board.one('m-reused').status, 'queued')
  assert.match(hookLog(f), /GROK_NOT_OWNER/)
}))

test('grok hook log keeps only the hold fixed codes', () => fixture(async f => {
  // The board refuses the take with a code of its own, and the script writes a line that only looks like a code.
  const board = await f.startBoard({ onAction: action => action === 'mailbox-turn' ? { status: 500, body: { error: 'SYNTH_TURN_FAULT' } } : undefined })
  board.queue('m-refused-take')
  const stray = { worker: true, preload: `if (isScript) process.stderr.write('AGENT_BOARD_HOOK_CODE NOT_A_HOLD_CODE\\n(SYNTH_STRAY_CODE)\\n')` }
  const res = await f.run('StopHold', { lastAssistantMessage: 'Done.' }, 6000, {}, stray)
  assert.equal(res.status, 0, res.stderr)
  const log = hookLog(f)
  assert.match(log, /GROK_MAILBOX_FAILED/)
  for (const other of ['SYNTH_TURN_FAULT', 'NOT_A_HOLD_CODE', 'SYNTH_STRAY_CODE']) assert.doesNotMatch(log, new RegExp(other))
}))

test('grok Stop with an unreadable window list takes nothing', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-no-list')
  mkdirSync(f.env.GROK_HOME, { recursive: true })
  writeFileSync(join(f.env.GROK_HOME, 'active_sessions.json'), '{ not json')
  const res = await f.run('StopHold')
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.equal(looks(board), 0)
  assert.equal(board.one('m-no-list').status, 'queued')
  assert.match(res.stderr, ownCode)
}))
