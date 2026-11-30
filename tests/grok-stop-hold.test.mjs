import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { sleep, fixture, savedClaims, holding, endedPid, hookLog } from './helpers/grok-stop-hold.mjs'

// Grok Build's Stop hold (#1404): the hold, the continuation, the floor and the board's side (its page, its lock, the row the
// hold waits on). Faults, Grok's windows, /quit and a late start: tests/grok-stop-hold-faults.test.mjs.

test('grok hold waits without holding a claim', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 8000)
  await holding(board)
  assert.equal(board.store.messages.length, 0)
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
  // As setup installs it: the hook worker writes the block to Grok, and only then accepts it (#1886).
  const hold = f.run('StopHold', {}, 9000, {}, { worker: true })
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

test('grok prompt hook never claims a message', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 9000)
  await holding(board)
  // A prompt typed during the hold runs its hook: the row turns working, so the hold lets go with nothing taken.
  const typed = await f.run('UserPromptSubmit', {})
  assert.equal(typed.status, 0, typed.stderr)
  assert.equal(typed.stdout.includes('block'), false)
  assert.equal((await hold).stdout.trim(), '')
  // An answer sent now waits: the prompt hook of the next typed turn does not take it either.
  board.queue('m-prompt')
  const again = await f.run('UserPromptSubmit', {})
  assert.equal(again.status, 0, again.stderr)
  assert.equal(again.stdout.includes('block'), false)
  assert.equal(board.one('m-prompt').status, 'queued')
  // That turn's end takes it.
  const floor = await f.run('StopHold', { lastAssistantMessage: 'No question.' })
  assert.match(JSON.parse(floor.stdout.trim()).reason, /Blue please/)
  assert.equal(board.one('m-prompt').status, 'accepted')
}))

test('grok hold stops taking before its deadline', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const started = Date.now()
  const hold = f.run('StopHold', {}, 3500)
  await holding(board)
  // About 1.1 s left: under STEP_END_MIN_MS, so the hold no longer takes and the answer waits for a later Stop.
  await sleep(Math.max(0, started + 2400 - Date.now()))
  board.queue('m-too-late')
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.equal(board.one('m-too-late').status, 'queued')
  assert.ok(Date.now() - started < 3500)
}))

test('grok hold whose take the board answers late hands the claim back and takes nothing', () => fixture(async f => {
  f.writeWaitingBlock()
  // The board claims the answer at once but answers the take 1.5 s later; the hook waits at most 150 ms for that reply.
  const turns = [], releases = []
  const board = await f.startBoard({
    onAction: action => { if (action === 'mailbox-turn') turns.push(Date.now()); if (action === 'mailbox-release') releases.push(Date.now()) },
    replyDelay: (action, result) => action === 'mailbox-turn' && result?.message ? 1500 : 0,
  })
  const started = Date.now()
  const hold = f.run('StopHold', {}, 4000)
  await holding(board)
  board.queue('m-slow')
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.ok(Date.now() - started < 4000, 'it ended by its own deadline')
  // Each claim went back long before the board's late reply: the hook stopped waiting, and handed it back.
  assert.ok(releases.length >= 1, 'the late claim was handed back')
  for (const at of releases) assert.ok(at - Math.max(...turns.filter(one => one <= at)) < 1000, 'handed back before the late reply')
  assert.equal(board.one('m-slow').status, 'queued')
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

test('grok hold continues with no board page open', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 9000)
  await holding(board)
  board.point()
  board.queue('m-reopened', 'After reopening')
  assert.match(JSON.parse((await hold).stdout.trim()).reason, /After reopening/)
}))

test('grok hold survives a board restart with nothing claimed', () => fixture(async f => {
  f.writeWaitingBlock()
  const first = await f.startBoard()
  // The real one-second poll: the gap below is shorter than three of them.
  const hold = f.run('StopHold', {}, 12000, { AGENT_BOARD_GROK_HOLD_POLL_MS: '1000' })
  await holding(first)
  // Between one board's stop and the next one's start there is no lock for a poll or two; the hold goes on.
  rmSync(join(f.directory, 'server.lock'))
  await sleep(1500)
  const second = await f.startBoard({ store: first.store })
  second.queue('m-after-restart', 'After restart')
  const out = JSON.parse((await hold).stdout.trim())
  assert.match(out.reason, /After restart/)
  assert.equal(second.one('m-after-restart').status, 'accepted')
}))

test('grok hold ends once its row no longer waits on the person', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 9000)
  await holding(board)
  // The question was settled in Grok itself and the row went back to working: the hold reads the row at every poll.
  writeFileSync(f.progress, readFileSync(f.progress, 'utf8').replace('state=waiting', 'state=working').replace('- [?] Blue or green?', '- [~] Blue chosen'))
  const started = Date.now()
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.ok(Date.now() - started < 5000)
  board.queue('m-settled')
  await sleep(300)
  assert.equal(board.one('m-settled').status, 'queued')
}))

test('grok hold ends when the board stops', () => fixture(async f => {
  f.writeWaitingBlock()
  // No board has run yet (no messages folder): a Stop with the question waiting holds nothing, and the hook log says why.
  assert.equal((await f.run('StopHold', {}, 6000, {}, { worker: true })).stdout, '')
  assert.match(hookLog(f), /GROK_HOLD_NO_BOARD/)
  const board = await f.startBoard()
  // A 600 ms poll, so three polls in a row (at least 1.2 s) are told from one by the time they take.
  const hold = f.run('StopHold', {}, 12000, { AGENT_BOARD_GROK_HOLD_POLL_MS: '600' })
  await holding(board)
  // The lock is gone: the hold ends after three polls in a row that cannot read it, not at the first.
  rmSync(join(f.directory, 'server.lock'))
  const started = Date.now()
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  const took = Date.now() - started
  assert.ok(took >= 1100 && took < 7000, `ended after ${took} ms`)
  // A lock that names a process that has ended: the board has stopped, and the hold ends at its next check.
  board.point()
  const second = f.run('StopHold', {}, 12000)
  await holding(board)
  writeFileSync(join(f.directory, 'server.lock'), String(await endedPid()))
  const at = Date.now()
  assert.equal((await second).stdout, '')
  assert.ok(Date.now() - at < 3500)
  // A Stop that finds the question waiting and no board holds nothing, and says why.
  const declined = await f.run('StopHold')
  assert.equal(declined.status, 0, declined.stderr)
  assert.equal(declined.stdout, '')
  assert.match(declined.stderr, /GROK_HOLD_NO_BOARD/)
}))
