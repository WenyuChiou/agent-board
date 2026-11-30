import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { sleep, fixture, savedClaims, holding, endedPid, hookLog, looks } from './helpers/grok-stop-hold.mjs'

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

test('grok continuation Stop of a window takes a queued answer and never holds', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-first')
  await f.run('StopHold')
  board.queue('m-second', 'Second answer')
  const before = looks(board)
  const res = await f.run('StopHold', { stopHookActive: true })
  assert.match(JSON.parse(res.stdout.trim()).reason, /Second answer/)
  assert.equal(looks(board) - before, 1, 'one look, and it took the answer')
  // With nothing queued and the question still on the row (the turn it answered has not started yet: live L1), a continuation
  // looks exactly once and leaves; a hold would have looked every poll until its deadline.
  const idleFrom = looks(board)
  const idle = await f.run('StopHold', { stopHookActive: true }, 8000)
  assert.equal(idle.status, 0, idle.stderr)
  assert.equal(idle.stdout, '')
  assert.equal(looks(board) - idleFrom, 1, 'one look, no hold')
  board.queue('m-third', 'Third answer')
  assert.equal(board.one('m-third').status, 'queued')
}))

test('grok prompt hook never claims a message and lets the hold go within two polls', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 9000)
  const exited = hold.then(res => ({ res, at: Date.now() }))
  await holding(board)
  // A prompt typed during the hold runs its hook: the row turns working, so the hold lets go with nothing taken.
  const typed = await f.run('UserPromptSubmit', {})
  const typedAt = Date.now()
  assert.equal(typed.status, 0, typed.stderr)
  assert.equal(typed.stdout.includes('block'), false)
  const { res, at } = await exited
  assert.equal(res.stdout.trim(), '')
  assert.ok(at - typedAt < 2 * 250 + 1000, `the hold ended ${at - typedAt} ms after the prompt hook`)
  const after = looks(board)
  await sleep(700)
  assert.equal(looks(board), after, 'no look after it ended')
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

test('grok hold exits about 1.3 s before its deadline and takes nothing after', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const deadlineAt = Date.now() + 3500
  const hold = f.run('StopHold', {}, 3500)
  const { res, at } = await hold.then(res => ({ res, at: Date.now() }))
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.ok(looks(board) >= 3, 'it held')
  // It starts no look with under STEP_END_MIN_MS (1.3 s) left and exits at that point: between 1.0 and 1.6 s before its deadline.
  assert.ok(deadlineAt - at >= 1000 && deadlineAt - at <= 1600, `ended ${deadlineAt - at} ms before its deadline`)
  // An answer sent after that waits for a later Stop.
  board.queue('m-too-late')
  await sleep(300)
  assert.equal(board.one('m-too-late').status, 'queued')
}))

test('grok hold whose take a busy board acts on late hands the claim back and takes nothing', () => fixture(async f => {
  f.writeWaitingBlock()
  // A busy board: one request at a time, in the order they come, and each look at the mailbox acted on 600 ms after its turn
  // (set once the answer is queued). The hook waits at most 150 ms for a reply, then hands the claim back (#990) on a request of
  // its own, which the busy board handles after the take.
  let isBusy = false
  const board = await f.startBoard({ serial: true, actDelay: action => action === 'mailbox-turn' && isBusy ? 600 : 0 })
  const hold = f.run('StopHold', {}, 4000)
  const exited = hold.then(res => ({ res, at: Date.now() }))
  await holding(board)
  isBusy = true
  board.queue('m-slow')
  const { res, at } = await exited
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  // The board works through what the hold left in its line.
  const messageRequests = () => board.requests.filter(one => one.path.startsWith('/api/messages/')).length
  for (const until = Date.now() + 8000; (board.log.length < messageRequests() || board.log.some(one => one.repliedAt === null)) && Date.now() < until;) await sleep(50)
  const claim = board.log.find(one => one.action === 'mailbox-turn' && one.actedAt - one.askedAt >= 500)
  const handBack = board.log.find(one => one.action === 'mailbox-release')
  assert.ok(claim && handBack, 'a take was acted on late and a claim was handed back')
  // The hook had stopped waiting and sent the hand-back before the board made the claim; the board handled the hand-back after it.
  assert.ok(board.requests.find(one => one.path.endsWith('/mailbox-release')).at < claim.actedAt, 'the hand-back was sent before the claim was made')
  assert.ok(handBack.actedAt >= claim.repliedAt, 'and handled after the claim')
  // The late reply was written while the hold still ran, to an asker that had gone.
  assert.ok(claim.repliedAt < at, 'the late reply came before the hold ended')
  assert.equal(claim.askerGone, true)
  assert.equal(board.one('m-slow').status, 'queued')
  assert.equal(board.calls.includes('mailbox-accept'), false)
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

test('grok hold asks the board for nothing but its looks at the mailbox, so a closed page does not end it', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 9000)
  await holding(board, 6000, 4)
  // The hold never asks whether a page is open: until the answer comes, the board saw only its looks at the mailbox. Closing
  // or hiding a page is therefore nothing it can react to; the real page's close and reopen is a live run (the validation note).
  assert.ok(board.requests.length >= 4)
  assert.deepEqual([...new Set(board.requests.map(one => one.path))], ['/api/messages/mailbox-turn'])
  assert.deepEqual([...new Set(board.calls)], ['mailbox-turn'])
  board.queue('m-reopened', 'After reopening')
  assert.match(JSON.parse((await hold).stdout.trim()).reason, /After reopening/)
}))

