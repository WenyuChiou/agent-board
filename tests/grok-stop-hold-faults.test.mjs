import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { session, tsMod, sleep, fixture, claimsFile, savedClaims, holding, unlinkFails, endedPid, standIn, killed, hookLog, looks, readLog, polls } from './helpers/grok-stop-hold.mjs'

// Grok Build's Stop hold (#1404): restarts, killed hooks, a refused acceptance, saved ACK codes, and where a hold ends: Grok's
// list of open windows, a Grok that has gone, /quit and a late start. Which Grok may take at all: tests/grok-stop-hold-gate.test.mjs.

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
  // Never handed out again. The row still waits, so this Stop holds until 1.3 s before its deadline: 4 s, not the default 6 s,
  // leaves it 2.7 s, twice the longest a Windows CI run took from a hook's start to its first take (1.27 s), and a few polls
  // (#2402). The store's own take below checks the same without a hook.
  const again = await f.run('StopHold', { lastAssistantMessage: 'No question here.' }, 4000)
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
  // Removing the file that holds the spent code fails (the outside fault, injected), so the code is still there; the hook worker
  // keeps the code in the hook log, after the hold's own event (#2392).
  const res = await f.run('StopHold', { stopHookActive: true, lastAssistantMessage: 'No acknowledgement.' }, 6000, unlinkFails(claimsFile(f)), { worker: true })
  assert.equal(res.status, 0, res.stderr)
  assert.match(hookLog(f), /^\S+ grok StopHold ACK_CLAIM_UNSAVED$/m)
  assert.equal(readFileSync(claimsFile(f), 'utf8'), saved)
}))

test('two grok holds on one session, each started by its own listed window, hand an answer over once', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  // Two windows on one session, so Grok lists the session twice. Each is a stand-in Grok that starts its own shell and enters the
  // shell's row itself, so each hold is the owner of the window that started it.
  f.openWindow(null)
  const holds = [f.run('StopHold', {}, 15000, {}, { grok: true }), f.run('StopHold', {}, 15000, {}, { grok: true })]
  await holding(board, 12000, 6)
  // Neither is refused: both are still holding after several polls, and neither has written a code.
  assert.deepEqual(holds.map(hold => hold.child.exitCode), [null, null])
  assert.doesNotMatch(hookLog(f), /GROK_/)
  board.queue('m-one', 'First answer')
  // One hold takes it and exits with one block; the other goes on holding.
  const first = await Promise.race(holds)
  assert.equal(first.stdout.trim().split('\n').length, 1, 'one block')
  assert.match(first.stdout, /First answer/)
  for (const until = Date.now() + 8000; board.one('m-one').status !== 'accepted' && Date.now() < until;) await sleep(50)
  assert.equal(board.one('m-one').status, 'accepted')
  assert.equal(board.log.filter(one => one.action === 'mailbox-turn' && one.gave === 'm-one').length, 1, 'the board gave the answer to one hold')
  assert.equal(board.calls.filter(one => one === 'mailbox-accept').length, 1, 'accepted once')
  const other = holds.find(hold => hold.child.exitCode === null)
  assert.ok(other, 'the other hold is still holding')
  // Still looking, not only alive: only the other hold is left to look.
  await holding(board, 6000, 2)
  // A second answer goes in through the other window's hold, which shows that it owns a hold that can take.
  board.queue('m-two', 'Second answer')
  const second = await other
  assert.match(JSON.parse(second.stdout.trim()).reason, /Second answer/)
  assert.equal(board.one('m-two').status, 'accepted')
  assert.doesNotMatch(hookLog(f), /GROK_/)
}))

