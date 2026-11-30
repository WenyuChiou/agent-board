import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { session, tsMod, sleep, fixture, claimsFile, savedClaims, holding, unlinkFails, endedPid, standIn, killed } from './helpers/grok-stop-hold.mjs'

// Grok Build's Stop hold (#1404): restarts, killed hooks, a refused acceptance, saved ACK codes, and where a hold ends: Grok's
// list of open windows, a Grok that has gone, /quit and a late start.

test('grok claim lost to a board restart reads Unsure', () => fixture(async f => {
  f.writeWaitingBlock()
  let accepts = 0, restarted = null
  // The board restarts between the claim and the acceptance, so the acceptance reaches the restarted board late.
  const board = await f.startBoard({ onAction: action => {
    if (action !== 'mailbox-accept') return undefined
    accepts++
    board.store = tsMod.restartMessages(board.store, Date.now())
    restarted = [board.one('m-restart').status, board.one('m-restart').error]
    return undefined
  } })
  board.queue('m-restart')
  const res = await f.run('StopHold')
  assert.equal(JSON.parse(res.stdout.trim()).decision, 'block')
  // Unsure from the restart; the late acceptance is then recorded, as for every mailbox (the answer did go in).
  assert.deepEqual(restarted, ['uncertain', 'BOARD_RESTARTED'])
  assert.equal(board.one('m-restart').status, 'accepted')
  assert.equal(accepts, 1, 'the acceptance is made once')
  // Never handed out again.
  const again = await f.run('StopHold', { lastAssistantMessage: 'No question here.' })
  assert.equal(again.stdout, '')
  assert.equal(accepts, 1)
  assert.equal(tsMod.takeMailboxMessage(board.store, 'grok', session, 'CLI', Date.now() + 1000, 43_200_000, '222222', 'b1b2c3d4e5f6').message, null)
}))

test('grok hold killed before a claim leaves the answer queued', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  // Grok runs the hook in a shell, which starts the hook worker, which starts the hold. Here only the shell at the top of that
  // chain is stopped: the worker lives on, and the hold, which its worker told of the shell, ends at its next check by itself.
  const hold = f.run('StopHold', {}, 9000, {}, { shell: true })
  await holding(board)
  hold.child.kill('SIGKILL')
  const started = Date.now()
  assert.equal((await hold).stdout, '')
  assert.ok(Date.now() - started < 4000)
  board.queue('m-after-kill')
  await sleep(300)
  assert.equal(board.one('m-after-kill').status, 'queued')
  const floor = await f.run('StopHold', { lastAssistantMessage: 'No question.' })
  assert.match(JSON.parse(floor.stdout.trim()).reason, /Blue please/)
}))

test('grok claim with its hook killed before the block reads Unsure', () => fixture(async f => {
  f.writeWaitingBlock()
  let hold
  // The board claims the answer for the waiting hold, and the hook is killed before the board's reply reaches it.
  const board = await f.startBoard({ beforeReply: (action, result) => { if (action === 'mailbox-turn' && result?.message) hold.child.kill('SIGKILL') } })
  hold = f.run('StopHold', {}, 9000)
  await holding(board)
  board.queue('m-lost')
  const res = await hold
  assert.equal(res.stdout, '', 'killed before the block')
  const pruned = tsMod.pruneMessages(board.store, Date.now() + tsMod.MAILBOX_LEASE_MS)
  const lost = pruned.messages.find(one => one.id === 'm-lost')
  assert.deepEqual([lost.status, lost.error], ['uncertain', 'HOLDER_LOST'])
  // Not sent again and not given back.
  assert.equal(tsMod.takeMailboxMessage(pruned, 'grok', session, 'CLI', Date.now() + 2 * tsMod.MAILBOX_LEASE_MS, 43_200_000, '111111', 'a1b2c3d4e5f6').message, null)
}))

