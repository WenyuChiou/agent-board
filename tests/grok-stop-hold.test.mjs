import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { sleep, fixture, savedClaims, holding, endedPid, hookLog, looks, readLog, polls, isFull, untilPolls, stepTimes, tsMod } from './helpers/grok-stop-hold.mjs'

// Grok Build's Stop hold (#1404): the hold, the continuation, the floor and the board's side (its page, its lock, the row the
// hold waits on). Faults, Grok's windows, /quit and a late start: tests/grok-stop-hold-faults.test.mjs.

test('grok hold waits without holding a claim', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 8000)
  let early = ''
  hold.child.stdout.on('data', chunk => { early += chunk })
  await holding(board)
  // At least two looks, and no output yet: it is still holding, and it has printed nothing.
  assert.equal(board.store.messages.length, 0)
  assert.equal(hold.child.exitCode, null)
  assert.equal(early, '', 'no output while nothing is queued')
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
  let savedAtAccept = null, wroteBeforeAccept = null
  // The worker leaves a mark the moment it writes the block to Grok; the board looks for it when the acceptance arrives.
  const marker = join(f.home, 'block-written')
  const board = await f.startBoard({ onAction: action => {
    if (action === 'mailbox-accept') { savedAtAccept = savedClaims(f).map(one => [one.id, one.nonce]); wroteBeforeAccept = existsSync(marker) }
  } })
  // As setup installs it: the hook worker writes the block to Grok, and only then accepts it (#1886).
  const preload = `if (isWorker) {
  const write = process.stdout.write.bind(process.stdout)
  process.stdout.write = (chunk, ...rest) => { if (String(chunk).includes('"decision":"block"')) fs.writeFileSync(${JSON.stringify(marker)}, ''); return write(chunk, ...rest) }
}`
  const hold = f.run('StopHold', {}, 9000, {}, { worker: true, preload })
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
  assert.equal(board.calls.filter(one => one === 'mailbox-accept').length, 1, 'accepted once')
  // The take names its claim (twelve hex characters, the hook's own name for it).
  const claim = board.log.find(one => one.action === 'mailbox-turn' && one.gave === 'm-one')
  assert.match(claim.ref, /^[0-9a-f]{12}$/)
  assert.equal(claim.before['m-one'], 'queued')
  // The block was written to Grok first, and the acceptance came after it.
  assert.equal(wroteBeforeAccept, true)
  // The code was kept for the next Stop before the board took the acceptance.
  assert.deepEqual(savedAtAccept, [['m-one', nonce]])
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
  assert.deepEqual(savedClaims(f).map(one => one.id), ['m-noack'])
  // A reply with no ACK line spends the claim; the card stays Delivered.
  await f.run('StopHold', { stopHookActive: true, lastAssistantMessage: 'No acknowledgement here' })
  assert.equal(board.one('m-noack').status, 'accepted')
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
  const row = readFileSync(f.progress, 'utf8')
  assert.match(row, /state=waiting/)
  assert.match(row, /^- \[\?\] /m)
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
  const hold = f.run('StopHold', {}, 9000, readLog(f))
  await holding(board)
  // A prompt typed during the hold runs its hook: the row turns working, so the hold lets go with nothing taken.
  const typed = await f.run('UserPromptSubmit', {})
  const pollsBefore = polls(f).length
  assert.equal(typed.status, 0, typed.stderr)
  assert.match(readFileSync(f.progress, 'utf8'), /state=working/)
  assert.equal(typed.stdout.includes('block'), false)
  const res = await hold
  assert.equal(res.stdout.trim(), '')
  // At most two polls after the prompt hook returned: the one that was under way, and the next, which reads the row.
  assert.ok(polls(f).length - pollsBefore <= 2, `${polls(f).length - pollsBefore} polls after the prompt hook`)
  const after = looks(board)
  await sleep(700)
  assert.equal(looks(board), after, 'no look after it ended')
  // An answer sent now waits: the prompt hook of the next typed turn does not take it either.
  board.queue('m-prompt')
  const logged = board.log.length
  const again = await f.run('UserPromptSubmit', {})
  assert.equal(again.status, 0, again.stderr)
  assert.equal(again.stdout.includes('block'), false)
  assert.ok(board.log.slice(logged).every(one => one.gave === null && one.changed !== true), 'the prompt hook took nothing and changed nothing')
  assert.equal(board.one('m-prompt').status, 'queued')
  // That turn's end takes it.
  const floor = await f.run('StopHold', { lastAssistantMessage: 'No question.' })
  assert.match(JSON.parse(floor.stdout.trim()).reason, /Blue please/)
  assert.equal(board.one('m-prompt').status, 'accepted')
}))

