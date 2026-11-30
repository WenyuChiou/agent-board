import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { session, tsMod, sleep, fixture, claimsFile, savedClaims, holding, unlinkFails } from './helpers/grok-stop-hold.mjs'

// Grok Build's Stop hold (#1404): restarts, killed hooks, a Grok that has gone and saved ACK codes.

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
  const hold = f.run('StopHold', {}, 9000)
  await holding(board)
  hold.child.kill('SIGKILL')
  await hold
  board.queue('m-after-kill')
  await sleep(1500)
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
  // As installed, the hook worker forwards the block to Grok and only then accepts it (#1886): here the worker dies in between.
  const worker = { AGENT_BOARD_HOOK_ACCEPTS: '1' }
  let hold = f.run('StopHold', {}, 9000, worker)
  await holding(board)
  board.queue('m-printed')
  const res = await hold
  assert.equal(JSON.parse(res.stdout.trim()).decision, 'block')
  assert.match(res.stderr, /AGENT_BOARD_HOOK_CLAIM .*"id":"m-printed"/)
  assert.equal(board.calls.includes('mailbox-accept'), false, 'the worker accepts, not the hook')
  const nonce = board.one('m-printed').nonce
  // Code saved: the next Stop that shows the ACK reads it.
  assert.deepEqual(savedClaims(f).map(one => one.nonce), [nonce])
  const next = await f.run('StopHold', { stopHookActive: true, lastAssistantMessage: `ACK ${nonce}\nBlue.` }, 6000, worker)
  assert.equal(next.stdout, '', 'never sent again')
  assert.equal(board.one('m-printed').status, 'acknowledged')
  // Code not saved (both of its files blocked): Unsure once the lease runs out, never sent again.
  mkdirSync(claimsFile(f), { recursive: true })
  mkdirSync(join(`${f.directory}-acks`, `${f.ownerHash}.json`), { recursive: true })
  hold = f.run('StopHold', {}, 9000, worker)
  await holding(board)
  board.queue('m-unsaved')
  const cut = await hold
  assert.equal(JSON.parse(cut.stdout.trim()).decision, 'block')
  assert.match(cut.stderr, /ACK_CLAIM_UNSAVED/)
  assert.equal(board.calls.includes('mailbox-accept'), false)
  const pruned = tsMod.pruneMessages(board.store, Date.now() + tsMod.MAILBOX_LEASE_MS)
  const unsaved = pruned.messages.find(one => one.id === 'm-unsaved')
  assert.deepEqual([unsaved.status, unsaved.error], ['uncertain', 'HOLDER_LOST'])
  assert.equal(tsMod.takeMailboxMessage(pruned, 'grok', session, 'CLI', Date.now() + 2 * tsMod.MAILBOX_LEASE_MS, 43_200_000, '333333', 'c1b2c3d4e5f6').message, null)
}))

test('grok session-end Stop keeps a queued answer', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  const hold = f.run('StopHold', {}, 9000)
  await holding(board)
  // /quit during a hold kills the held hook at once and Grok takes its window off its list (live).
  hold.child.kill('SIGKILL')
  assert.equal((await hold).stdout, '')
  f.openWindow(null)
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
  const grok = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  f.children.add(grok)
  await new Promise(done => grok.once('spawn', done))
  f.openWindow(grok.pid)
  const first = f.run('StopHold', {}, 9000)
  await holding(board)
  board.queue('m-alive', 'While Grok runs')
  assert.match(JSON.parse((await first).stdout.trim()).reason, /While Grok runs/)
  const hold = f.run('StopHold', {}, 9000)
  await holding(board)
  grok.kill('SIGKILL')
  await new Promise(done => grok.exitCode !== null || grok.signalCode !== null ? done() : grok.once('exit', done))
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
  const grok = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  f.children.add(grok)
  await new Promise(done => grok.once('spawn', done))
  f.openWindow(process.pid, grok.pid)
  const hold = f.run('StopHold', {}, 9000)
  await holding(board)
  grok.kill('SIGKILL')
  await new Promise(done => grok.exitCode !== null || grok.signalCode !== null ? done() : grok.once('exit', done))
  const started = Date.now()
  const res = await hold
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.ok(Date.now() - started < 3500)
  board.queue('m-other-window')
  await sleep(300)
  assert.equal(board.one('m-other-window').status, 'queued')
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
  const a = f.run('StopHold', {}, 9000), b = f.run('StopHold', {}, 9000)
  await sleep(1500)
  board.queue('m-twice')
  const [one, two] = await Promise.all([a, b].map(async hold => hold.then(r => r.stdout.trim())).map(async p => {
    const text = await Promise.race([p, sleep(4000).then(() => '')])
    return text
  }))
  const blocks = [one, two].filter(text => text.includes('"block"'))
  assert.equal(blocks.length, 1)
  assert.equal(board.one('m-twice').status, 'accepted')
}))