test('grok hook killed after the block is never sent twice', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  // As installed, the hook worker writes the block to Grok and only then accepts it (#1886): here the worker dies in between.
  const dies = { worker: true, preload: `if (isWorker) {
  const write = process.stdout.write.bind(process.stdout)
  process.stdout.write = (chunk, ...rest) => String(chunk).includes('"decision":"block"') ? write(chunk, () => process.kill(process.pid, 'SIGKILL')) : write(chunk, ...rest)
}` }
  let hold = f.run('StopHold', {}, 9000, {}, dies)
  await holding(board)
  board.queue('m-printed')
  const res = await hold
  assert.equal(JSON.parse(res.stdout.trim()).decision, 'block')
  assert.notEqual(res.status, 0, 'the worker died after it wrote the block')
  assert.equal(board.calls.includes('mailbox-accept'), false, 'and before it accepted')
  const nonce = board.one('m-printed').nonce
  // Code saved: the next Stop that shows the ACK reads it.
  assert.deepEqual(savedClaims(f).map(one => one.nonce), [nonce])
  const next = await f.run('StopHold', { stopHookActive: true, lastAssistantMessage: `ACK ${nonce}\nBlue.` }, 6000, {}, { worker: true })
  assert.equal(next.stdout, '', 'never sent again')
  assert.equal(board.one('m-printed').status, 'acknowledged')
  // Code not saved (both of its files blocked): Unsure once the lease runs out, never sent again.
  mkdirSync(claimsFile(f), { recursive: true })
  mkdirSync(join(`${f.directory}-acks`, `${f.ownerHash}.json`), { recursive: true })
  hold = f.run('StopHold', {}, 9000, {}, dies)
  await holding(board)
  board.queue('m-unsaved')
  const cut = await hold
  assert.equal(JSON.parse(cut.stdout.trim()).decision, 'block')
  assert.equal(board.calls.includes('mailbox-accept'), false)
  const pruned = tsMod.pruneMessages(board.store, Date.now() + tsMod.MAILBOX_LEASE_MS)
  const unsaved = pruned.messages.find(one => one.id === 'm-unsaved')
  assert.deepEqual([unsaved.status, unsaved.error], ['uncertain', 'HOLDER_LOST'])
  assert.equal(tsMod.takeMailboxMessage(pruned, 'grok', session, 'CLI', Date.now() + 2 * tsMod.MAILBOX_LEASE_MS, 43_200_000, '333333', 'c1b2c3d4e5f6').message, null)
}))

test('grok ACK pass keeps a code another hold saved meanwhile', () => fixture(async f => {
  f.writeWaitingBlock()
  // While this Stop waits on the board's ACK, another window's hold saves the code of the next answer it handed over.
  const board = await f.startBoard({ onAction: action => {
    if (action === 'mailbox-ack') writeFileSync(claimsFile(f), JSON.stringify({ version: 1, claims: [...savedClaims(f), { id: 'm-other', nonce: 'abc123' }] }))
    return undefined
  } })
  board.queue('m-mine')
  assert.equal(JSON.parse((await f.run('StopHold')).stdout.trim()).decision, 'block')
  const nonce = board.one('m-mine').nonce
  await f.run('StopHold', { stopHookActive: true, lastAssistantMessage: `ACK ${nonce}\nBlue.` })
  assert.equal(board.one('m-mine').status, 'acknowledged')
  assert.deepEqual(savedClaims(f).map(one => one.id), ['m-other'])
}))

test('grok spent code that cannot be removed is reported', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-spent')
  assert.equal(JSON.parse((await f.run('StopHold')).stdout.trim()).decision, 'block')
  const saved = readFileSync(claimsFile(f), 'utf8')
  assert.equal(JSON.parse(saved).claims.length, 1)
  // Removing the file that holds the spent code fails (the outside fault, injected), so the code is still there.
  const res = await f.run('StopHold', { stopHookActive: true, lastAssistantMessage: 'No acknowledgement.' }, 6000, unlinkFails(claimsFile(f)))
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stderr, /ACK_CLAIM_UNSAVED/)
  assert.equal(readFileSync(claimsFile(f), 'utf8'), saved)
}))

test('two grok holds on one session hand an answer over once', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  // Two windows on one session, so Grok lists the session twice: this test process and a stand-in Grok.
  f.openWindow(process.pid, (await standIn(f)).pid)
  const holds = [f.run('StopHold', {}, 9000), f.run('StopHold', {}, 9000)]
  await holding(board, 6000, 4)
  board.queue('m-twice')
  // One hold takes it and exits; the other goes on holding with nothing to take, and is stopped here once a poll more has passed.
  const first = await Promise.race(holds)
  await holding(board)
  for (const hold of holds) hold.child.kill('SIGKILL')
  const outs = (await Promise.all(holds)).map(res => res.stdout.trim())
  assert.equal(outs.filter(text => text.includes('"block"')).length, 1)
  assert.match(first.stdout, /"block"/)
  assert.equal(board.one('m-twice').status, 'accepted')
}))

test('grok acceptance the board refuses is reported', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard({ onAction: action => action === 'mailbox-accept' ? { status: 500, body: { error: 'ACCEPT_FAIL_TEST' } } : undefined })
  board.queue('m-refused', 'Refused acceptance')
  const res = await f.run('StopHold')
  assert.equal(res.status, 0, res.stderr)
  assert.match(JSON.parse(res.stdout.trim()).reason, /Refused acceptance/)
  // Grok has the answer but the board did not record the hand-over, so it reads Unsure after its lease: the hook says why.
  assert.match(res.stderr, /mailbox failed \(ACCEPT_FAIL_TEST\)/)
  assert.notEqual(board.one('m-refused').status, 'accepted')
}))