test('grok hold exits about 1.3 s before its deadline and takes nothing after', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 3500, readLog(f))
  const { res, at } = await hold.then(res => ({ res, at: Date.now() }))
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.ok(looks(board) >= 3, 'it held')
  // It starts no poll with under STEP_END_MIN_MS (1.3 s) left: each poll's first read, the window list, is made at least 1.25 s
  // before the hold's own deadline (the check is 1300 ms, read in the same process a moment later), and it held for at least three.
  assert.ok(polls(f).length >= 3, `${polls(f).length} polls`)
  for (const poll of polls(f)) assert.ok(hold.deadline - poll.at >= 1250, `a poll began ${hold.deadline - poll.at} ms before the deadline`)
  // It exits between 1.0 and 1.6 s before that deadline.
  assert.ok(hold.deadline - at >= 1000 && hold.deadline - at <= 1600, `ended ${hold.deadline - at} ms before its deadline`)
  // An answer sent after that waits, and the next end_turn Stop takes it.
  board.queue('m-too-late')
  await sleep(300)
  assert.equal(board.one('m-too-late').status, 'queued')
  const floor = await f.run('StopHold', { lastAssistantMessage: 'No question.' })
  assert.equal(floor.stdout.trim().split('\n').length, 1, 'one block')
  assert.match(JSON.parse(floor.stdout.trim()).reason, /Blue please/)
  assert.equal(board.one('m-too-late').status, 'accepted')
}))

test('grok hold whose claim the board answers late hands it back and takes it at the next look', () => fixture(async f => {
  f.writeWaitingBlock()
  // The board acts on the take at once, so it claims the answer, and its reply comes 1900 ms later, once. The hold waits at most
  // 1500 ms for a reply, then hands the claim back (#990, #2060) on a request of its own.
  let isSlow = false
  const board = await f.startBoard({ replyDelay: (action, result) => action === 'mailbox-turn' && result?.message && isSlow ? (isSlow = false, 1900) : 0 })
  const hold = f.run('StopHold', {}, 9000)
  await holding(board)
  isSlow = true
  board.queue('m-slow')
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  // The board works through what the hold left in its line.
  const messageRequests = () => board.requests.filter(one => one.path.startsWith('/api/messages/')).length
  for (const until = Date.now() + 8000; (board.log.length < messageRequests() || board.log.some(one => one.repliedAt === null)) && Date.now() < until;) await sleep(50)
  // 1. The first take that gave a message claimed it (uncertain after the act), and its reply came 1800 ms or more after the act, to an asker that had gone.
  const claim = board.log.find(one => one.action === 'mailbox-turn' && one.gave !== null)
  assert.equal(claim.gave, 'm-slow')
  assert.match(claim.ref, /^[0-9a-f]{12}$/)
  assert.equal(claim.after['m-slow'], 'uncertain')
  assert.ok(claim.repliedAt - claim.actedAt >= 1800, `the reply came ${claim.repliedAt - claim.actedAt} ms after the act`)
  assert.equal(claim.askerGone, true)
  // 2. The hook handed that claim back, under its name, after the claim and before the late reply: Unsure before, Queued after.
  const handBack = board.log.find(one => one.action === 'mailbox-release' && one.ref === claim.ref)
  assert.ok(handBack, 'the claim was handed back by its name')
  assert.ok(handBack.askedAt > claim.actedAt && handBack.actedAt < claim.repliedAt, 'the hand-back came while the reply was late')
  assert.equal(handBack.before['m-slow'], 'uncertain')
  assert.equal(handBack.after['m-slow'], 'queued')
  // 3. The hold's next look took it: one block with the answer, one acceptance.
  // The board's log is in the order it took the requests up, so the first look after the hand-back is the hold's next one.
  const next = board.log.slice(board.log.indexOf(handBack) + 1).find(one => one.action === 'mailbox-turn')
  assert.ok(next, 'the hold looked again after the hand-back')
  assert.equal(next.gave, 'm-slow', 'the first look after the hand-back took the answer')
  assert.equal(res.stdout.trim().split('\n').length, 1, 'one block')
  assert.match(JSON.parse(res.stdout.trim()).reason, /Blue please/)
  assert.equal(board.calls.filter(one => one === 'mailbox-accept').length, 1, 'accepted once')
  assert.equal(board.one('m-slow').status, 'accepted')
  // 4. A board too slow to answer writes no code.
  assert.doesNotMatch(res.stderr, /AGENT_BOARD_HOOK_CODE/)
}))