test('grok acceptance the board refuses is reported', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard({ onAction: action => action === 'mailbox-accept' ? { status: 500, body: { error: 'ACCEPT_FAIL_TEST' } } : undefined })
  board.queue('m-refused', 'Refused acceptance')
  const res = await f.run('StopHold', {}, 6000, {}, { worker: true })
  assert.equal(res.status, 0, res.stderr)
  assert.match(JSON.parse(res.stdout.trim()).reason, /Refused acceptance/)
  // Grok has the answer but the board did not record the hand-over, so it reads Unsure after its lease: the worker logs why.
  assert.match(hookLog(f), /HOOK_ACCEPT_FAILED/)
  assert.notEqual(board.one('m-refused').status, 'accepted')
  // The lease then runs out: the card reads Unsure (HOLDER_LOST), and it is never handed out again.
  const pruned = tsMod.pruneMessages(board.store, Date.now() + tsMod.MAILBOX_LEASE_MS)
  const refused = pruned.messages.find(one => one.id === 'm-refused')
  assert.deepEqual([refused.status, refused.error], ['uncertain', 'HOLDER_LOST'])
  assert.equal(tsMod.takeMailboxMessage(pruned, 'grok', session, 'CLI', Date.now() + 2 * tsMod.MAILBOX_LEASE_MS, 43_200_000, '444444', 'd1b2c3d4e5f6').message, null)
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
  // The chain as Grok runs it, a stand-in Grok → shell → hook worker → board script, and the system's own process table: the
  // hold finds its Grok above it.
  const real = { AGENT_BOARD_TEST_PROCESS_TABLE: '' }
  const first = f.run('StopHold', {}, 15000, real, { grok: true })
  await holding(board, 12000)
  board.queue('m-alive', 'While Grok runs')
  assert.match(JSON.parse((await first).stdout.trim()).reason, /While Grok runs/)
  // Grok goes; its shell and the hook worker live on, and the hold ends at its next check.
  const hold = f.run('StopHold', {}, 15000, real, { grok: true })
  await holding(board, 12000)
  await killed(hold.child)
  const started = Date.now()
  const res = await hold
  assert.equal(res.stdout, '')
  assert.ok(Date.now() - started < 4000)
  board.queue('m-gone')
  await sleep(300)
  assert.equal(board.one('m-gone').status, 'queued')
}))

// Ends a stand-in Grok from inside the board's handling, the board's reply held until this test process has reaped it, so the
// hook, which reads the reply well inside its 150 ms wait, finds Grok ended. The stand-in is this process's child: killed but
// not yet reaped it is a zombie that still answers signal 0, and this process reaps only from its event loop, so a wait that
// spins here never sees it end, and on a busy machine the hook could read the reply before the reaping and find Grok alive (#2093).
const endNow = child => killed(child)

// Waits for the hook worker to log that it gave a claim back because its Grok had gone (the run itself ends with Grok).
const goneLogged = async f => {
  const until = Date.now() + 8000
  while (!/GROK_GONE_GIVEN_BACK/.test(hookLog(f)) && Date.now() < until) await sleep(50)
  assert.match(hookLog(f), /GROK_GONE_GIVEN_BACK/)
}

test('grok hold whose Grok exits while the board hands it an answer gives the claim back: the answer stays queued, never delivered', () => fixture(async f => {
  f.writeWaitingBlock()
  // The board claims the answer for the waiting hold, and Grok exits just before the board's reply reaches the hook, whose shell
  // and worker live on: nothing can receive the block, so the claim goes back. The hook has the answer in hand (a reply it
  // stopped waiting for is the deferred case, given back anyway).
  let hold
  const board = await f.startBoard({
    beforeReply: (action, result) => action === 'mailbox-turn' && result?.message ? endNow(hold.child) : undefined,
  })
  const real = { AGENT_BOARD_TEST_PROCESS_TABLE: '' }
  hold = f.run('StopHold', {}, 15000, real, { grok: true })
  await holding(board, 12000)
  board.queue('m-mid-take', 'Taken as Grok left')
  const res = await hold
  // The run ends with Grok; the hook worker, which lives on, logs why it gave the claim back once its script is done.
  await goneLogged(f)
  assert.equal(res.stdout, '', 'no block for a Grok that has gone')
  assert.ok(board.calls.includes('mailbox-release'), 'the claim was given back')
  assert.equal(board.calls.includes('mailbox-accept'), false, 'never accepted')
  assert.equal(board.one('m-mid-take').status, 'queued')
  assert.equal(board.log.find(one => one.gave === 'm-mid-take').askerGone, false, 'the hook had the answer in hand')
}))

