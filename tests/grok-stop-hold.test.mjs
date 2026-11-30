import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { session, sleep, fixture, savedClaims, holding } from './helpers/grok-stop-hold.mjs'

// Grok Build's Stop hold (#1404): the hold, the continuation and the floor. Faults: tests/grok-stop-hold-faults.test.mjs.

test('grok hold waits without holding a claim', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 8000)
  await sleep(1800)
  assert.equal(board.store.messages.length, 0)
  assert.ok(board.calls.filter(one => one === 'mailbox-turn').length >= 2, 'it polled')
  board.queue('m-wait')
  const out = JSON.parse((await hold).stdout.trim())
  assert.equal(out.decision, 'block')
  assert.match(out.reason, /Blue please/)
}))

test('grok hold ignores a Stop that is not end_turn', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-kept')
  for (const reason of ['cancelled', 'shutdown', 'channel_closed']) {
    const res = await f.run('StopHold', { reason })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.stdout, '', reason)
  }
  assert.equal(board.one('m-kept').status, 'queued')
  assert.equal(board.calls.includes('mailbox-turn'), false)
  // The answer kept is the one the session's next end_turn Stop takes.
  const next = await f.run('StopHold')
  assert.match(JSON.parse(next.stdout.trim()).reason, /Blue please/)
}))

test('grok hold runs after the reporter in the written hook file', () => fixture(async f => {
  const home = join(f.home, 'setup-home')
  mkdirSync(home)
  const setup = spawnSync(process.execPath, [join(process.cwd(), 'scripts', 'setup-agent.mjs'), '--home', home, '--codex-dir', join(home, '.codex'), '--grok-dir', join(home, '.grok'),
    '--hermes-dir', join(home, '.hermes'), '--agent', 'grok', '--apply'], { env: { ...f.env, HOME: home, USERPROFILE: home }, encoding: 'utf8', windowsHide: true, timeout: 30000 })
  assert.equal(setup.status, 0, setup.stderr + setup.stdout)
  const config = JSON.parse(readFileSync(join(home, '.grok', 'hooks', 'agent-board-local.json'), 'utf8'))
  const stop = config.hooks.Stop.flatMap(group => group.hooks)
  assert.equal(stop.length, 2)
  assert.doesNotMatch(stop[0].command, /StopHold/)
  assert.match(stop[1].command, /--hook-event.{1,4}StopHold/)
  assert.equal(stop[0].timeout, 10)
  assert.equal(stop[1].timeout, 14400)
}))

test('grok hold blocks with one answer and accepts it', () => fixture(async f => {
  f.writeWaitingBlock()
  let savedAtAccept = null
  const board = await f.startBoard({ onAction: action => { if (action === 'mailbox-accept') savedAtAccept = savedClaims(f).map(one => one.id) } })
  const hold = f.run('StopHold', {}, 9000)
  await holding(board)
  assert.equal(board.store.messages.length, 0)
  board.queue('m-one', 'Choose Blue')
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  const out = JSON.parse(res.stdout.trim())
  assert.equal(out.decision, 'block')
  const nonce = board.one('m-one').nonce
  assert.match(out.reason, new RegExp(`ACK ${nonce}`))
  assert.equal(board.one('m-one').status, 'accepted')
  // The code was kept for the next Stop before the board took the acceptance.
  assert.deepEqual(savedAtAccept, ['m-one'])
  assert.deepEqual(savedClaims(f).map(one => one.id), ['m-one'])
}))

test('grok hold hands over one answer per Stop', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 9000)
  await holding(board)
  board.queue('m-a', 'First')
  // The board keeps one open message per session pair, so a second Send meanwhile is refused.
  assert.throws(() => board.queue('m-b', 'Second'), /PAIR_BUSY/)
  const res = await hold
  assert.equal(res.stdout.trim().split('\n').length, 1, 'one block, then the hook exits')
  assert.match(JSON.parse(res.stdout.trim()).reason, /First/)
  board.queue('m-b', 'Second')
  await sleep(300)
  assert.equal(board.one('m-b').status, 'queued')
  const second = JSON.parse((await f.run('StopHold', { stopHookActive: true })).stdout.trim())
  assert.match(second.reason, /Second/)
}))

test('grok continuation Stop reads the ACK line', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-ack')
  await f.run('StopHold')
  const nonce = board.one('m-ack').nonce
  await f.run('StopHold', { stopHookActive: true, lastAssistantMessage: `ACK ${nonce}\nChosen: Blue.` })
  assert.equal(board.one('m-ack').status, 'acknowledged')
  board.queue('m-noack')
  await f.run('StopHold', { stopHookActive: true })
  // A reply with no ACK line spends the claim; the card stays Delivered.
  await f.run('StopHold', { stopHookActive: true, lastAssistantMessage: 'No acknowledgement here' })
  assert.notEqual(board.one('m-noack').status, 'acknowledged')
  assert.deepEqual(savedClaims(f), [])
}))