test('grok hold whose take a busy board acts on late claims nothing', () => fixture(async f => {
  f.writeWaitingBlock()
  // A busy board: one request at a time, in the order they come, and each look at the mailbox acted on 1900 ms after its turn
  // (set once the answer is queued). The hold waits at most 1500 ms for a reply and hands back what it may have claimed on a
  // request of its own, which the busy board handles after the take. The take's time to act is over by then, so the board
  // refuses it (its own rule, tests/messaging.test.mjs): nothing is claimed.
  let isBusy = false
  const board = await f.startBoard({ serial: true, actDelay: action => action === 'mailbox-turn' && isBusy ? 1900 : 0 })
  const hold = f.run('StopHold', {}, 4500)
  await holding(board)
  isBusy = true
  board.queue('m-slow')
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  // The board works through what the hold left in its line.
  const messageRequests = () => board.requests.filter(one => one.path.startsWith('/api/messages/')).length
  for (const until = Date.now() + 8000; (board.log.length < messageRequests() || board.log.some(one => one.repliedAt === null)) && Date.now() < until;) await sleep(50)
  const late = board.log.filter(one => one.action === 'mailbox-turn' && one.actedAt - one.askedAt >= 1800)
  const handBacks = board.log.filter(one => one.action === 'mailbox-release')
  assert.ok(late.length >= 1, 'a take was acted on late')
  assert.ok(handBacks.length >= 1, 'the hook handed a claim back')
  // Every take acted on late gave nothing and changed nothing, and so did every hand-back.
  for (const one of late) { assert.equal(one.gave, null); assert.equal(one.changed, false) }
  for (const one of handBacks) assert.equal(one.changed, false)
  assert.equal(board.one('m-slow').status, 'queued')
  assert.equal(board.calls.includes('mailbox-accept'), false)
  assert.doesNotMatch(res.stderr, /AGENT_BOARD_HOOK_CODE/)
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

test('grok hold goes on through a board that is gone for two polls and takes the answer queued meanwhile', t => fixture(async f => {
  f.writeWaitingBlock()
  const first = await f.startBoard()
  const poll = 700
  const hold = f.run('StopHold', {}, 14000, { AGENT_BOARD_GROK_HOLD_POLL_MS: String(poll), ...readLog(f) })
  await holding(first)
  // The board stops right after a look: no server, no lock, and the answer queued next goes where the real board keeps its store,
  // messages.json, which a hook that finds no live lock would take from.
  let lookAt = 0
  await first.atLook(() => { lookAt = Date.now() })
  await first.stop()
  const stopped = Date.now()
  first.queue('m-after-restart', 'After restart')
  const bytes = readFileSync(first.storeFile)
  // The hold's own reads show two polls that could not read the lock; the next board starts before the third.
  const failed = all => all.filter(one => one.lock !== undefined && one.lock !== 'ok')
  await untilPolls(f, all => failed(all).length >= 2)
  assert.equal(failed(polls(f)).length, 2, 'two polls with no lock')
  assert.equal(hold.child.exitCode, null, 'two polls with no board do not end the hold')
  // It took nothing in them: the file is as it was and its message is still queued.
  assert.deepEqual(readFileSync(first.storeFile), bytes)
  assert.equal(first.saved().messages.find(one => one.id === 'm-after-restart').status, 'queued')
  const second = await f.startBoard({ store: first.saved() })
  stepTimes(t, f, [[lookAt, stopped], [failed(polls(f))[1].at, Date.now()]])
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
  const hold = f.run('StopHold', {}, 9000, readLog(f))
  await holding(board)
  // The question was settled in Grok itself and the row went back to working: the hold reads the row at every poll.
  writeFileSync(f.progress, readFileSync(f.progress, 'utf8').replace('state=waiting', 'state=working').replace('- [?] Blue or green?', '- [~] Blue chosen'))
  const pollsBefore = polls(f).length
  const started = Date.now()
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  // At most two polls after the change: the one that was under way, and the next, which reads the row.
  assert.ok(polls(f).length - pollsBefore <= 2, `${polls(f).length - pollsBefore} polls after the row stopped waiting`)
  assert.ok(Date.now() - started < 5000)
  board.queue('m-settled')
  await sleep(300)
  assert.equal(board.one('m-settled').status, 'queued')
}))

test('grok Stop that finds the question waiting and no board holds nothing and says why', () => fixture(async f => {
  f.writeWaitingBlock()
  // No board has run yet (no messages folder): through the installed worker, which keeps the code in the hook log.
  assert.equal(existsSync(f.directory), false)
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
  // The fixture's 250 ms poll: the test changes nothing between polls, so it needs no longer one (#2402).
  const hold = f.run('StopHold', {}, 12000, readLog(f))
  const ended = hold.then(res => ({ res, at: Date.now() }))
  await holding(board)
  // The lock goes during the board's handling of a look, so the next polls are the first to find it missing.
  await board.atLook(() => rmSync(join(f.directory, 'server.lock')))
  const requests = board.requests.length
  const { res, at } = await ended
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  // Exactly three polls could not read the lock, the last three polls there were, and every other poll read it: the hold ended by
  // its third miss, not its second or its fourth, and not at its deadline.
  const all = polls(f)
  const failed = all.filter(one => one.lock !== 'ok')
  assert.equal(failed.length, 3)
  assert.deepEqual(all.slice(-3), failed)
  assert.ok(all.slice(0, -3).length >= 1 && all.slice(0, -3).every(one => one.lock === 'ok'))
  // It ended with that third miss, soon after the poll began, and long before its deadline.
  const last = all.at(-1)
  assert.ok(at - last.at >= 0 && at - last.at <= 2500, `ended ${at - last.at} ms after its third missed poll began`)
  assert.ok(hold.deadline - at >= 2500, `ended ${hold.deadline - at} ms before its deadline`)
  // After the lock went the board was asked nothing.
  assert.equal(board.requests.length, requests)
}))

test('grok hold ends within two polls once the board lock names a process that has ended', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 12000, readLog(f))
  await holding(board)
  writeFileSync(join(f.directory, 'server.lock'), String(await endedPid()))
  const pollsBefore = polls(f).length
  const res = await hold
  assert.equal(res.stdout, '')
  // At most two polls after the lock named the ended process: the one under way, and the next, which ends the hold.
  assert.ok(polls(f).length - pollsBefore <= 2, `${polls(f).length - pollsBefore} polls after the lock named an ended process`)
  // A Stop that finds the question waiting and that lock holds nothing, and says why.
  const declined = await f.run('StopHold')
  assert.equal(declined.stdout, '')
  assert.match(declined.stderr, /GROK_HOLD_NO_BOARD/)
  // An answer sent now waits for the floor.
  board.queue('m-after-stop')
  await sleep(300)
  assert.equal(board.one('m-after-stop').status, 'queued')
}))