test('grok run with no window whose Grok exits while the board hands it an answer gives the claim back', () => fixture(async f => {
  f.writeWaitingBlock()
  f.openWindow(null)
  let run
  const board = await f.startBoard({
    beforeReply: (action, result) => action === 'mailbox-turn' && result?.message ? endNow(run.child) : undefined,
  })
  board.queue('m-headless-gone', 'Taken as the run left')
  // A `-p` run is not on Grok's window list: a stand-in Grok that is not listed starts the hook's shell, and exits mid-take.
  run = f.run('StopHold', {}, 15000, { AGENT_BOARD_TEST_PROCESS_TABLE: '' }, { grok: true, listed: false })
  const res = await run
  await goneLogged(f)
  assert.equal(res.stdout, '', 'no block for a Grok that has gone')
  assert.ok(board.calls.includes('mailbox-release'), 'the claim was given back')
  assert.equal(board.calls.includes('mailbox-accept'), false, 'never accepted')
  assert.equal(board.one('m-headless-gone').status, 'queued')
  assert.equal(board.log.find(one => one.gave === 'm-headless-gone').askerGone, false, 'the hook had the answer in hand')
}))

test('grok hold whose own Grok has ended never takes for another window on its session', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-for-other', 'For the other window')
  // Two windows on the session: this test process (B, alive) and A, a stand-in Grok that starts the shell and is ended before the
  // board script reads anything. A's entry stays on the list; its shell and worker live on.
  const before = board.calls.length
  const hold = f.run('StopHold', {}, 12000, {}, { grok: true, gated: true })
  await f.shellOf(hold.child)
  await killed(hold.child)
  f.go()
  const res = await hold
  assert.equal(res.stdout, '', res.stderr)
  // It asked the board nothing, so the answer waits for the other window, and the hook log says why.
  assert.equal(board.calls.length - before, 0)
  assert.equal(board.one('m-for-other').status, 'queued')
  assert.match(hookLog(f), /GROK_NOT_OWNER/)
  assert.doesNotMatch(hookLog(f), /GROK_OWNER_UNKNOWN/)
}))