test('grok continuation Stop takes a queued answer under the cap', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-first')
  await f.run('StopHold')
  board.queue('m-second', 'Second answer')
  const res = await f.run('StopHold', { stopHookActive: true })
  assert.match(JSON.parse(res.stdout.trim()).reason, /Second answer/)
  // With nothing queued, a continuation never holds: the row still shows the question the last turn answered (live).
  const polls = () => board.calls.filter(one => one === 'mailbox-turn').length
  const before = polls()
  const idle = await f.run('StopHold', { stopHookActive: true }, 8000)
  assert.equal(idle.status, 0, idle.stderr)
  assert.equal(idle.stdout, '')
  assert.equal(polls(), before + 1, 'one look, no hold')
  board.queue('m-third', 'Third answer')
  assert.equal(board.one('m-third').status, 'queued')
}))

test('grok answer queued after the continuation limit waits for the floor', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  // The hook keeps no counter: each continuation fire, the 8th too, blocks with the answer queued for it.
  for (let fire = 1; fire <= 8; fire++) {
    board.queue(`m-fire-${fire}`, `Answer number ${fire}`)
    const res = await f.run('StopHold', { stopHookActive: true })
    assert.match(JSON.parse(res.stdout.trim()).reason, new RegExp(`Answer number ${fire}\\b`))
  }
  // Grok ends the turn after the 8th block and fires no Stop, so a later answer stays queued until the floor.
  board.queue('m-late', 'Late answer')
  await sleep(300)
  assert.equal(board.one('m-late').status, 'queued')
  const floor = await f.run('StopHold', { lastAssistantMessage: 'A statement, no question.' })
  assert.match(JSON.parse(floor.stdout.trim()).reason, /Late answer/)
}))

test('grok hold continues with no board page open', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 9000)
  await sleep(2500)
  board.point()
  board.queue('m-reopened', 'After reopening')
  assert.match(JSON.parse((await hold).stdout.trim()).reason, /After reopening/)
}))

test('grok hold ends when the board stops', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 9000)
  await sleep(1500)
  assert.ok(board.calls.includes('mailbox-turn'), 'it was holding')
  rmSync(join(f.directory, 'server.lock'))
  const started = Date.now()
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.ok(Date.now() - started < 3500)
}))

test('grok hold survives a board restart with nothing claimed', () => fixture(async f => {
  f.writeWaitingBlock()
  const first = await f.startBoard()
  const hold = f.run('StopHold', {}, 10000)
  await sleep(1500)
  const second = await f.startBoard({ store: first.store })
  second.queue('m-after-restart', 'After restart')
  const out = JSON.parse((await hold).stdout.trim())
  assert.match(out.reason, /After restart/)
  assert.equal(second.one('m-after-restart').status, 'accepted')
}))

test('grok prompt hook never claims a message', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 9000)
  await holding(board)
  // A prompt typed during the hold waits in Grok's queue and its hook runs; the board's answer still goes in first.
  const prompt = f.run('UserPromptSubmit', {})
  board.queue('m-prompt')
  const [typed, held] = await Promise.all([prompt, hold])
  assert.equal(typed.status, 0, typed.stderr)
  assert.equal(typed.stdout.includes('block'), false)
  assert.match(JSON.parse(held.stdout.trim()).reason, /Blue please/)
  assert.equal(board.one('m-prompt').status, 'accepted')
}))

test('grok hold stops taking before its deadline', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const started = Date.now()
  const hold = f.run('StopHold', {}, 3200)
  // About 1.1 s left: under STEP_END_MIN_MS, so the hold no longer takes and the answer waits for a later Stop.
  await sleep(2100)
  assert.ok(board.calls.includes('mailbox-turn'), 'it was holding')
  board.queue('m-too-late')
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.equal(board.one('m-too-late').status, 'queued')
  assert.ok(Date.now() - started < 3200)
}))

test('grok run with no open window takes a queued answer but never holds', () => fixture(async f => {
  // A `-p` run is not on Grok's window list.
  f.writeWaitingBlock()
  f.openWindow(null)
  const board = await f.startBoard()
  board.queue('m-single', 'Answer for a single run')
  const taken = await f.run('StopHold')
  assert.match(JSON.parse(taken.stdout.trim()).reason, /Answer for a single run/)
  const started = Date.now()
  const idle = await f.run('StopHold', {}, 9000)
  assert.equal(idle.status, 0, idle.stderr)
  assert.equal(idle.stdout, '')
  assert.ok(Date.now() - started < 3000, 'no hold')
}))

test('grok end_turn Stop delivers an answer left queued', () => fixture(async f => {
  // No question waiting and no hold: the floor still takes it before any question check.
  const board = await f.startBoard()
  board.queue('m-floor', 'Left queued')
  const res = await f.run('StopHold', { lastAssistantMessage: 'Done, nothing to ask.' })
  const out = JSON.parse(res.stdout.trim())
  assert.equal(out.decision, 'block')
  assert.match(out.reason, /Left queued/)
  const nonce = board.one('m-floor').nonce
  await f.run('StopHold', { stopHookActive: true, lastAssistantMessage: `ACK ${nonce}\nok` })
  assert.equal(board.one('m-floor').status, 'acknowledged')
  assert.equal(readdirSync(f.root).includes('grok-acks'), true)
}))