test('grok hold counts a lock, a row and a list that fail in three polls in a row as one run of misses', t => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 12000, { AGENT_BOARD_GROK_HOLD_POLL_MS: '700', ...readLog(f) })
  const ended = hold.then(res => ({ res, at: Date.now() }))
  await holding(board)
  const lock = join(f.directory, 'server.lock'), list = join(f.env.GROK_HOME, 'active_sessions.json')
  // Each of the next three polls finds exactly one thing it cannot read, a different one each time; the test moves on when the
  // hold's own reads show the poll, and puts that thing right before the next poll comes.
  await board.atLook(() => rmSync(lock))
  const base = polls(f).length
  await untilPolls(f, all => all.length > base && isFull(all[base]))
  board.point()
  rmSync(f.progress)
  mkdirSync(f.progress)
  const steps = [[polls(f)[base].at, Date.now()]]
  await untilPolls(f, all => all.length > base + 1 && isFull(all[base + 1]))
  rmSync(f.progress, { recursive: true })
  f.writeWaitingBlock()
  writeFileSync(list, '{ not json')
  steps.push([polls(f)[base + 1].at, Date.now()])
  await untilPolls(f, all => all.length > base + 2 && isFull(all[base + 2]))
  stepTimes(t, f, steps)
  const { res, at } = await ended
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  // Exactly three polls after the lock went: the first could not read the lock, the second the row, the third read all three
  // files and found the list malformed. The hold ended by the third, not by the second, the fourth or its deadline.
  const run = polls(f).slice(base)
  assert.equal(run.length, 3)
  assert.deepEqual([run[0].list, run[0].row], ['ok', 'ok'])
  assert.notEqual(run[0].lock, 'ok')
  assert.deepEqual([run[1].list, run[1].lock], ['ok', 'ok'])
  assert.notEqual(run[1].row, 'ok')
  assert.deepEqual([run[2].list, run[2].lock, run[2].row], ['ok', 'ok', 'ok'])
  const last = run[2]
  assert.ok(at - last.at >= 0 && at - last.at <= 2500, `ended ${at - last.at} ms after its third missed poll began`)
  assert.ok(hold.deadline - at >= 2500, `ended ${hold.deadline - at} ms before its deadline`)
}))