test('grok session-end Stop keeps a queued answer', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 9000)
  await holding(board)
  // /quit during a hold: Grok takes its window off its list (live P8), and the hold ends at its next check, whether or not Grok
  // has stopped its hook yet.
  f.openWindow(null)
  const started = Date.now()
  assert.equal((await hold).stdout, '')
  assert.ok(Date.now() - started < 3500)
  board.queue('m-quit')
  const before = board.calls.length
  const res = await f.run('StopHold', { reason: 'shutdown' })
  assert.equal(res.stdout, '')
  assert.equal(board.calls.length, before, 'the shutdown Stop asks the board nothing')
  assert.equal(board.one('m-quit').status, 'queued')
  // The answer is kept for the session's next end_turn Stop.
  f.openWindow()
  const next = await f.run('StopHold')
  assert.match(JSON.parse(next.stdout.trim()).reason, /Blue please/)
}))

test('grok hold ends when Grok is gone and its hook worker lives', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  // A stand-in Grok, named by the window list; this test process plays the hook worker, which lives on.
  const grok = await standIn(f)
  f.openWindow(grok.pid)
  const first = f.run('StopHold', {}, 9000)
  await holding(board)
  board.queue('m-alive', 'While Grok runs')
  assert.match(JSON.parse((await first).stdout.trim()).reason, /While Grok runs/)
  const hold = f.run('StopHold', {}, 9000)
  await holding(board)
  await killed(grok)
  const started = Date.now()
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.ok(Date.now() - started < 3500)
  board.queue('m-gone')
  await sleep(300)
  assert.equal(board.one('m-gone').status, 'queued')
}))

test('grok hold with two windows listed for its session ends when one Grok has gone', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  // Two windows on one session: this test process stands in for the first, a stand-in Grok for the second. A hook cannot tell
  // which window started it, so the hook of the second must not go on waiting on the first window's live process.
  const grok = await standIn(f)
  f.openWindow(process.pid, grok.pid)
  const hold = f.run('StopHold', {}, 9000)
  await holding(board)
  await killed(grok)
  const started = Date.now()
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.ok(Date.now() - started < 3500)
  board.queue('m-other-window')
  await sleep(300)
  assert.equal(board.one('m-other-window').status, 'queued')
}))

test('grok hold ends when a window it holds for leaves the list while another stays', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const grok = await standIn(f)
  f.openWindow(process.pid, grok.pid)
  const hold = f.run('StopHold', {}, 9000)
  await holding(board)
  // One of the two windows is closed and Grok takes it off its list; the other stays open, and both processes live.
  f.openWindow(grok.pid)
  const started = Date.now()
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.ok(Date.now() - started < 3500)
  board.queue('m-left')
  await sleep(300)
  assert.equal(board.one('m-left').status, 'queued')
}))

test('grok hold is not stopped by the entry of a window that has ended', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  // A window that crashed leaves its entry behind; the hold is for the window open now.
  f.openWindow(await endedPid(), process.pid)
  const hold = f.run('StopHold', {}, 9000)
  await holding(board)
  board.queue('m-past-leftover', 'Past the leftover')
  assert.match(JSON.parse((await hold).stdout.trim()).reason, /Past the leftover/)
}))

test('grok run with no open window takes a queued answer but never holds', () => fixture(async f => {
  // A `-p` run is not on Grok's window list.
  f.writeWaitingBlock()
  f.openWindow(null)
  const board = await f.startBoard()
  board.queue('m-single', 'Answer for a single run')
  const taken = await f.run('StopHold')
  assert.match(JSON.parse(taken.stdout.trim()).reason, /Answer for a single run/)
  // A hold looks at the mailbox every poll until its deadline; this run looks once and leaves.
  const looks = () => board.calls.filter(one => one === 'mailbox-turn').length
  const before = looks()
  const idle = await f.run('StopHold', {}, 9000)
  assert.equal(idle.status, 0, idle.stderr)
  assert.equal(idle.stdout, '')
  assert.equal(looks() - before, 1, 'no hold')
  // The question waits and nothing holds it: the hook says why.
  assert.match(idle.stderr, /GROK_HOLD_NO_WINDOW/)
}))

test('grok hold whose shell started late ends before Grok stops it', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  // Grok counts its timeout from when it started the hook's shell, which a slow start passes on as --hook-started. Counted
  // from there, Grok's timeout is about 4 s away, while the deadline the hold was given is 20 s away.
  const started = Date.now()
  const hold = f.run('StopHold', {}, 20000, {}, { started: started - tsMod.hookTimeout('grok', 'StopHold') + 60_000 + 4000 })
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.ok(board.calls.filter(one => one === 'mailbox-turn').length >= 2, 'it held')
  assert.ok(Date.now() - started < 7000, 'ended by the shell start, not by the deadline it was given')
  board.queue('m-late-start')
  await sleep(300)
  assert.equal(board.one('m-late-start').status, 'queued')
}))