test('grok hold goes on when another window on its session leaves the list', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const other = await standIn(f)
  f.openWindow(process.pid, other.pid)
  const hold = f.run('StopHold', {}, 9000)
  await holding(board)
  // The other window is closed and Grok takes it off its list; the hold's own window stays.
  f.openWindow(process.pid)
  await holding(board)
  board.queue('m-stays', 'Own window stays')
  assert.match(JSON.parse((await hold).stdout.trim()).reason, /Own window stays/)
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

test('grok run with no window listed, started by a headless Grok, takes a queued answer once and never holds', () => fixture(async f => {
  f.writeWaitingBlock()
  f.openWindow(null)
  const board = await f.startBoard()
  board.queue('m-single', 'Answer for a single run')
  // A `-p` run is not on Grok's window list: a stand-in Grok that is not listed starts the hook's shell.
  const headless = { grok: true, listed: false }
  const taken = await f.run('StopHold', {}, 9000, {}, headless)
  assert.match(JSON.parse(taken.stdout.trim()).reason, /Answer for a single run/)
  // Its continuation Stop reads the ACK line.
  const nonce = board.one('m-single').nonce
  await f.run('StopHold', { stopHookActive: true, lastAssistantMessage: `ACK ${nonce}\nDone.` }, 9000, {}, headless)
  assert.equal(board.one('m-single').status, 'acknowledged')
  // With nothing queued it looks once and leaves (a hold looks every poll until its deadline), and logs nothing: no window is no fault.
  const before = looks(board)
  const idle = await f.run('StopHold', {}, 9000, {}, headless)
  assert.equal(idle.status, 0, idle.stderr)
  assert.equal(idle.stdout, '')
  assert.equal(looks(board) - before, 1, 'no hold')
  assert.equal(hookLog(f), '')
}))

test('grok hold whose shell started late ends before Grok stops it', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  // Grok counts its timeout from when it started the hook's shell, which the hold reads from the shell's row. A shell that started
  // hours ago cannot be made real, so the test gives its start (and its Grok's, before it) in the rows; the chain itself is real,
  // a stand-in Grok that starts the shell. Counted from that start, Grok's timeout is about 6 s away, while the deadline the hold
  // was given (from the worker's later start) is 20 s away.
  const started = Date.now()
  const shellStarted = started - tsMod.hookTimeout('grok', 'StopHold') + 60_000 + 6000
  const hold = f.run('StopHold', {}, 20000, {}, { grok: true, gated: true })
  const shell = await f.shellOf(hold.child)
  const table = f.env.AGENT_BOARD_TEST_PROCESS_TABLE
  writeFileSync(table, `${readFileSync(table, 'utf8').split(/\r?\n/).filter(Boolean).map(line => {
    const [pid, ppid] = line.split(/\s+/).map(Number)
    return pid === shell ? `${pid} ${ppid} ${shellStarted}` : pid === hold.child.pid ? `${pid} ${ppid} ${shellStarted - 1000}` : line
  }).join('\n')}\n`)
  f.go()
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.ok(looks(board) >= 2, 'it held')
  // The hold starts no poll with under 1.3 s left, so its last look comes 1.3 s or a little more before its end, counted from the
  // shell's start (1.5 s locally); the deadline it was given is 20 s away, so a look that late is not the deadline's. The bounds
  // leave a second for a slow runner either way, and an end counted 2 s off either way falls outside them.
  const end = shellStarted + tsMod.hookTimeout('grok', 'StopHold') - 60_000
  const lastLook = board.log.filter(one => one.action === 'mailbox-turn').at(-1).askedAt
  assert.ok(end - lastLook >= 500 && end - lastLook <= 2500, `the last look came ${end - lastLook} ms before the end counted from the shell's start`)
  assert.ok(Date.now() - started < 10000, 'ended by the shell start, not by the deadline it was given')
  board.queue('m-late-start')
  await sleep(300)
  assert.equal(board.one('m-late-start').status, 'queued')
}))

test('grok hold ends after three polls in a row that cannot read its row', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  // The fixture's 250 ms poll: the test changes nothing between polls, so it needs no longer one (#2402).
  const hold = f.run('StopHold', {}, 12000, readLog(f))
  const ended = hold.then(res => ({ res, at: Date.now() }))
  await holding(board)
  // progress.md cannot be read from the board's next look on (a folder stands where it was): the next polls each miss.
  await board.atLook(() => { rmSync(f.progress); mkdirSync(f.progress) })
  const lookedAt = looks(board)
  const { res, at } = await ended
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  // Exactly three polls could not read the row, the last three polls there were, and every other poll read it: the hold ended by
  // its third miss, not its second or its fourth, and not at its deadline.
  const all = polls(f)
  const failed = all.filter(one => one.row !== 'ok')
  assert.equal(failed.length, 3)
  assert.deepEqual(all.slice(-3), failed)
  assert.ok(all.slice(0, -3).length >= 1 && all.slice(0, -3).every(one => one.row === 'ok'))
  const last = all.at(-1)
  assert.ok(at - last.at >= 0 && at - last.at <= 2500, `ended ${at - last.at} ms after its third missed poll began`)
  assert.ok(hold.deadline - at >= 2500, `ended ${hold.deadline - at} ms before its deadline`)
  // A poll that cannot read the row takes nothing: no look after the one that found it gone.
  assert.equal(looks(board), lookedAt)
  board.queue('m-miss')
  await sleep(300)
  assert.equal(board.one('m-miss').status, 'queued')
}))