test('grok hold starts counting again after a poll that read everything', t => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 14000, { AGENT_BOARD_GROK_HOLD_POLL_MS: '700', ...readLog(f) })
  await holding(board)
  const lock = join(f.directory, 'server.lock')
  // Two polls with no lock, one with it back, two more with none, and one with it back again: four misses in all, but never three
  // in a row. Each step waits for the hold's own reads to show the poll before it, so no sleep has to line up with a poll.
  await board.atLook(() => rmSync(lock))
  const base = polls(f).length
  const seen = at => untilPolls(f, all => all.length > base + at && isFull(all[base + at]))
  // Each step's time, from the start of the poll it waits on to its change, goes to the diagnostic below.
  const step = at => [polls(f)[base + at].at, Date.now()]
  await seen(1)
  board.point()
  const steps = [step(1)]
  await seen(2)
  rmSync(lock)
  steps.push(step(2))
  await seen(4)
  board.point()
  steps.push(step(4))
  await seen(5)
  stepTimes(t, f, steps)
  const run = polls(f).slice(base, base + 6)
  assert.deepEqual(run.map(one => one.lock === 'ok'), [false, false, true, false, false, true])
  assert.ok(run.every(one => one.list === 'ok' && one.row === 'ok'))
  assert.equal(hold.child.exitCode, null, 'it is still holding')
  board.queue('m-after-misses', 'After the misses')
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  assert.match(JSON.parse(res.stdout.trim()).reason, /After the misses/)
}))