test('grok hold goes on through a board that is gone for two polls and takes the answer queued meanwhile', () => fixture(async f => {
  f.writeWaitingBlock()
  const first = await f.startBoard()
  const poll = 700
  const hold = f.run('StopHold', {}, 14000, { AGENT_BOARD_GROK_HOLD_POLL_MS: String(poll) })
  await holding(first)
  // The board stops right after a look: no server, no lock. The next two polls find nothing to read, take nothing and go on.
  await first.atLook(() => {})
  const t0 = Date.now()
  await sleep(100)
  await first.stop()
  await sleep(200)
  first.queue('m-after-restart', 'After restart')
  // The next board starts after two polls have passed and before the third (they fall 0.7, 1.4 and 2.1 s after the look).
  await sleep(1750 - (Date.now() - t0))
  assert.equal(hold.child.exitCode, null, 'two polls with no board do not end the hold')
  const second = await f.startBoard({ store: first.store })
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  assert.equal(JSON.parse(res.stdout.trim()).decision, 'block')
  assert.match(JSON.parse(res.stdout.trim()).reason, /After restart/)
  assert.equal(second.calls.filter(one => one === 'mailbox-accept').length, 1, 'accepted once')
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

test('grok Stop that finds the question waiting and no board holds nothing and says why', () => fixture(async f => {
  f.writeWaitingBlock()
  // No board has run yet (no messages folder): through the installed worker, which keeps the code in the hook log.
  const started = Date.now()
  const res = await f.run('StopHold', {}, 6000, {}, { worker: true })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.match(hookLog(f), /GROK_HOLD_NO_BOARD/)
  assert.ok(Date.now() - started < 4000, 'it ended at once, not at its deadline')
}))

test('grok hold ends after three polls in a row that cannot read the board lock', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  // A 600 ms poll, so two polls and three polls are told apart by time.
  const poll = 600
  const hold = f.run('StopHold', {}, 12000, { AGENT_BOARD_GROK_HOLD_POLL_MS: String(poll) })
  const exited = hold.then(res => ({ res, at: Date.now() }))
  await holding(board)
  // The lock goes during the board's handling of a look, so the next three polls are the first to find it missing.
  await board.atLook(() => rmSync(join(f.directory, 'server.lock')))
  const gone = Date.now()
  await sleep(2.5 * poll)
  assert.equal(hold.child.exitCode, null, 'two polls without the lock do not end it')
  const { res, at } = await exited
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.ok(at - gone < 4 * poll + 500, `ended ${at - gone} ms after the lock went, by its third miss and not its deadline`)
}))

test('grok hold ends within two polls once the board lock names a process that has ended', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 12000)
  const exited = hold.then(res => ({ res, at: Date.now() }))
  await holding(board)
  writeFileSync(join(f.directory, 'server.lock'), String(await endedPid()))
  const named = Date.now()
  const { res, at } = await exited
  assert.equal(res.stdout, '')
  assert.ok(at - named < 2 * 250 + 1000, `ended ${at - named} ms after the lock named an ended process`)
  // A Stop that finds the question waiting and that lock holds nothing, and says why.
  const declined = await f.run('StopHold')
  assert.equal(declined.stdout, '')
  assert.match(declined.stderr, /GROK_HOLD_NO_BOARD/)
  // An answer sent now waits for the floor.
  board.queue('m-after-stop')
  await sleep(300)
  assert.equal(board.one('m-after-stop').status, 'queued')
}))

test('grok hold counts a lock, a row and a list that fail in three polls in a row as one run of misses', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const poll = 700
  const hold = f.run('StopHold', {}, 12000, { AGENT_BOARD_GROK_HOLD_POLL_MS: String(poll) })
  const exited = hold.then(res => ({ res, at: Date.now() }))
  await holding(board)
  const lock = join(f.directory, 'server.lock'), list = join(f.env.GROK_HOME, 'active_sessions.json')
  const goodList = readFileSync(list, 'utf8')
  // Each of the next three polls (0.7, 1.4 and 2.1 s after the look) finds exactly one thing it cannot read, a different one each
  // time, and each is put right before the next poll comes.
  await board.atLook(() => rmSync(lock))
  const t0 = Date.now()
  await sleep(1050 - (Date.now() - t0))
  board.point()
  rmSync(f.progress)
  mkdirSync(f.progress)
  await sleep(1750 - (Date.now() - t0))
  rmSync(f.progress, { recursive: true })
  f.writeWaitingBlock()
  writeFileSync(list, '{ not json')
  await sleep(1950 - (Date.now() - t0))
  assert.equal(hold.child.exitCode, null, 'two polls that failed do not end it')
  const { res, at } = await exited
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.ok(at - t0 < 4 * poll + 500, `ended ${at - t0} ms after the first miss: by the third, not the deadline`)
  writeFileSync(list, goodList)
}))

test('grok hold starts counting again after a poll that read everything', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const poll = 700
  const hold = f.run('StopHold', {}, 14000, { AGENT_BOARD_GROK_HOLD_POLL_MS: String(poll) })
  await holding(board)
  const lock = join(f.directory, 'server.lock')
  // Two polls with no lock (0.7 and 1.4 s after the look), the lock back for one (2.1 s), two more with none (2.8 and 3.5 s), and
  // back again: four misses in all, but never three in a row.
  await board.atLook(() => rmSync(lock))
  const t0 = Date.now()
  await sleep(1750 - (Date.now() - t0))
  board.point()
  await sleep(2450 - (Date.now() - t0))
  rmSync(lock)
  await sleep(3850 - (Date.now() - t0))
  board.point()
  await sleep(4150 - (Date.now() - t0))
  assert.equal(hold.child.exitCode, null, 'it is still holding')
  board.queue('m-after-misses', 'After the misses')
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  assert.match(JSON.parse(res.stdout.trim()).reason, /After the misses/)
}))