test('grok hold delivers an answer when the board answers each take 600 ms late (#2060)', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard({ replyDelay: action => action === 'mailbox-turn' ? 600 : 0 })
  const hold = f.run('StopHold', {}, 6000, {}, { worker: true })
  await holding(board, 6000, 1)
  board.queue('m-slow-board', 'Slow board answer')
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  const out = JSON.parse(res.stdout.trim())
  assert.equal(out.decision, 'block')
  assert.match(out.reason, /Slow board answer/)
  assert.equal(board.calls.filter(one => one === 'mailbox-accept').length, 1)
  assert.equal(board.calls.includes('mailbox-release'), false)
  assert.equal(board.one('m-slow-board').status, 'accepted')
  assert.doesNotMatch(res.stderr, /AGENT_BOARD_HOOK_CODE/)
}))

test('grok hold with under 2.8 s left bounds its take wait, sends nothing after its end, and hands the claim back (#2060)', () => fixture(async f => {
  f.writeWaitingBlock()
  const turnBodies = []
  const board = await f.startBoard({
    onAction: (action, body) => { if (action === 'mailbox-turn') turnBodies.push({ ref: body.ref, before: body.before }) },
    replyDelay: (action, result) => action === 'mailbox-turn' && result?.message ? 1200 : 0,
  })
  board.queue('m-short-left', 'Too late for hold')
  const hold = f.run('StopHold', {}, 2400)
  let endedAt = null
  const res = await hold.then(out => { endedAt = Date.now(); return out })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.ok(endedAt <= hold.deadline + 200, `hold ended ${endedAt - hold.deadline} ms past its deadline`)
  const messageRequests = () => board.requests.filter(one => one.path.startsWith('/api/messages/')).length
  for (const until = Date.now() + 8000; (board.log.length < messageRequests() || board.log.some(one => one.repliedAt === null)) && Date.now() < until;) await sleep(50)
  const claim = board.log.find(one => one.action === 'mailbox-turn' && one.gave === 'm-short-left')
  assert.ok(claim, 'the slow take still asked the board and claimed the queued message')
  assert.equal(claim.askerGone, true)
  const reqBody = turnBodies.find(one => one.ref === claim.ref)
  assert.ok(reqBody && typeof reqBody.before === 'number')
  const budgetedWait = reqBody.before - claim.askedAt
  assert.ok(budgetedWait > 250 && budgetedWait <= 1100, `expected take wait in (250, 1100] ms, got ${budgetedWait} ms`)
  assert.ok(reqBody.before <= hold.deadline - 1100, `expected request deadline to leave STEP_END_MIN_MS before hold end, diff=${hold.deadline - reqBody.before}`)
  const handBack = board.log.find(one => one.action === 'mailbox-release' && one.ref === claim.ref)
  assert.ok(handBack, 'the hold handed the timed-out claim back')
  assert.equal(handBack.before['m-short-left'], 'uncertain')
  assert.equal(handBack.after['m-short-left'], 'queued')
  assert.equal(board.one('m-short-left').status, 'queued')
  assert.equal(board.calls.includes('mailbox-accept'), false)
}))

test('a Codex Stop hook still gives up at 150 ms and hands the claim back when the board answers 600 ms late (#2060)', () => fixture(async f => {
  const codexSession = 'synthetic-codex-stop-session'
  const turnBodies = []
  const board = await f.startBoard({
    onAction: (action, body) => { if (action === 'mailbox-turn') turnBodies.push({ ref: body.ref, before: body.before }) },
    replyDelay: (action, result) => action === 'mailbox-turn' && result?.message ? 600 : 0,
  })
  const transcript = join(f.home, `rollout-2026-12-01T00-00-00-${codexSession}.jsonl`)
  writeFileSync(transcript, `${JSON.stringify({ type: 'session_meta', payload: { id: codexSession, originator: 'codex-tui' } })}\n`)
  const env = { ...f.env }
  delete env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE
  delete env.CODEX_DAEMON_SHUTDOWN_SOCKET
  const runCodex = payload => {
    let child
    return (async () => {
      try {
        child = spawn(process.execPath, [f.script, '--home', f.home, '--data-dir', f.root, '--progress-file', f.progress, '--agent', 'codex', '--codex-event', '--hook-deadline', String(Date.now() + 6000)], { cwd: f.home, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
        f.children.add(child)
        const done = new Promise((resolve, reject) => {
          let stdout = '', stderr = ''
          child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
          child.stdout.on('data', d => { stdout += d }); child.stderr.on('data', d => { stderr += d })
          child.on('error', reject)
          child.on('close', status => { f.children.delete(child); resolve({ status, stdout, stderr }) })
        })
        child.stdin.end(JSON.stringify({ session_id: codexSession, cwd: f.home, transcript_path: transcript, ...payload }))
        return await done
      } finally { try { child?.kill('SIGKILL') } catch {} }
    })()
  }
  assert.equal((await runCodex({ hook_event_name: 'UserPromptSubmit', turn_id: 'turn-1' })).status, 0)
  board.store = tsMod.enrollMailbox(board.store, 'codex', codexSession, tsMod.SURFACE_IDS.cli, Date.now(), 43_200_000)
  const target = board.store.mailboxes.find(one => one.agent === 'codex' && one.session === codexSession)
  board.store = tsMod.queueMessage(board.store, { id: 'm-codex-slow', target: target.id, turn: 'session', text: 'Codex answer' }, 'board', target, Date.now()).state
  const res = await runCodex({ hook_event_name: 'Stop', stop_hook_active: false, turn_id: 'turn-1', last_assistant_message: 'Done.' })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout.trim(), '')
  const messageRequests = () => board.requests.filter(one => one.path.startsWith('/api/messages/')).length
  for (const until = Date.now() + 8000; (board.log.length < messageRequests() || board.log.some(one => one.repliedAt === null)) && Date.now() < until;) await sleep(50)
  const claim = board.log.find(one => one.action === 'mailbox-turn' && one.gave === 'm-codex-slow')
  assert.ok(claim)
  assert.equal(claim.askerGone, true)
  const reqBody = turnBodies.find(one => one.ref === claim.ref)
  assert.ok(reqBody && typeof reqBody.before === 'number')
  assert.ok(reqBody.before - claim.askedAt <= 250, `expected Codex Stop board wait near 150 ms, got ${reqBody.before - claim.askedAt} ms`)
  const handBack = board.log.find(one => one.action === 'mailbox-release' && one.ref === claim.ref)
  assert.ok(handBack)
  assert.equal(handBack.before['m-codex-slow'], 'uncertain')
  assert.equal(handBack.after['m-codex-slow'], 'queued')
  assert.equal(board.one('m-codex-slow').status, 'queued')
  assert.equal(board.calls.includes('mailbox-accept'), false)
}))

test('grok hold releases a delayed polling take and prints nothing when the row leaves waiting during the wait (#2060)', () => fixture(async f => {
  f.writeWaitingBlock()
  let transitioned = false
  let releaseBusy = true
  const board = await f.startBoard({
    onAction: action => {
      if (action === 'mailbox-release' && releaseBusy) {
        releaseBusy = false
        return { status: 503, body: { error: 'MESSAGE_STORE_BUSY' } }
      }
    },
    beforeReply: (action, result) => {
      if (action === 'mailbox-turn' && result?.message?.id === 'm-new-turn' && !transitioned) {
        transitioned = true
        writeFileSync(f.progress, readFileSync(f.progress, 'utf8').replace('state=waiting', 'state=working').replace('- [?] Blue or green?', '- [~] Blue chosen'))
      }
    },
    replyDelay: (action, result) => action === 'mailbox-turn' && result?.message ? 600 : 0,
  })
  const hold = f.run('StopHold', {}, 9000)
  await holding(board)
  board.queue('m-new-turn', 'Stale hold answer')
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.equal(transitioned, true)
  assert.equal(board.calls.filter(one => one === 'mailbox-release').length, 2)
  assert.equal(board.calls.includes('mailbox-accept'), false)
  assert.equal(board.one('m-new-turn').status, 'queued')
}))
