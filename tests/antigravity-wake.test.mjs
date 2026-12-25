import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, rmdirSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'

// The board half of the Antigravity sidecar wake (#1396): the three calls the sidecar makes (the contract in
// hooks/antigravity-sidecar.ts), the desktop app's idle route that sends at once only while the sidecar polls,
// and the idle wait the board counts after a turn's Stop (#1890). Both clocks are the test's; every id and text is synthetic.
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
    return next(`${specifier}.ts`, context)
  }
} })
const { appendTurnStop, createMessaging, hookMailbox, parseMessageStore, readQueuedMessaging, readTurnLog, startSeq } = await import('../scripts/board-messaging.ts')
const { RECEIVER_ROUTES } = await import('../hooks/receiver-routes.ts')
const { heldWakes, idleOfStop, mailboxId, SIDECAR_ALIVE_MS, sightOfStop, startOrdinal, turnsOfLog, WAKE_IDLE_MS } = await import('../hooks/hook-messages.ts')
const { MCP_SURFACE, SURFACE_IDS, textHash } = await import('../hooks/messaging.ts')
const { HOOK_TIMEOUTS, TURN_LOG_SOURCE } = await import('../hooks/hook-safety.ts')
const { sha256 } = await import('../hooks/sha256.ts')
const { ANTIGRAVITY_POLL_MS } = await import('../hooks/antigravity-sidecar.ts')
const { serveModel, servePage } = await import('../hooks/serve.ts')
const { parseProgress } = await import('../hooks/parse.ts')
const { buildView } = await import('../hooks/view.ts')
const { EN } = await import('../hooks/strings-en.ts')
const { ZH_TW } = await import('../hooks/i18n.ts')
const { ZH_CN } = await import('../hooks/strings-zh-cn.ts')
const { pageDom } = await import('./e2e/lib/surfaces.mjs')
const { messageStatus } = await import('../hooks/message-status.ts')

const IDE = 'IDE', TUI = 'agy TUI'
const APP = '0b6d6e0e-6f43-4c0b-9a58-3f1a7e3a1c11', APP_2 = '2d8f8a2a-8165-4e2d-9c7a-5a3c9a5c3e33', TERMINAL = '1c7e7f1f-7054-4d1c-8b69-4f2b8f4b2d22'
const T = Date.UTC(2026, 10, 16, 12)
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
// A turn start's write is the line `S <token>` with its newline, 35 bytes, and its first byte is the S; a Stop's write, and
// an end mark's, is the line with a newline on each side (D2, #1396; #1890).
const START_LINE = /^S [0-9a-f]{32}\n$/
// A Stop's line and the end mark its worker appends as its last act (#1890).
const STOP_LINES = /^\nE \d+ \d+ [0-9a-f]{32}\n\nER \d+ [0-9a-f]{32}\n$/
// Every Stop line of the log, as the board reads them once each has its end mark.
const stopsOf = text => [...text.matchAll(/\nE (?=\d)/g)].map(found => ({ line: found.index, isReturned: true }))

// A board's message store with its gate, and beside it each conversation's turn log, by the name Antigravity's hooks give
// it, written here as they write it (D2, #1396): a turn start appends one line `S <token>` and sends its number, the
// line's place among the starts, with its take; a Stop reads the log's size first and later appends `E <size> <at> <token>`,
// which ends every start that begins before that size. `reports` holds when each conversation's progress rows last read
// waiting (a conversation missing from it is working) and `written` when they were last written, in whole seconds as rows
// keep them: this board reads neither for a wake, the board at e8025827 read both. That board also took the Stop by a call
// (`mailbox-idle`, with the hook's time) and refuses a take's `seq`; this one refuses the call, so both answer
// UNKNOWN_FIELD and go on, as the hook does for `seq`. The board's own clock moves with the calls' times and never back;
// `setWall` steps the wall clock the test's later times carry, which the board's clock does not see.
const world = (reports = { [APP]: T - 20_000, [APP_2]: T - 20_000, [TERMINAL]: T - 20_000 }, written = { ...reports }, onTurns = () => {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-wake-'))
  const messages = join(dir, 'messages')
  let mono = -Infinity, step = 0
  const open = () => createMessaging(messages, false, {
    routes: RECEIVER_ROUTES,
    stateOfSession: (_agent, session) => reports[session] === undefined ? 'working' : 'idle',
    writtenOfSession: (_agent, session) => written[session],
    // The log is read first, then `onTurns` runs, so a line it appends comes after the read, as a hook's does.
    turnsOfSession: (agent, session) => { const turns = readTurnLog(messages, agent, session); onTurns(agent, session); return turns },
    clock: () => mono,
  })
  let board = open()
  const hub = {
    act: (action, body, now) => { mono = Math.max(mono, now - T - step); return board.act(action, body, now) },
    snapshot: now => board.snapshot(now),
    close: () => board.close(),
  }
  // A board started again on the same store at `at`: it reads its own clock for the store's expiry, so it is told the test's time.
  const restart = at => {
    board.close()
    const read = Date.now
    Date.now = () => at
    try { board = open() } finally { Date.now = read }
  }
  const setWall = by => { step = by }
  // A row is written again at each hook event and report, never back in time, and keeps whole seconds.
  const write = (session, now) => { written[session] = Math.max(written[session] ?? 0, Math.floor(now / 1000) * 1000) }
  const log = session => join(messages, `${mailboxId('antigravity', session)}.turns.log`)
  const text = session => existsSync(log(session)) ? readFileSync(log(session), 'latin1') : ''
  const sizeOf = session => existsSync(log(session)) ? statSync(log(session)).size : 0
  // A start is any line that is not blank and does not begin with E; this count is the test's own, apart from the board's.
  const startsIn = session => text(session).split('\n').filter(line => line !== '' && !line.startsWith('E')).length
  let made = 0
  const token = () => (made += 1).toString(16).padStart(32, '0')
  const append = (session, line) => appendFileSync(log(session), line, 'latin1')
  // A start's line, appended whole; it answers the start's number.
  const appendStart = session => { append(session, `S ${token()}\n`); return startsIn(session) }
  // The turn-start hook: its start line (unless it cannot be appended: the take still carries the count plus one), its row
  // write (unless the event repeats the row's last one, which is not written again), then its take (unless it never reaches
  // the board), with the claim name a hook gives it when one is passed. `seq` names a line the hook appended already.
  const enroll = (session, surface, now, ref, { isAppendLost = false, isRowKept = false, isTakeLost = false, seq: given } = {}) => {
    const before = startsIn(session)
    if (given === undefined && !isAppendLost) append(session, `S ${token()}\n`)
    const seq = given ?? before + 1
    if (!isRowKept) write(session, now)
    if (isTakeLost) return null
    const body = { agent: 'antigravity', session, surface, ...(ref === undefined ? {} : { ref }) }
    try { return hub.act('mailbox-turn', { ...body, seq }, now).message } catch (error) {
      if (error.message !== 'UNKNOWN_FIELD') throw error
      return hub.act('mailbox-turn', body, now).message
    }
  }
  // The Stop's call as the board at e8025827 took it, with the hook's own time when it made the call.
  const stopCall = (session, at) => {
    try { hub.act('mailbox-idle', { agent: 'antigravity', session, at }, at) } catch (error) { if (error.message !== 'UNKNOWN_FIELD') throw error }
  }
  // The token of the oldest Stop line of a size that has no end mark yet; a token no line carries when there is none.
  const unmarked = (session, size) => {
    const lines = text(session)
    return [...lines.matchAll(new RegExp(`^E ${size} \\d+ ([0-9a-f]{32})$`, 'gm'))].map(found => found[1]).find(one => !lines.includes(`\nER ${size} ${one}\n`)) ?? token()
  }
  // The end mark a Stop's worker appends as its last act (#1890): the size and the token of its own Stop line.
  const markEnd = (session, size, own = unmarked(session, size)) => append(session, `\nER ${size} ${own}\n`)
  // A turn's Stop hook at `at`: it reads the log's size as its first act (`size` passes one read earlier), appends its one
  // line `E <size> <at> <token>`, which ends every start that begins before that size, and writes its row as waiting; its
  // call follows at once unless it is late (`stopCall` then sends it), and its end mark comes last unless it is lost. It
  // answers the size the line names.
  const stop = (session, at, isCallLate = false, { size, isMarkLost = false } = {}) => {
    const read = size ?? sizeOf(session)
    append(session, `\nE ${read} ${at} ${token()}\n`)
    reports[session] = at
    write(session, at)
    if (!isCallLate) stopCall(session, at)
    if (!isMarkLost) markEnd(session, read)
    return read
  }
  // A Stop and the sidecar's poll that first reads it: the board counts the idle wait from that poll.
  const stopSeen = (session, at, options) => { stop(session, at, false, options); return poll(at) }
  // The model reports it waits: its row reads waiting, written now.
  const report = (session, now) => { reports[session] = now; write(session, now) }
  // A conversation whose last turn stopped a minute ago, which a poll then read: long enough ago that the wait is over at T
  // and that poll does not make the sidecar read as on.
  const ready = (session, surface = IDE) => { enroll(session, surface, T - 90_000); stopSeen(session, T - 60_000) }
  const send = (session, id, now) => hub.act('send', { id, target: mailboxId('antigravity', session), turn: 'session', text: `Synthetic note ${id}` }, now)
  const poll = now => hub.act('wake-poll', { agent: 'antigravity' }, now)
  const shown = (id, now) => hub.snapshot(now).messages.find(one => one.id === id)
  const saved = id => JSON.parse(readFileSync(join(dir, 'messages', 'messages.json'), 'utf8')).messages.find(one => one.id === id)
  // The sidecar's nonce for a message, worked out from the message as the board does (the board keeps none).
  const nonceOf = id => sha256(`wake:${id}:${saved(id).hash}`).slice(0, 16)
  return { hub, messages, reports, written, log, text, sizeOf, startsIn, append, appendStart, enroll, stop, stopSeen, stopCall, markEnd, restart, setWall, report, ready, send, poll, shown, saved, nonceOf, close: () => { hub.close(); rmSync(dir, { recursive: true, force: true }) } }
}
const using = async fn => {
  const w = world()
  try { await fn(w) } finally { w.close() }
}

test('wake-poll lists only a queued message on the app\'s now route, one per poll, without its text, and each poll marks the sidecar alive', () => using(w => {
  w.ready(APP); w.ready(TERMINAL, TUI)
  assert.equal(w.hub.snapshot(T).sidecar, false)
  // Before any poll the app keeps the next-turn route it has today.
  assert.equal(w.send(APP, 'm-before', T).line, 'nextTurn')
  w.hub.act('dismiss', { id: 'm-before' }, T)
  assert.deepEqual(w.poll(T), { wakes: [] })
  assert.equal(w.hub.snapshot(T).sidecar, true)
  assert.equal(w.send(APP, 'm-app', T).line, 'now')
  // agy TUI runs no sidecar, so its idle route stays the next turn.
  assert.equal(w.send(TERMINAL, 'm-terminal', T).line, 'nextTurn')
  const { wakes } = w.poll(T + 1000)
  assert.equal(wakes.length, 1)
  assert.deepEqual(Object.keys(wakes[0]).sort(), ['conversation', 'id', 'nonce'])
  assert.equal(wakes[0].id, 'm-app')
  assert.equal(wakes[0].conversation, APP)
  assert.match(wakes[0].nonce, TOKEN)
  assert.doesNotMatch(JSON.stringify(wakes), /Synthetic note/)
  // The same wake until it is attempted; once the turn-start hook has the message, none.
  assert.deepEqual(w.poll(T + 2000), { wakes })
  assert.equal(w.enroll(APP, IDE, T + 3000).id, 'm-app')
  assert.deepEqual(w.poll(T + 4000), { wakes: [] })
  assert.throws(() => w.hub.act('wake-poll', { agent: 'codex' }, T + 5000))
  assert.throws(() => w.hub.act('wake-poll', { agent: 'antigravity', extra: 1 }, T + 5000))
}))

test('wake-attempt answers ok once per message after saving the start, and any other attempt is refused with a code', () => using(w => {
  w.ready(APP)
  w.poll(T)
  w.send(APP, 'm-app', T)
  const [wake] = w.poll(T + 1000).wakes
  assert.deepEqual(w.hub.act('wake-attempt', { id: 'm-unknown', nonce: wake.nonce }, T + 1500), { ok: false, code: 'NOT_HELD' })
  assert.deepEqual(w.hub.act('wake-attempt', { id: wake.id, nonce: 'wrong-nonce' }, T + 1500), { ok: false, code: 'NOT_HELD' })
  assert.deepEqual(w.hub.act('wake-attempt', { id: wake.id, nonce: wake.nonce }, T + 2000), { ok: true })
  // The start is on disk before the sidecar runs anything, in a field of its own: OpenCode's attempt mark stays unset. It
  // names the turn whose Stop it followed, so that Stop starts no other wake.
  assert.equal(w.saved('m-app').woke, T + 2000)
  assert.equal(w.saved('m-app').wakeAfter, 1)
  assert.equal(w.saved('m-app').attempted, undefined)
  assert.equal(w.saved('m-app').status, 'queued')
  assert.deepEqual(w.hub.act('wake-attempt', { id: wake.id, nonce: wake.nonce }, T + 2500), { ok: false, code: 'WAKE_STARTED' })
  assert.deepEqual(w.poll(T + 60_000), { wakes: [] })
  assert.throws(() => w.hub.act('wake-attempt', { id: wake.id, nonce: 'not a token' }, T + 3000))
  // The turn-start hook still hands the message over, as it does for any hook mailbox.
  assert.equal(w.enroll(APP, IDE, T + 61_000).text, 'Synthetic note m-app')
}))

test('wake-report keeps sent or failed, a repeated report is the same report, a failed wake is not tried again and its message waits for the next turn', () => using(w => {
  w.ready(APP); w.ready(APP_2)
  w.poll(T)
  w.send(APP, 'm-fail', T)
  const [failing] = w.poll(T + 1000).wakes
  assert.deepEqual(w.hub.act('wake-report', { id: failing.id, nonce: failing.nonce, status: 'failed', error: 'EXIT_1' }, T + 1100), { ok: false, code: 'NOT_STARTED' })
  w.hub.act('wake-attempt', { id: failing.id, nonce: failing.nonce }, T + 1200)
  assert.equal(w.shown('m-fail', T + 1200).wake, 'started')
  assert.deepEqual(w.hub.act('wake-report', { id: failing.id, nonce: failing.nonce, status: 'failed', error: 'EXIT_1' }, T + 1300), { ok: true })
  assert.deepEqual(w.hub.act('wake-report', { id: failing.id, nonce: failing.nonce, status: 'failed', error: 'EXIT_1' }, T + 2300), { ok: true })
  // Another status for a wake already reported does not change it.
  assert.deepEqual(w.hub.act('wake-report', { id: failing.id, nonce: failing.nonce, status: 'sent' }, T + 3300), { ok: true })
  assert.equal(w.saved('m-fail').wake, 'failed')
  assert.equal(w.shown('m-fail', T + 3300).status, 'queued')
  assert.equal(w.shown('m-fail', T + 3300).wake, 'failed')
  assert.deepEqual(w.poll(T + 60_000), { wakes: [] })
  assert.deepEqual(w.hub.act('wake-attempt', { id: failing.id, nonce: failing.nonce }, T + 60_000), { ok: false, code: 'WAKE_STARTED' })
  assert.equal(w.enroll(APP, IDE, T + 61_000).id, 'm-fail')
  // A sent report reads as woken on the card.
  w.poll(T + 61_000)
  w.send(APP_2, 'm-sent', T + 61_000)
  const [sending] = w.poll(T + 62_000).wakes
  w.hub.act('wake-attempt', { id: sending.id, nonce: sending.nonce }, T + 62_000)
  assert.deepEqual(w.hub.act('wake-report', { id: sending.id, nonce: sending.nonce, status: 'sent' }, T + 62_500), { ok: true })
  assert.deepEqual(w.hub.act('wake-report', { id: sending.id, nonce: sending.nonce, status: 'sent' }, T + 63_500), { ok: true })
  assert.equal(w.shown('m-sent', T + 63_500).wake, 'sent')
  assert.throws(() => w.hub.act('wake-report', { id: sending.id, nonce: sending.nonce, status: 'done' }, T + 64_000))
}))

// The sidecar reports why a wake failed (hooks/antigravity-sidecar.ts): SPAWN_FAILED when Antigravity's executable never
// started and INVALID_CONVERSATION when there was no conversation to send to prove the line never reached Antigravity;
// TIMEOUT and EXIT_<n> come after agentapi ran, so the line may have reached it and started a turn (#1609).
test('a wake the sidecar never ran, whose message is dismissed, does not hold the next message\'s wake, which is tried and sent (#1609)', async () => {
  for (const error of ['SPAWN_FAILED', 'INVALID_CONVERSATION']) await using(w => {
    w.ready(APP)
    w.poll(T)
    w.send(APP, 'm-fail', T)
    const [failing] = w.poll(T + 1000).wakes
    w.hub.act('wake-attempt', { id: failing.id, nonce: failing.nonce }, T + 1200)
    assert.deepEqual(w.hub.act('wake-report', { id: failing.id, nonce: failing.nonce, status: 'failed', error }, T + 1300), { ok: true })
    assert.equal(w.saved('m-fail').wakeError, error)
    // The code stays on the board: not on the page, the terminal board, or a resend's receipt.
    assert.equal(w.shown('m-fail', T + 2000).wakeError, undefined, error)
    assert.equal(readQueuedMessaging(w.messages, T + 2000).messages.find(one => one.id === 'm-fail').wakeError, undefined, error)
    assert.ok(!JSON.stringify(w.send(APP, 'm-fail', T + 2000)).includes(error), error)
    assert.deepEqual(w.poll(T + 2000), { wakes: [] }, error)
    // Dismissed, the failed message no longer holds the conversation: a new message gets its own wake, with no turn since.
    w.hub.act('dismiss', { id: 'm-fail' }, T + 2500)
    w.send(APP, 'm-next', T + 2500)
    const [next] = w.poll(T + 3000).wakes
    assert.equal(next?.id, 'm-next', error)
    assert.deepEqual(w.hub.act('wake-attempt', { id: next.id, nonce: next.nonce }, T + 3100), { ok: true }, error)
    assert.deepEqual(w.hub.act('wake-report', { id: next.id, nonce: next.nonce, status: 'sent' }, T + 3200), { ok: true }, error)
    assert.equal(w.shown('m-next', T + 3200).wake, 'sent', error)
  })
})

test('a wake that may have reached Antigravity, whose message is dismissed, holds the next message\'s wake, whose card waits for the next turn with no 20 s clock (#1609)', async () => {
  for (const error of ['TIMEOUT', 'EXIT_1', undefined]) await using(w => {
    w.ready(APP)
    w.poll(T)
    w.send(APP, 'm-fail', T)
    const [failing] = w.poll(T + 1000).wakes
    w.hub.act('wake-attempt', { id: failing.id, nonce: failing.nonce }, T + 1200)
    w.hub.act('wake-report', { id: failing.id, nonce: failing.nonce, status: 'failed', ...(error === undefined ? {} : { error }) }, T + 1300)
    w.hub.act('dismiss', { id: 'm-fail' }, T + 2500)
    w.send(APP, 'm-next', T + 2500)
    // One wake per Stop: the failed one may have started a turn, so no second wake goes for the same Stop.
    assert.deepEqual(w.poll(T + 3000), { wakes: [] }, String(error))
    assert.equal(w.shown('m-next', T + 3000).wake, 'held', String(error))
    // The terminal board and --json read the same turn log, so they say held too.
    assert.equal(readQueuedMessaging(w.messages, T + 3000).messages.find(one => one.id === 'm-next').wake, 'held', String(error))
    assert.deepEqual(messageStatus(w.shown('m-next', T + 30_000), T + 30_000, EN), { state: 'queued', line: EN.agyWakeHeld, tone: 'wait', updatedAt: T + 2500 }, String(error))
    // The next turn takes it, as on the next-turn route.
    assert.equal(w.enroll(APP, IDE, T + 40_000).id, 'm-next', String(error))
  })
})

test('a failed wake whose message is still queued is the next turn\'s, and the board takes no second message for that session meanwhile (#1609 guard)', () => using(w => {
  w.ready(APP)
  w.poll(T)
  w.send(APP, 'm-fail', T)
  const [failing] = w.poll(T + 1000).wakes
  w.hub.act('wake-attempt', { id: failing.id, nonce: failing.nonce }, T + 1200)
  w.hub.act('wake-report', { id: failing.id, nonce: failing.nonce, status: 'failed', error: 'SPAWN_FAILED' }, T + 1300)
  // So no wake message ever waits behind a queued failed one: only the board sends on the wake route.
  assert.throws(() => w.send(APP, 'm-next', T + 2500), /PAIR_BUSY/)
  assert.equal(w.shown('m-fail', T + 3000).wake, 'failed')
  assert.equal(w.enroll(APP, IDE, T + 40_000).id, 'm-fail')
}))

test('a wake reported sent, whose message is then dismissed, still holds the next message\'s wake until that turn\'s Stop (#1609 guard)', () => using(w => {
  w.ready(APP)
  w.poll(T)
  w.send(APP, 'm-sent', T)
  const [sending] = w.poll(T + 1000).wakes
  w.hub.act('wake-attempt', { id: sending.id, nonce: sending.nonce }, T + 1200)
  assert.deepEqual(w.hub.act('wake-report', { id: sending.id, nonce: sending.nonce, status: 'sent' }, T + 1300), { ok: true })
  w.hub.act('dismiss', { id: 'm-sent' }, T + 2500)
  w.send(APP, 'm-next', T + 2500)
  assert.deepEqual(w.poll(T + 3000), { wakes: [] })
  // Its card says so, as for a failed wake that may have reached Antigravity.
  assert.equal(w.shown('m-next', T + 3000).wake, 'held')
}))

test('a wake started and not yet reported, whose message is then dismissed, holds the next message\'s wake and its card reads held, until a report says the sidecar never ran (#1609)', () => using(w => {
  w.ready(APP)
  w.poll(T)
  w.send(APP, 'm-started', T)
  const [starting] = w.poll(T + 1000).wakes
  assert.deepEqual(w.hub.act('wake-attempt', { id: starting.id, nonce: starting.nonce }, T + 1200), { ok: true })
  // No report yet: the line may be on its way to Antigravity, so the next message waits for its turn and its card says so.
  w.hub.act('dismiss', { id: 'm-started' }, T + 2500)
  w.send(APP, 'm-next', T + 2500)
  assert.deepEqual(w.poll(T + 3000), { wakes: [] })
  assert.equal(w.shown('m-next', T + 3000).wake, 'held')
  // The report comes late and says agentapi never started: no turn began, so the hold is gone and the next message is woken.
  assert.deepEqual(w.hub.act('wake-report', { id: starting.id, nonce: starting.nonce, status: 'failed', error: 'SPAWN_FAILED' }, T + 4000), { ok: true })
  assert.notEqual(w.shown('m-next', T + 4000).wake, 'held')
  assert.deepEqual(w.poll(T + 4500).wakes.map(one => one.id), ['m-next'])
}))

test('the app\'s idle route sends at once only while the sidecar has polled within its window, and the card follows', () => using(w => {
  // One slow wait after a poll that got no answer, plus two fast polls: a lost answer does not take Send away.
  assert.equal(SIDECAR_ALIVE_MS, ANTIGRAVITY_POLL_MS.slow + 2 * ANTIGRAVITY_POLL_MS.fast)
  w.enroll(APP, IDE, T)
  w.poll(T)
  assert.equal(w.send(APP, 'm-alive', T + SIDECAR_ALIVE_MS).line, 'now')
  w.hub.act('dismiss', { id: 'm-alive' }, T + SIDECAR_ALIVE_MS)
  assert.equal(w.hub.snapshot(T + SIDECAR_ALIVE_MS + 1).sidecar, false)
  assert.equal(w.send(APP, 'm-stopped', T + SIDECAR_ALIVE_MS + 1).line, 'nextTurn')
  const file = `## Synthetic\n<!-- auto session=abcdef01 agent=antigravity resume=${APP} state=waiting updated=${new Date(T - 20_000).toISOString()} -->\n### App card\n- [?] Pick one?\n<!-- /auto session=abcdef01 -->\n`
  const view = buildView(parseProgress(file), [], null, T, 0, {}, EN)
  const card = (messaging, now) => serveModel(view, [], EN, new Set(), false, messaging, false, { now, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [] }, RECEIVER_ROUTES).asks[0]
  const box = w.hub.snapshot(T).mailboxes
  assert.equal(card({ connections: [], mailboxes: box, messages: [], sidecar: true }, T).line, 'now')
  assert.equal(card({ connections: [], mailboxes: box, messages: [], sidecar: false }, T).line, 'nextTurn')
  assert.equal(card({ connections: [], mailboxes: box, messages: [] }, T).line, 'nextTurn')
}))

test('no wake while a turn runs, none within 10 s of its Stop, and none while a wake\'s turn runs until that turn\'s Stop', () => using(w => {
  assert.equal(WAKE_IDLE_MS, 10_000)
  // A turn has started and has not stopped: nothing is woken however long it runs.
  w.enroll(APP, IDE, T - 30_000)
  w.poll(T)
  w.send(APP, 'm-first', T)
  assert.deepEqual(w.poll(T + 60_000), { wakes: [] })
  // The turn stops, and the board first reads that Stop 2 s after its stamp: the wait runs from that read.
  w.stop(APP, T + 60_000)
  assert.deepEqual(w.poll(T + 62_000), { wakes: [] })
  assert.deepEqual(w.poll(T + 62_000 + WAKE_IDLE_MS - 1), { wakes: [] })
  const [first] = w.poll(T + 62_000 + WAKE_IDLE_MS).wakes
  assert.equal(first.id, 'm-first')
  w.hub.act('wake-attempt', { id: first.id, nonce: first.nonce }, T + 72_001)
  w.hub.act('wake-report', { id: first.id, nonce: first.nonce, status: 'sent' }, T + 72_002)
  // The wake's turn starts: its hook takes the message, and the next message waits for that turn's Stop.
  const handed = w.enroll(APP, IDE, T + 72_500)
  w.hub.act('mailbox-accept', { agent: 'antigravity', session: APP, id: handed.id, nonce: handed.nonce }, T + 72_600)
  w.send(APP, 'm-second', T + 73_000)
  assert.deepEqual(w.poll(T + 200_000), { wakes: [] })
  w.stop(APP, T + 200_000)
  assert.deepEqual(w.poll(T + 202_000), { wakes: [] })
  assert.deepEqual(w.poll(T + 202_000 + WAKE_IDLE_MS - 1), { wakes: [] })
  assert.equal(w.poll(T + 202_000 + WAKE_IDLE_MS).wakes[0]?.id, 'm-second')
}))

test('a progress report that reads waiting before the turn\'s Stop starts no wake, and one wake follows 10 s after the Stop', () => using(w => {
  // The turn starts with nothing queued, and the sidecar is on.
  delete w.reports[APP]
  w.enroll(APP, IDE, T)
  w.poll(T)
  // The model's own report reads waiting while the turn still runs; the board sends on the idle route.
  w.reports[APP] = T + 1000
  assert.equal(w.send(APP, 'm-early', T + 1000).line, 'now')
  assert.deepEqual(w.poll(T + 1000 + 2 * WAKE_IDLE_MS), { wakes: [] })
  // The turn stops, and the board first reads that Stop 2 s after its stamp.
  w.stop(APP, T + 25_000)
  assert.deepEqual(w.poll(T + 27_000), { wakes: [] })
  assert.deepEqual(w.poll(T + 27_000 + WAKE_IDLE_MS - 1), { wakes: [] })
  const { wakes } = w.poll(T + 27_000 + WAKE_IDLE_MS)
  assert.deepEqual(wakes.map(one => one.id), ['m-early'])
  assert.deepEqual(w.hub.act('wake-attempt', { id: wakes[0].id, nonce: wakes[0].nonce }, T + 38_000), { ok: true })
  assert.deepEqual(w.poll(T + 60_000), { wakes: [] })
}))

test('a turn start whose board call failed starts no wake while its progress row reads working', () => using(w => {
  w.enroll(APP, IDE, T - 30_000)
  w.stop(APP, T)
  w.poll(T)
  // Sent within 10 s of the Stop, on the idle route.
  assert.equal(w.send(APP, 'm-mid', T + 2000).line, 'now')
  // A new turn starts: its hook appends its line to the turn log and writes the progress row as working, but its take never
  // reaches the board.
  assert.equal(w.enroll(APP, IDE, T + 3000, undefined, { isTakeLost: true }), null)
  delete w.reports[APP]
  assert.deepEqual(w.poll(T + 15_000), { wakes: [] })
  assert.deepEqual(w.poll(T + 60_000), { wakes: [] })
  assert.equal(w.shown('m-mid', T + 60_000).wake, undefined)
  // That turn's Stop; 10 s later the message is woken.
  w.stopSeen(APP, T + 60_000)
  assert.deepEqual(w.poll(T + 60_000 + WAKE_IDLE_MS).wakes.map(one => one.id), ['m-mid'])
}))

// codex_478 on #1602: a model may report waiting in a turn whose take never reached the board.
test('a turn start whose board call failed starts no wake after the model reports waiting, until that turn\'s Stop', () => using(w => {
  w.enroll(APP, IDE, T - 30_000)
  w.stop(APP, T)
  w.poll(T)
  assert.equal(w.send(APP, 'm-mid', T + 2000).line, 'now')
  assert.equal(w.enroll(APP, IDE, T + 3000, undefined, { isTakeLost: true }), null)
  delete w.reports[APP]
  w.report(APP, T + 5000)
  assert.deepEqual(w.poll(T + 15_000), { wakes: [] })
  assert.deepEqual(w.poll(T + 60_000), { wakes: [] })
  assert.equal(w.shown('m-mid', T + 60_000).wake, undefined)
  w.stopSeen(APP, T + 60_000)
  assert.deepEqual(w.poll(T + 60_000 + WAKE_IDLE_MS).wakes.map(one => one.id), ['m-mid'])
}))

// codex_480 on #1602 and the Fable diagnosis on #1396: every mark the board kept was stamped when a handler ran or a call
// arrived, so one event broke each. Antigravity's own hooks number the turns instead. Each test below gives a wake on the
// board at e8025827.
test('a failed take and a waiting report in the Stop\'s own second start no wake', () => using(w => {
  w.enroll(APP, IDE, T - 30_000)
  w.stop(APP, T + 100)
  w.poll(T + 200)
  assert.equal(w.send(APP, 'm-mid', T + 200).line, 'now')
  // The next turn starts within the Stop's second, and its take never reaches the board. The model reports waiting in
  // that same second, so its row reads waiting with the Stop's own second as its time.
  assert.equal(w.enroll(APP, IDE, T + 300, undefined, { isTakeLost: true }), null)
  delete w.reports[APP]
  w.report(APP, T + 600)
  assert.deepEqual(w.poll(T + 15_000), { wakes: [] })
  assert.deepEqual(w.poll(T + 60_000), { wakes: [] })
  // That turn's own Stop; 10 s later the message is woken.
  w.stopSeen(APP, T + 60_000)
  assert.deepEqual(w.poll(T + 60_000 + WAKE_IDLE_MS).wakes.map(one => one.id), ['m-mid'])
}))

test('a Stop call that reaches the board after the next turn\'s take and report starts no wake', () => using(w => {
  w.enroll(APP, IDE, T - 30_000)
  w.poll(T - 1000)
  // The Stop hook ends that turn at T, but its call (at e8025827) is made only after the next turn's take and report.
  w.stop(APP, T, true)
  assert.equal(w.enroll(APP, IDE, T + 1000), null)
  delete w.reports[APP]
  w.report(APP, T + 1500)
  assert.equal(w.send(APP, 'm-late', T + 1600).line, 'now')
  w.stopCall(APP, T + 2000)
  assert.deepEqual(w.poll(T + 15_000), { wakes: [] })
  // The running turn's own Stop; 10 s later the message is woken.
  w.stopSeen(APP, T + 30_000)
  assert.deepEqual(w.poll(T + 30_000 + WAKE_IDLE_MS).wakes.map(one => one.id), ['m-late'])
}))

test('a repeated identical hook event after a failed take starts no wake', () => using(w => {
  w.enroll(APP, IDE, T - 30_000)
  w.stop(APP, T + 100)
  w.poll(T + 200)
  assert.equal(w.send(APP, 'm-mid', T + 200).line, 'now')
  // A turn starts with an event that reads waiting (SessionStart) in the Stop's second, and its take never reaches the
  // board. The same event comes again: a row whose event and state are unchanged is not written again (the replay check
  // in scripts/codex-local.ts), so the row keeps the Stop's second, and that take is lost too. Each run counts a start.
  assert.equal(w.enroll(APP, IDE, T + 300, undefined, { isTakeLost: true }), null)
  assert.equal(w.enroll(APP, IDE, T + 4000, undefined, { isRowKept: true, isTakeLost: true }), null)
  assert.deepEqual(w.poll(T + 15_000), { wakes: [] })
  // The turn's Stop ends the last turn started, so the message is woken 10 s later.
  w.stopSeen(APP, T + 60_000)
  assert.deepEqual(w.poll(T + 60_000 + WAKE_IDLE_MS).wakes.map(one => one.id), ['m-mid'])
}))

test('a wall clock set back between a Stop and the next take starts no wake', () => using(w => {
  w.enroll(APP, IDE, T - 30_000)
  w.stop(APP, T)
  w.poll(T + 100)
  // The computer's clock goes back a minute. The next turn starts and its take reaches the board; the model reports
  // waiting and a message is sent, all by the clock set back.
  assert.equal(w.enroll(APP, IDE, T - 59_000), null)
  delete w.reports[APP]
  w.report(APP, T - 58_000)
  assert.equal(w.send(APP, 'm-back', T - 57_500).line, 'now')
  w.poll(T - 57_000)
  assert.deepEqual(w.poll(T + 15_000), { wakes: [] })
  w.stopSeen(APP, T + 20_000)
  assert.deepEqual(w.poll(T + 20_000 + WAKE_IDLE_MS).wakes.map(one => one.id), ['m-back'])
}))

test('a turn start whose line cannot be appended but whose take reached the board starts no wake', () => using(w => {
  w.enroll(APP, IDE, T - 30_000)
  w.poll(T - 1000)
  w.stop(APP, T, true)
  // The next turn's line cannot be appended, so the log still reads that turn's Stop as the last event; its take carries
  // the start count plus one, and reaches the board.
  assert.equal(w.enroll(APP, IDE, T + 1000, undefined, { isAppendLost: true }), null)
  delete w.reports[APP]
  w.report(APP, T + 1500)
  assert.equal(w.send(APP, 'm-seq', T + 1600).line, 'now')
  w.stopCall(APP, T + 2000)
  assert.deepEqual(w.poll(T + 15_000), { wakes: [] })
  assert.equal(w.hub.snapshot(T + 15_000).mailboxes[0].busySeq, 2)
  // That turn's Stop can end only the one start the log holds, so the numbers meet again after the next turn, whose take
  // hands the message over.
  w.stopSeen(APP, T + 30_000)
  assert.deepEqual(w.poll(T + 30_000 + WAKE_IDLE_MS), { wakes: [] })
  assert.equal(w.enroll(APP, IDE, T + 50_000).id, 'm-seq')
  // The board keeps the highest number it saw, takes one only from Antigravity, and only a whole number above zero.
  w.hub.act('mailbox-turn', { agent: 'antigravity', session: APP, surface: IDE, seq: 1 }, T + 51_000)
  assert.equal(w.hub.snapshot(T + 51_000).mailboxes[0].busySeq, 2)
  for (const seq of [0, -1, 1.5, '3']) assert.throws(() => w.hub.act('mailbox-turn', { agent: 'antigravity', session: APP, surface: IDE, seq }, T + 52_000), /INVALID_MAILBOX_CALL/)
  assert.throws(() => w.hub.act('mailbox-turn', { agent: 'gemini', session: 'synthetic-gemini', surface: 'CLI', seq: 1 }, T + 52_000), /INVALID_MAILBOX_CALL/)
}))

test('no turn log, or one that cannot be read, holds the wake', () => using(w => {
  w.ready(APP)
  w.poll(T)
  assert.equal(w.send(APP, 'm-file', T).line, 'now')
  const kept = readFileSync(w.log(APP))
  rmSync(w.log(APP))
  assert.deepEqual(w.poll(T + 1000), { wakes: [] })
  // A directory in its place holds too.
  mkdirSync(w.log(APP))
  assert.deepEqual(w.poll(T + 1000), { wakes: [] })
  rmdirSync(w.log(APP))
  // So does a log over the 16 MB the board reads (a sparse file of that size, written only in its first bytes).
  writeFileSync(w.log(APP), kept)
  truncateSync(w.log(APP), 16 * 1024 * 1024 + 1)
  assert.deepEqual(w.poll(T + 1000), { wakes: [] })
  writeFileSync(w.log(APP), kept)
  assert.equal(w.poll(T + 2000).wakes[0]?.id, 'm-file')
}))

test('a Stop that read the log\'s size before the next turn\'s take does not end that turn, whose line could not be appended (codex_786)', () => using(w => {
  // The turn's start line is in the log, and a Stop hook reads the log's size as its first act, before its input.
  w.enroll(APP, IDE, T - 40_000)
  const size = w.sizeOf(APP)
  assert.equal(size, 35)
  // The next turn starts while that Stop is still working: its line cannot be appended, and its take sends the count plus one.
  delete w.reports[APP]
  assert.equal(w.enroll(APP, IDE, T - 30_000, undefined, { isAppendLost: true }), null)
  assert.equal(w.hub.snapshot(T - 30_000).mailboxes[0].busySeq, 2)
  // The Stop appends its line with the size it read first, then the model reports waiting and a message is sent.
  w.stop(APP, T - 20_000, false, { size })
  assert.match(w.text(APP).slice(35), STOP_LINES)
  assert.deepEqual(turnsOfLog(w.text(APP)), { started: 1, stopped: 1, stops: stopsOf(w.text(APP)), size: w.sizeOf(APP) })
  w.poll(T)
  assert.equal(w.send(APP, 'm-786', T).line, 'now')
  // Ten seconds on: one stopped against a take that sent two, so no wake is listed and an attempt is refused.
  assert.deepEqual(w.poll(T + 15_000), { wakes: [] })
  assert.deepEqual(w.hub.act('wake-attempt', { id: 'm-786', nonce: w.nonceOf('m-786') }, T + 15_000), { ok: false, code: 'NOT_HELD' })
  // That turn's own Stop ends no line of its own, so the hold stays until the next turn's take hands the message over.
  w.stopSeen(APP, T + 30_000)
  assert.deepEqual(w.poll(T + 30_000 + WAKE_IDLE_MS), { wakes: [] })
  const handed = w.enroll(APP, IDE, T + 50_000)
  assert.equal(handed?.id, 'm-786')
  w.hub.act('mailbox-accept', { agent: 'antigravity', session: APP, id: handed.id, nonce: handed.nonce }, T + 50_500)
  w.stopSeen(APP, T + 60_000)
  w.send(APP, 'm-after', T + 60_000)
  assert.deepEqual(w.poll(T + 60_000 + WAKE_IDLE_MS).wakes.map(one => one.id), ['m-after'])
}))

test('a start appended after a Stop read the log\'s size stays open and holds the wake', () => using(w => {
  w.enroll(APP, IDE, T - 40_000)
  const size = w.sizeOf(APP)
  // The next turn's line lands after the Stop read the size and before its line: it begins at or after that size.
  w.enroll(APP, IDE, T - 25_000)
  w.stop(APP, T - 20_000, false, { size })
  assert.equal(w.text(APP).lastIndexOf('S ') >= size, true)
  assert.deepEqual(turnsOfLog(w.text(APP)), { started: 2, stopped: 1, stops: stopsOf(w.text(APP)), size: w.sizeOf(APP) })
  w.poll(T)
  assert.equal(w.send(APP, 'm-open', T).line, 'now')
  assert.deepEqual(w.poll(T + 60_000), { wakes: [] })
  // That turn's own Stop reads the log's size after both lines, and the wake follows it by 10 s.
  w.stopSeen(APP, T + 61_000)
  assert.deepEqual(w.poll(T + 61_000 + WAKE_IDLE_MS - 1), { wakes: [] })
  assert.deepEqual(w.poll(T + 61_000 + WAKE_IDLE_MS).wakes.map(one => one.id), ['m-open'])
}))

test('a turn end\'s open keeps the surface a live mailbox has, and makes a missing one with the surface it names (#1838)', () => using(w => {
  // agy TUI started the session's last turn; a late turn end from the app opens it again and does not move it.
  w.enroll(APP, TUI, T - 10_000)
  w.hub.act('mailbox-open', { agent: 'antigravity', session: APP, surface: IDE }, T - 5_000)
  assert.equal(w.hub.snapshot(T).mailboxes.find(one => one.session === APP).surface, TUI)
  // An open that names no surface is refused, live mailbox or not (codex_1047).
  assert.throws(() => w.hub.act('mailbox-open', { agent: 'antigravity', session: APP }, T - 4_000), /INVALID_TEXT/)
  w.hub.act('mailbox-open', { agent: 'antigravity', session: APP_2, surface: IDE }, T)
  assert.equal(w.hub.snapshot(T).mailboxes.find(one => one.session === APP_2).surface, IDE)
}))

test('two Stops that read the same size end the same turns, and a start appended after both reads still holds the wake', () => using(w => {
  w.enroll(APP, IDE, T - 40_000)
  const size = w.sizeOf(APP)
  // The first Stop appends; a new turn's line lands; the second Stop, with the same size, appends after it.
  w.stop(APP, T - 30_000, false, { size })
  w.enroll(APP, IDE, T - 24_000)
  w.stop(APP, T - 20_000, false, { size })
  assert.deepEqual(turnsOfLog(w.text(APP)), { started: 2, stopped: 1, stops: stopsOf(w.text(APP)), size: w.sizeOf(APP) })
  w.poll(T)
  w.send(APP, 'm-overlap', T)
  assert.deepEqual(w.poll(T + 60_000), { wakes: [] })
  // That turn's own Stop ends it, and the wake goes in 10 s later.
  w.stopSeen(APP, T + 61_000)
  assert.deepEqual(w.poll(T + 61_000 + WAKE_IDLE_MS).wakes.map(one => one.id), ['m-overlap'])
}))

test('a Stop ends every start that begins before the size it read, in one appended line', () => using(w => {
  // Two model calls of one turn each appended a start line.
  w.enroll(APP, IDE, T - 40_000)
  w.enroll(APP, IDE, T - 39_000)
  const before = w.text(APP)
  assert.equal(before.length, 70)
  w.stop(APP, T - 20_000)
  const added = w.text(APP).slice(before.length)
  assert.equal(w.text(APP).startsWith(before), true)
  assert.equal(added.startsWith(`\nE 70 ${T - 20_000} `), true)
  assert.match(added, STOP_LINES)
  assert.deepEqual(turnsOfLog(w.text(APP)), { started: 2, stopped: 2, stops: stopsOf(w.text(APP)), size: w.sizeOf(APP) })
  // The standing edge: a next turn whose line landed before the size was read is ended by that Stop too.
  w.enroll(APP, IDE, T - 10_000)
  w.stop(APP, T - 9_000)
  assert.deepEqual(turnsOfLog(w.text(APP)), { started: 3, stopped: 3, stops: stopsOf(w.text(APP)), size: w.sizeOf(APP) })
  // No lock and no temporary file is left (the board's own server lock is not the Stop's).
  assert.deepEqual(readdirSync(dirname(w.log(APP))).filter(name => name.includes('.turns.') && !name.endsWith('.turns.log')), [])
}))

test('a line appended while a wake-attempt decides undoes the saved start, so the attempt is refused and the turn takes the message', () => {
  let isStarting = false, seq
  const w = world(undefined, undefined, (_agent, session) => { if (isStarting) { isStarting = false; seq = w.appendStart(session) } })
  try {
    w.ready(APP)
    w.poll(T)
    w.send(APP, 'm-undo', T)
    const [wake] = w.poll(T + 1000).wakes
    // The person starts a turn as the attempt reads the log: the hook's line lands after the attempt's read, before its
    // second look at the log's size.
    isStarting = true
    assert.deepEqual(w.hub.act('wake-attempt', { id: wake.id, nonce: wake.nonce }, T + 1000), { ok: false, code: 'NOT_HELD' })
    assert.equal(isStarting, false)
    assert.equal(w.saved('m-undo').woke, undefined)
    assert.deepEqual(w.poll(T + 1100), { wakes: [] })
    // The turn's hook goes on with its take, which hands the message over.
    assert.equal(w.enroll(APP, IDE, T + 1200, undefined, { seq }).id, 'm-undo')
  } finally { w.close() }
})

test('a wake-attempt whose undo cannot be saved answers with an error, so the sidecar sends nothing, and the saved start keeps the message to the turn\'s take', () => {
  const write = fs.writeFileSync
  let isArmed = false, saves = 0, seq
  const w = world(undefined, undefined, (_agent, session) => {
    if (!isArmed) return
    isArmed = false
    seq = w.appendStart(session)
    // The attempt's own save goes through; its undo finds the disk full.
    fs.writeFileSync = (path, ...rest) => {
      if (String(path).includes('messages.json.') && (saves += 1) === 2) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
      return write(path, ...rest)
    }
    syncBuiltinESMExports()
  })
  try {
    w.ready(APP)
    w.poll(T)
    w.send(APP, 'm-full', T)
    const [wake] = w.poll(T + 1000).wakes
    isArmed = true
    try {
      assert.throws(() => w.hub.act('wake-attempt', { id: wake.id, nonce: wake.nonce }, T + 1000), /ENOSPC/)
    } finally { fs.writeFileSync = write; syncBuiltinESMExports() }
    assert.equal(saves, 2)
    // The sidecar runs nothing on an error. The start stays saved, so the card reads waking and no second wake is handed out.
    assert.equal(w.saved('m-full').woke, T + 1000)
    assert.equal(w.shown('m-full', T + 1000).wake, 'started')
    assert.deepEqual(w.poll(T + 1100), { wakes: [] })
    assert.equal(w.enroll(APP, IDE, T + 1200, undefined, { seq }).id, 'm-full')
  } finally { w.close() }
})

test('a wake-attempt takes no lock and reads the log\'s size again after saving the start', () => using(w => {
  w.ready(APP)
  w.poll(T)
  w.send(APP, 'm-nolock', T)
  const [wake] = w.poll(T + 1000).wakes
  // A lock file an older hook left stays as it is: no lock is read, waited for or made.
  const lock = join(dirname(w.log(APP)), `${mailboxId('antigravity', APP)}.turns.json.lock`)
  const held = JSON.stringify({ version: 1, pid: process.pid, started: T, token: 'b'.repeat(32) })
  writeFileSync(lock, held)
  // Each time the board looks at the turn log, whether the attempt's start is saved yet.
  const looks = [], look = fs.lstatSync
  fs.lstatSync = (path, ...rest) => { if (String(path).endsWith('.turns.log')) looks.push(w.saved('m-nolock').woke !== undefined); return look(path, ...rest) }
  syncBuiltinESMExports()
  try {
    assert.deepEqual(w.hub.act('wake-attempt', { id: wake.id, nonce: wake.nonce }, T + 1000), { ok: true })
  } finally { fs.lstatSync = look; syncBuiltinESMExports() }
  assert.equal(readFileSync(lock, 'utf8'), held)
  assert.equal(w.saved('m-nolock').woke, T + 1000)
  assert.ok(looks.length >= 2, JSON.stringify(looks))
  assert.equal(looks[0], false)
  assert.equal(looks.at(-1), true)
}))

// The windows the owner accepted (docs/dev/plan-0.25.1.md, M5b), two on 2026-11-18 and one on 2026-11-20, pinned as the board
// meets them.
test('a turn whose start hook never ran is woken into, the first window the owner accepted on 2026-11-18, while a turn its hook marked is held', () => using(w => {
  w.ready(APP); w.ready(APP_2)
  w.poll(T)
  w.send(APP, 'm-marked', T)
  w.send(APP_2, 'm-unmarked', T)
  // Both people start a turn whose take never reaches the board. In APP the hook's line is in the log, which holds the
  // wake; in APP_2 the hook never ran, so nothing on disk or on the board says a turn runs, and the wake goes in.
  assert.equal(w.enroll(APP, IDE, T + 500, undefined, { isTakeLost: true }), null)
  assert.deepEqual(w.poll(T + 1000).wakes.map(one => one.id), ['m-unmarked'])
}))

test('a turn the person starts after the board\'s yes to a wake takes the message once, the second window the owner accepted on 2026-11-18, and the next wake waits for that turn\'s Stop', () => using(w => {
  w.ready(APP)
  w.poll(T)
  w.send(APP, 'm-yes', T)
  const [wake] = w.poll(T + 1000).wakes
  assert.deepEqual(w.hub.act('wake-attempt', { id: wake.id, nonce: wake.nonce }, T + 1000), { ok: true })
  // The person starts a turn before the sidecar's send-message lands. The board has said yes and cannot take it back: the
  // turn's hook hands the message to the person's turn, and the sidecar's send goes into that turn.
  const handed = w.enroll(APP, IDE, T + 1300)
  assert.equal(handed.id, 'm-yes')
  w.hub.act('mailbox-accept', { agent: 'antigravity', session: APP, id: handed.id, nonce: handed.nonce }, T + 1400)
  w.hub.act('wake-report', { id: wake.id, nonce: wake.nonce, status: 'sent' }, T + 1540)
  // The message went in once, and one sent during that turn waits for its Stop.
  w.send(APP, 'm-next', T + 2000)
  assert.deepEqual(w.poll(T + 60_000), { wakes: [] })
  w.stopSeen(APP, T + 60_000)
  assert.deepEqual(w.poll(T + 60_000 + WAKE_IDLE_MS).wakes.map(one => one.id), ['m-next'])
}))

test('a turn the person starts just before the board\'s yes, whose hook appends its start only after the attempt\'s second size read, takes the message once, the third window the owner accepted on 2026-11-20', () => using(w => {
  w.ready(APP)
  w.poll(T)
  w.send(APP, 'm-blind', T)
  const [wake] = w.poll(T + 1000).wakes
  // The app has begun the person's turn and launched its hook, which has not appended its line yet (58 to 94 ms in C3's
  // runs, plus the app's own delay before it launches the hook): nothing on disk says a turn runs, and the board says yes.
  assert.deepEqual(w.hub.act('wake-attempt', { id: wake.id, nonce: wake.nonce }, T + 1000), { ok: true })
  assert.equal(w.saved('m-blind').woke, T + 1000)
  // The line lands after the attempt's second look, so the start stands; the turn's take hands the message over, once.
  assert.equal(w.enroll(APP, IDE, T + 1090).id, 'm-blind')
  assert.deepEqual(w.poll(T + 1100), { wakes: [] })
}))

test('a turn start whose line cannot be appended before the board\'s yes takes the message once, the third window\'s write-fault case the owner accepted on 2026-11-26', () => using(w => {
  w.ready(APP)
  w.poll(T)
  w.send(APP, 'm-fault', T)
  const [wake] = w.poll(T + 1000).wakes
  // The person starts a turn and neither the worker nor the board script can append its line, so the attempt sees no sign of
  // it and answers yes. The window lasts until the take lands, at most 2 s.
  assert.deepEqual(w.hub.act('wake-attempt', { id: wake.id, nonce: wake.nonce }, T + 1000), { ok: true })
  // The turn's take hands the message over once, and no second wake follows for that Stop.
  const handed = w.enroll(APP, IDE, T + 1200, undefined, { isAppendLost: true })
  assert.equal(handed.id, 'm-fault')
  w.hub.act('mailbox-accept', { agent: 'antigravity', session: APP, id: handed.id, nonce: handed.nonce }, T + 1250)
  w.send(APP, 'm-next', T + 1300)
  assert.deepEqual(w.poll(T + 1400 + WAKE_IDLE_MS), { wakes: [] })
  // That turn left no line, so its Stop ends nothing new and the take's count keeps the wake held: a delay, never a wake into
  // a turn. The next turn's take hands the next message over, and the wake follows that turn's Stop.
  w.stopSeen(APP, T + 20_000)
  assert.deepEqual(w.poll(T + 20_000 + WAKE_IDLE_MS), { wakes: [] })
  const next = w.enroll(APP, IDE, T + 40_000)
  assert.equal(next.id, 'm-next')
  w.hub.act('mailbox-accept', { agent: 'antigravity', session: APP, id: next.id, nonce: next.nonce }, T + 40_100)
  w.stopSeen(APP, T + 41_000)
  w.send(APP, 'm-after', T + 41_000)
  assert.deepEqual(w.poll(T + 41_000 + WAKE_IDLE_MS).wakes.map(one => one.id), ['m-after'])
}))

test('a peer message queued before the board message starts no wake while the next turn would take the peer message', () => using(w => {
  w.ready(APP)
  w.poll(T)
  const peer = w.hub.act('register', { agent: 'gemini', session: 'peer-session', surface: 'CLI', turn: 'peer-turn' }, T)
  w.hub.act('send', { id: 'm-peer', target: mailboxId('antigravity', APP), turn: 'session', text: 'Synthetic peer note', source: peer.id, secret: peer.secret }, T)
  assert.equal(w.send(APP, 'm-board', T).line, 'now')
  // The next turn's hook takes the peer message first, so a wake would leave the board message queued under a woken card.
  assert.deepEqual(w.poll(T + 1000), { wakes: [] })
  assert.equal(w.shown('m-board', T + 1000).wake, undefined)
  // The person's next turn takes the peer message; after that turn's Stop the board message is the one to wake.
  const handed = w.enroll(APP, IDE, T + 2000)
  assert.equal(handed.id, 'm-peer')
  w.hub.act('mailbox-accept', { agent: 'antigravity', session: APP, id: handed.id, nonce: handed.nonce }, T + 2100)
  w.stopSeen(APP, T + 5000)
  assert.equal(w.poll(T + 5000 + WAKE_IDLE_MS).wakes[0]?.id, 'm-board')
}))

test('a woken message whose turn\'s claim is handed back goes back to the queue at once', () => using(w => {
  const REF = '0123456789ab'
  w.ready(APP)
  w.poll(T)
  w.send(APP, 'm-woken', T)
  const [wake] = w.poll(T + 1000).wakes
  assert.deepEqual(w.hub.act('wake-attempt', { id: wake.id, nonce: wake.nonce }, T + 1000), { ok: true })
  // The woken turn's hook claims the message, stops waiting before it could show it, and hands the claim back.
  assert.equal(w.enroll(APP, IDE, T + 1500, REF).id, 'm-woken')
  assert.deepEqual(w.hub.act('mailbox-release', { agent: 'antigravity', session: APP, ref: REF }, T + 1600), { ok: true })
  assert.equal(w.saved('m-woken').status, 'queued')
  assert.equal(w.saved('m-woken').ref, undefined)
  // The next take has it at once, not after the claim's lease; it is never woken a second time.
  w.stopSeen(APP, T + 2000)
  assert.deepEqual(w.poll(T + 2000 + WAKE_IDLE_MS), { wakes: [] })
  assert.equal(w.enroll(APP, IDE, T + 2000 + WAKE_IDLE_MS).id, 'm-woken')
}))

// Antigravity's real hook (scripts/codex-local.ts) run in a process of its own, `AGY_COUNT` times for one conversation,
// writing after each run what its turn log reads (null for no log). It waits for the processes named in `AGY_PEERS` to be
// ready first, so their hooks run at the same time.
const HOOKS = `
import { registerHooks } from 'node:module'
import { existsSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
    return next(specifier + '.ts', context)
  }
} })
const { AGY_REPO: repo, AGY_HOME: home, AGY_NAME: name, AGY_EVENT: event, AGY_COUNT: count, AGY_PEERS: peers, AGY_SESSION: session } = process.env
const load = file => import(new URL(file, repo).href)
const { runCodexLocal } = await load('scripts/codex-local.ts')
const { readTurnLog } = await load('scripts/board-messaging.ts')
const { defaultMessagesDirectory } = await load('scripts/runtime-folder.ts')
const { EN } = await load('hooks/strings-en.ts')
const root = join(home, '.agent-board'), progress = join(root, 'progress.md')
const messages = defaultMessagesDirectory(progress, home, process.env, process.platform)
writeFileSync(join(home, 'ready-' + name), '')
const until = Date.now() + 20000
while (Date.now() < until && !peers.split(',').every(peer => existsSync(join(home, 'ready-' + peer)))) await new Promise(done => setTimeout(done, 10))
const seen = []
for (let index = 0; index < Number(count); index += 1) {
  await runCodexLocal(['--agent-status', '--agent', 'antigravity', '--state', event === 'Stop' ? 'waiting' : 'working', '--event', event, '--home', home, '--data-dir', root, '--progress-file', progress], progress, EN, { conversationId: session }, { output: () => {} })
  const turns = readTurnLog(messages, 'antigravity', session)
  seen.push(turns === undefined ? null : { started: turns.started, stopped: turns.stopped })
}
writeFileSync(join(home, 'seen-' + name + '.json'), JSON.stringify(seen))
`

test('two hooks of one conversation with no lock get increasing turn numbers', async () => {
  const { defaultMessagesDirectory } = await import('../scripts/runtime-folder.ts')
  const home = mkdtempSync(join(tmpdir(), 'agy-order-'))
  // The hooks find the messages folder from the environment; without XDG_RUNTIME_DIR it is under this home on every system.
  const env = { ...process.env }
  delete env.XDG_RUNTIME_DIR
  const root = join(home, '.agent-board'), progress = join(root, 'progress.md')
  const messages = defaultMessagesDirectory(progress, home, env, process.platform)
  const file = join(messages, `${mailboxId('antigravity', APP)}.turns.log`)
  // No time limit is passed, so a slow computer only makes the run slower.
  const hooks = (name, event, count, peers = name) => new Promise((done, fail) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', HOOKS], {
      env: { ...env, AGY_REPO: new URL('../', import.meta.url).href, AGY_HOME: home, AGY_NAME: name, AGY_EVENT: event, AGY_COUNT: String(count), AGY_PEERS: peers, AGY_SESSION: APP },
      stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
    })
    let errors = ''
    child.stderr.on('data', chunk => { errors += chunk })
    child.on('error', fail)
    child.on('exit', code => code === 0 ? done(JSON.parse(readFileSync(join(home, `seen-${name}.json`), 'utf8'))) : fail(new Error(`${name} exited ${code}: ${errors}`)))
  })
  try {
    mkdirSync(root, { recursive: true })
    // With no messages folder no board has run here: the hook makes none, since only a board makes it, private.
    assert.deepEqual(await hooks('none', 'PreInvocation', 1), [null])
    assert.equal(existsSync(messages), false)
    mkdirSync(messages, { recursive: true })
    const COUNT = 8
    const [first, second] = await Promise.all([hooks('a', 'PreInvocation', COUNT, 'a,b'), hooks('b', 'PreInvocation', COUNT, 'a,b')])
    // Each process reads a larger number after each of its hooks, and no start is lost between the two.
    for (const seen of [first, second]) {
      assert.equal(seen.length, COUNT)
      assert.ok(seen.every((turns, index) => index === 0 || turns.started > seen[index - 1].started), JSON.stringify(seen))
    }
    // Sixteen whole start lines, each token once, and no lock or temporary file beside the log.
    const lines = readFileSync(file, 'latin1').split('\n').filter(line => line !== '')
    assert.equal(lines.length, 2 * COUNT)
    assert.ok(lines.every(line => /^S [0-9a-f]{32}$/.test(line)), lines.join(' '))
    assert.equal(new Set(lines).size, 2 * COUNT)
    assert.deepEqual(readdirSync(messages).filter(name => name.includes('.turns.') && name !== basename(file)), [])
    // The conversation's Stop ends the last turn started, at its own time, with the size the log had.
    const before = Date.now(), size = statSync(file).size
    assert.deepEqual(await hooks('stop', 'Stop', 1), [{ started: 2 * COUNT, stopped: 2 * COUNT }])
    const text = readFileSync(file, 'latin1')
    const [, b, at] = /\nE (\d+) (\d+) [0-9a-f]{32}\n$/.exec(text)
    assert.equal(Number(b), size)
    assert.ok(Number(at) >= before && Number(at) <= Date.now(), at)
    // The file is named by the mailbox id, so no session id is in a path a person sees.
    assert.ok(readdirSync(messages).every(name => !name.includes(APP)), readdirSync(messages).join(' '))
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
  }
})

// The hook worker (hooks/hook-safety.ts) with a stand-in board script, which writes down the turn mark the worker handed
// it in AGY_SEEN and, with AGY_SLOW set, never ends, like a board script the worker stops at its deadline.
const standIn = version => `globalThis.AGENT_BOARD = {"hookVersion":${version},}
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
const mark = process.env.AGENT_BOARD_TURN_MARK
// What the turn log holds while this board script runs.
if (process.env.AGY_LOG_SEEN) writeFileSync(process.env.AGY_LOG_SEEN, readFileSync(JSON.parse(mark).file, 'latin1'))
// The Stop line a board script appends for a worker that could not, with the token that worker handed on; with 'other', the
// line another worker with the same size appends while this one runs.
if (process.env.AGY_APPEND) appendFileSync(JSON.parse(mark).file, '\\nE ' + JSON.parse(mark).size + ' 5 ' + (process.env.AGY_APPEND === 'other' ? 'a'.repeat(32) : JSON.parse(mark).id) + '\\n')
// Runs until the test writes the file it names, at most 15 s, so a test that stops the worker can end this script too.
if (process.env.AGY_HOLD) {
  writeFileSync(process.env.AGY_HOLD + '.pid', String(process.pid))
  const until = Date.now() + 15000
  setInterval(() => { if (existsSync(process.env.AGY_HOLD) || Date.now() > until) process.exit(0) }, 20)
}
// Whole or not there: the worker can stop this script at its deadline in the middle of a write (#2243).
writeFileSync(process.env.AGY_SEEN + '.part', JSON.stringify(mark ?? null))
renameSync(process.env.AGY_SEEN + '.part', process.env.AGY_SEEN)
if (process.env.AGY_SLOW) setInterval(() => {}, 1000)
`

// The hook worker (hooks/hook-safety.ts) in a home of its own, with the stand-in board script above. `hook` runs it for one
// event of APP's conversation and returns the mark it handed the board script, null for none.
const workerHome = async () => {
  const { hookWorker, HOOK_VERSION } = await import('../hooks/hook-safety.ts')
  const { defaultMessagesDirectory } = await import('../scripts/runtime-folder.ts')
  const home = mkdtempSync(join(tmpdir(), 'agy-worker-'))
  const env = { ...process.env }
  delete env.XDG_RUNTIME_DIR
  delete env.AGENT_BOARD_TURN_MARK
  const root = join(home, '.agent-board'), progress = join(root, 'progress.md'), script = join(root, 'agent-board.mjs'), worker = join(root, 'agent-board-hook.mjs'), seen = join(home, 'seen.json')
  const messages = defaultMessagesDirectory(progress, home, env, process.platform)
  const file = join(messages, `${mailboxId('antigravity', APP)}.turns.log`)
  const text = () => existsSync(file) ? readFileSync(file, 'latin1') : ''
  mkdirSync(root, { recursive: true })
  writeFileSync(script, standIn(HOOK_VERSION))
  writeFileSync(worker, hookWorker(home, script, 'const isBoardRequest = () => false', root))
  // A queued event's replay is held, as a live worker's claim holds it, so no replay runs the stand-in again.
  const named = process.platform === 'win32' ? resolve(progress).toLowerCase() : resolve(progress)
  writeFileSync(join(root, `hook-recovery-${createHash('sha256').update(named).digest('hex')}.json`), JSON.stringify({ version: 1, pid: process.pid, token: createHash('sha256').update(root).digest('hex').slice(0, 32), created: Date.now() }))
  const argsOf = event => ['--hook-version', String(HOOK_VERSION), '--hook-event', event, '--agent-status', '--agent', 'antigravity', '--state', event === 'Stop' ? 'waiting' : 'working', '--event', event, '--progress-file', progress]
  const input = event => JSON.stringify({ conversationId: APP, hookEventName: event })
  const hook = (event, extra = {}, { deadline, nodeArgs = [] } = {}) => {
    rmSync(seen, { force: true })
    const args = argsOf(event)
    const result = spawnSync(process.execPath, [...nodeArgs, worker, ...args, ...(deadline === undefined ? [] : ['--hook-deadline', String(deadline)])], {
      env: { ...env, AGY_SEEN: seen, ...extra }, input: input(event), encoding: 'utf8', windowsHide: true, timeout: 10000,
    })
    assert.equal(result.status, 0, result.stderr)
    if (!existsSync(seen)) return undefined
    const handed = JSON.parse(readFileSync(seen, 'utf8'))
    return handed === null ? null : JSON.parse(handed)
  }
  // A preload that refuses the worker's appends to the turn log, every time it is tried, and nothing else.
  const refuse = join(home, 'refuse.cjs')
  writeFileSync(refuse, `const fs = require('node:fs'), open = fs.openSync
fs.openSync = (target, flags, ...rest) => { if (String(target).endsWith('.turns.log') && flags === 'a') throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); return open(target, flags, ...rest) }
`)
  // A preload under which the worker's write to the turn log with this beginning fails every time, or is cut: after 10
  // bytes, or, for 'newline', just before its final newline.
  const faulty = (name, beginning, cut) => {
    const preload = join(home, `${name}.cjs`)
    writeFileSync(preload, `const fs = require('node:fs'), write = fs.writeSync
fs.writeSync = (fd, data, ...rest) => {
  if (!Buffer.isBuffer(data) || !data.toString('latin1').startsWith(${JSON.stringify(beginning)})) return write(fd, data, ...rest)
  ${cut ? `return write(fd, data, 0, ${cut === 'newline' ? 'data.length - 1' : 10})` : "throw Object.assign(new Error('EIO'), { code: 'EIO' })"}
}
`)
    return preload
  }
  // The same worker in the background, for a test that stops it as a host does.
  const start = (event, extra) => {
    rmSync(seen, { force: true })
    const child = spawn(process.execPath, [worker, ...argsOf(event)], { env: { ...env, AGY_SEEN: seen, ...extra }, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
    child.stdin.end(input(event))
    return child
  }
  return { home, root, messages, file, text, seen, hook, start, refuse, faulty, close: () => rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) }
}
// Antigravity's real board script (scripts/codex-local.ts, through HOOKS) for one event of APP's conversation, given the mark
// a hook worker handed it; it answers what the turn log reads after it.
const boardRun = (home, name, event, handed) => new Promise((done, fail) => {
  const env = { ...process.env }
  delete env.XDG_RUNTIME_DIR
  delete env.AGENT_BOARD_TURN_MARK
  const child = spawn(process.execPath, ['--input-type=module', '-e', HOOKS], {
    env: { ...env, AGY_REPO: new URL('../', import.meta.url).href, AGY_HOME: home, AGY_NAME: name, AGY_EVENT: event, AGY_COUNT: '1', AGY_PEERS: name, AGY_SESSION: APP, ...(handed === undefined ? {} : { AGENT_BOARD_TURN_MARK: handed }) },
    stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
  })
  let errors = ''
  child.stderr.on('data', chunk => { errors += chunk })
  child.on('error', fail)
  child.on('exit', code => code === 0 ? done(JSON.parse(readFileSync(join(home, `seen-${name}.json`), 'utf8'))) : fail(new Error(`${name} exited ${code}: ${errors}`)))
})
const boardHome = async () => {
  const { defaultMessagesDirectory } = await import('../scripts/runtime-folder.ts')
  const home = mkdtempSync(join(tmpdir(), 'agy-handed-'))
  const env = { ...process.env }
  delete env.XDG_RUNTIME_DIR
  const progress = join(home, '.agent-board', 'progress.md')
  const messages = defaultMessagesDirectory(progress, home, env, process.platform)
  const file = join(messages, `${mailboxId('antigravity', APP)}.turns.log`)
  const text = () => existsSync(file) ? readFileSync(file, 'latin1') : ''
  return { home, messages, file, text, run: (name, event, handed) => boardRun(home, name, event, handed), close: () => rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) }
}

test('the hook worker appends an Antigravity turn\'s start before the board script runs, so a board script stopped at its deadline still leaves it', async () => {
  const h = await workerHome()
  try {
    // No board has made the messages folder: the worker writes nothing, makes no folder, and hands on no mark, not
    // even one its own parent set.
    assert.equal(h.hook('PreInvocation', { AGENT_BOARD_TURN_MARK: JSON.stringify({ file: h.file, mark: 'start', token: 'a'.repeat(32) }) }), null)
    assert.equal(existsSync(h.messages), false)
    mkdirSync(h.messages, { recursive: true })
    // A board script that never ends is stopped at the worker's deadline and its event is queued; the turn's line is there:
    // 35 bytes, whole, named by a random token and no date.
    h.hook('PreInvocation', { AGY_SLOW: '1' }, { deadline: Date.now() + 1500 })
    assert.match(h.text(), START_LINE)
    assert.equal(readdirSync(join(h.root, 'pending')).filter(name => name.endsWith('.json')).length, 1)
    // A Stop reads the log's size as its first act, before its input: a start that lands right after that read (a preload
    // that wraps the read appends one) begins at or after the size the Stop's line names, so it stays open.
    const late = join(h.home, 'late.cjs')
    writeFileSync(late, `const fs = require('node:fs'), look = fs.lstatSync
let isDone = false
fs.lstatSync = (target, ...rest) => {
  const found = look(target, ...rest)
  if (!isDone && String(target).endsWith('.turns.log')) { isDone = true; fs.appendFileSync(target, 'S ' + 'e'.repeat(32) + '\\n') }
  return found
}
`)
    const before = Date.now()
    const stopped = h.hook('Stop', {}, { nodeArgs: ['--require', late] })
    assert.deepEqual(Object.keys(stopped).sort(), ['file', 'mark', 'token'])
    assert.equal(stopped.file, h.file)
    assert.equal(stopped.mark, 'stop')
    assert.match(stopped.token, /^[0-9a-f]{32}$/)
    const [, b, at, token] = /\nE (\d+) (\d+) ([0-9a-f]{32})\n\nER 35 \3\n$/.exec(h.text())
    assert.equal(Number(b), 35)
    assert.ok(Number(at) >= before && Number(at) <= Date.now(), at)
    assert.equal(token, stopped.token)
    assert.deepEqual(turnsOfLog(h.text()), { started: 2, stopped: 1, stops: stopsOf(h.text()), size: h.text().length })
    // A healthy board script is told which file the worker wrote, which mark and the token of its line.
    const started = h.hook('PreInvocation')
    assert.deepEqual(Object.keys(started).sort(), ['file', 'mark', 'token'])
    assert.equal(started.mark, 'start')
    assert.ok(h.text().endsWith(`\nS ${started.token}\n`))
    assert.equal(startSeq(h.messages, 'antigravity', APP, started.token), 3)
    // Nothing else is left beside the log: no lock, no record and no temporary file.
    assert.deepEqual(readdirSync(h.messages), [basename(h.file)])
  } finally { h.close() }
})

test('a turn start the hook worker could not append is appended by the board script, once', async () => {
  const h = await workerHome()
  try {
    mkdirSync(h.messages, { recursive: true })
    // The log refuses each of the worker's three appends: it hands on nothing and writes nothing.
    assert.equal(h.hook('PreInvocation', {}, { nodeArgs: ['--require', h.refuse] }), null)
    assert.equal(existsSync(h.file), false)
    // The board script appends one line and sends its number.
    assert.deepEqual(await boardRun(h.home, 'a', 'PreInvocation', undefined), [{ started: 1, stopped: 0 }])
    assert.match(h.text(), START_LINE)
  } finally { h.close() }
})

test('the board script takes the start the hook worker appended and does not append the turn again', async () => {
  const b = await boardHome()
  try {
    mkdirSync(b.messages, { recursive: true })
    const one = 'a'.repeat(32), two = 'b'.repeat(32)
    // Turn one has started and stopped; the worker appended turn two's line, so the board script counts the turn once.
    writeFileSync(b.file, `S ${one}\n\nE 35 5 ${'c'.repeat(32)}\nS ${two}\n`)
    const kept = b.text()
    assert.equal(startSeq(b.messages, 'antigravity', APP, one), 1)
    assert.equal(startSeq(b.messages, 'antigravity', APP, two), 2)
    // A token the log does not hold takes the number of starts plus one.
    assert.equal(startSeq(b.messages, 'antigravity', APP, 'd'.repeat(32)), 3)
    assert.deepEqual(await b.run('a', 'PreInvocation', JSON.stringify({ file: b.file, mark: 'start', token: two })), [{ started: 2, stopped: 1 }])
    assert.equal(b.text(), kept)
    // A token for another file or for the other mark is not taken: the board script appends the turn itself.
    assert.deepEqual(await b.run('b', 'PreInvocation', JSON.stringify({ file: `${b.file}.other`, mark: 'start', token: 'd'.repeat(32) })), [{ started: 3, stopped: 1 }])
    assert.deepEqual(await b.run('c', 'PreInvocation', JSON.stringify({ file: b.file, mark: 'stop', token: 'd'.repeat(32) })), [{ started: 4, stopped: 1 }])
    assert.equal(b.text().split('\n').filter(line => /^S [0-9a-f]{32}$/.test(line)).length, 4)
    // A Stop with no mark at all reads the log's size itself and appends its one line, which ends all four.
    assert.deepEqual(await b.run('d', 'Stop', 'null'), [{ started: 4, stopped: 4 }])
    // With no log, a start's number is one.
    rmSync(b.file)
    assert.equal(startSeq(b.messages, 'antigravity', APP, undefined), 1)
  } finally { b.close() }
})

test('a Stop whose worker cannot append hands the size it read to the board script, which ends exactly the turns before it', async () => {
  const h = await workerHome()
  try {
    mkdirSync(h.messages, { recursive: true })
    assert.equal(h.hook('PreInvocation').mark, 'start')
    const size = h.text().length
    // The log refuses the worker's three appends: it hands on the size it read first and writes nothing.
    const handed = h.hook('Stop', {}, { nodeArgs: ['--require', h.refuse] })
    assert.deepEqual(handed, { file: h.file, mark: 'stop', size, id: handed.id })
    assert.match(handed.id, /^[0-9a-f]{32}$/)
    assert.equal(h.text().length, size)
    // The next turn's start lands after the worker's read; the board script appends the size it was handed, so that start stays open.
    appendFileSync(h.file, `S ${'f'.repeat(32)}\n`)
    assert.deepEqual(await boardRun(h.home, 'stop', 'Stop', JSON.stringify(handed)), [{ started: 2, stopped: 1 }])
    assert.match(h.text(), new RegExp(`\\nE ${size} \\d+ ${handed.id}\\n$`))
  } finally { h.close() }
})

test('a turn log that is a link or has a second name is never written through, by the hook worker or the board script', async () => {
  const h = await workerHome()
  try {
    mkdirSync(h.messages, { recursive: true })
    const outside = join(h.home, 'outside.txt'), missing = join(h.home, 'made-through-a-link.txt')
    writeFileSync(outside, 'kept')
    const cases = [['a second name', () => fs.linkSync(outside, h.file)], ['a link', () => fs.symlinkSync(outside, h.file, 'file')], ['a link to no file yet', () => fs.symlinkSync(missing, h.file, 'file')]]
    let tried = 0
    for (const [index, [what, make]] of cases.entries()) {
      rmSync(h.file, { force: true })
      try { make() } catch (error) {
        // Windows makes a link only in Developer Mode or for an administrator; CI's Ubuntu run covers links there.
        if (process.platform === 'win32' && error.code === 'EPERM') continue
        throw error
      }
      tried += 1
      // The worker refuses the log for a start and hands on nothing; its Stop, and the board script's own start and Stop,
      // refuse it too. Nothing reaches the file the log points at, and no file is made through a link.
      assert.equal(h.hook('PreInvocation'), null, what)
      h.hook('Stop')
      await boardRun(h.home, `start${index}`, 'PreInvocation', 'null')
      await boardRun(h.home, `stop${index}`, 'Stop', 'null')
      assert.equal(readFileSync(outside, 'utf8'), 'kept', what)
      assert.equal(existsSync(missing), false, what)
    }
    assert.ok(tried >= 1)
    // A plain log in its place is appended to again.
    rmSync(h.file, { force: true })
    assert.equal(h.hook('PreInvocation').mark, 'start')
    assert.match(h.text(), START_LINE)
  } finally { h.close() }
})

test('a Stop size larger than the log is never appended, and a stop line that names a size past itself ends no turn', () => using(async w => {
  const b = await boardHome()
  try {
    mkdirSync(b.messages, { recursive: true })
    writeFileSync(b.file, `S ${'a'.repeat(32)}\n`)
    // A size handed on counts only when it is a whole number no larger than the log: nothing is appended otherwise.
    for (const size of [10_000, 36, -1, 1.5, '35', null, Number.NaN]) {
      assert.equal(appendTurnStop(b.messages, 'antigravity', APP, size), false, String(size))
      assert.equal(b.text().length, 35)
    }
    assert.deepEqual(await b.run('a', 'Stop', JSON.stringify({ file: b.file, mark: 'stop', size: 10_000 })), [{ started: 1, stopped: 0 }])
    assert.equal(b.text().length, 35)
    // A hand-on that names this log and its Stop but no usable size reads as none: the board script appends nothing, and does
    // not read the size itself, which would come after the worker's first read (codex_788).
    for (const [index, size] of [-1, 1.5, '35', null, undefined, {}].entries()) {
      assert.deepEqual(await b.run(`m${index}`, 'Stop', JSON.stringify({ file: b.file, mark: 'stop', size })), [{ started: 1, stopped: 0 }], String(size))
      assert.equal(b.text().length, 35)
    }
    assert.equal(appendTurnStop(b.messages, 'antigravity', APP, 35), true)
    assert.deepEqual(turnsOfLog(b.text()).stopped, 1)
  } finally { b.close() }
  // A line in the log that names a size past its own place is a forgery or a fault: it is ignored, and holds the wake.
  w.enroll(APP, IDE, T - 30_000)
  w.append(APP, `\nE 99999 ${T - 20_000} ${'e'.repeat(32)}\n`)
  w.append(APP, `\nE ${w.sizeOf(APP) + 1} ${T - 20_000} ${'e'.repeat(32)}\n`)
  assert.deepEqual(turnsOfLog(w.text(APP)), { started: 1, stopped: 0, stops: [], size: w.sizeOf(APP) })
  w.poll(T)
  w.send(APP, 'm-forged', T)
  assert.deepEqual(w.poll(T + 1000), { wakes: [] })
  // A line that names exactly its own place is whole: a Stop that read the size just before it.
  const size = w.sizeOf(APP)
  w.append(APP, `\nE ${size} ${T - 20_000} ${'e'.repeat(32)}\n`)
  w.markEnd(APP, size)
  assert.equal(turnsOfLog(w.text(APP)).stopped, 1)
  w.poll(T + 1000)
  assert.deepEqual(w.poll(T + 1000 + WAKE_IDLE_MS).wakes.map(one => one.id), ['m-forged'])
}))

test('a Stop whose line cannot be appended leaves the turn open, and the wake waits for the next Stop', () => using(w => {
  w.ready(APP)
  w.enroll(APP, IDE, T - 15_000)
  // Neither the worker nor the board script could append the Stop's line: the row reads waiting, nothing else changed.
  w.report(APP, T - 14_000)
  w.poll(T)
  w.send(APP, 'm-unwritten', T)
  assert.deepEqual(w.poll(T + 60_000), { wakes: [] })
  assert.equal(turnsOfLog(w.text(APP)).started, 2)
  assert.equal(turnsOfLog(w.text(APP)).stopped, 1)
  // The next turn's take hands the message over; no wake ever goes into a turn.
  const handed = w.enroll(APP, IDE, T + 61_000)
  assert.equal(handed?.id, 'm-unwritten')
  w.hub.act('mailbox-accept', { agent: 'antigravity', session: APP, id: handed.id, nonce: handed.nonce }, T + 61_500)
  w.stopSeen(APP, T + 62_000)
  assert.equal(turnsOfLog(w.text(APP)).stopped, 3)
  w.send(APP, 'm-after', T + 62_000)
  assert.deepEqual(w.poll(T + 62_000 + WAKE_IDLE_MS).wakes.map(one => one.id), ['m-after'])
}))

test('a Stop that cannot read the log\'s size appends nothing, so the turn stays open until the next Stop', async () => {
  const h = await workerHome()
  try {
    mkdirSync(h.messages, { recursive: true })
    assert.equal(h.hook('PreInvocation').mark, 'start')
    const kept = h.text()
    // The worker cannot read the messages folder: it appends nothing and tells the board script, which appends nothing.
    const blind = join(h.home, 'blind.cjs')
    writeFileSync(blind, `const fs = require('node:fs'), list = fs.readdirSync
fs.readdirSync = (target, ...rest) => { if (String(target).endsWith('-messages')) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return list(target, ...rest) }
`)
    const handed = h.hook('Stop', {}, { nodeArgs: ['--require', blind] })
    assert.deepEqual(handed, { file: h.file, mark: 'stop', none: true })
    assert.equal(h.text(), kept)
    assert.deepEqual(await boardRun(h.home, 'stop', 'Stop', JSON.stringify(handed)), [{ started: 1, stopped: 0 }])
    assert.equal(h.text(), kept)
  } finally { h.close() }
})

test('starts left by a turn whose Stop never wrote hold the wake across a restart until the next turn\'s Stop', () => using(w => {
  w.ready(APP)
  // A turn starts; the app closes, or the computer restarts, before its Stop appends anything.
  w.enroll(APP, IDE, T - 15_000)
  w.poll(T)
  w.send(APP, 'm-left', T)
  assert.deepEqual(w.poll(T + 60_000), { wakes: [] })
  // The next turn's take hands the message over; that turn's Stop reads the size after both starts and ends them all.
  const handed = w.enroll(APP, IDE, T + 61_000)
  assert.equal(handed?.id, 'm-left')
  w.hub.act('mailbox-accept', { agent: 'antigravity', session: APP, id: handed.id, nonce: handed.nonce }, T + 61_500)
  w.stopSeen(APP, T + 62_000)
  assert.deepEqual(turnsOfLog(w.text(APP)).stopped, 3)
  w.send(APP, 'm-after', T + 62_000)
  assert.deepEqual(w.poll(T + 62_000 + WAKE_IDLE_MS).wakes.map(one => one.id), ['m-after'])
}))

test('a cut or unknown line in the turn log holds the wake until the next Stop, and a cut stop line ends no turn', () => using(w => {
  w.ready(APP)
  w.poll(T)
  w.send(APP, 'm-cut', T)
  assert.equal(w.poll(T + 1000).wakes[0]?.id, 'm-cut')
  const whole = w.text(APP)
  // A cut stop line ends nothing, and reads as no start either: the log is as idle as it was.
  const tail = `\nE ${whole.length} ${T} abcd`
  w.append(APP, tail)
  assert.deepEqual(turnsOfLog(w.text(APP)), { ...turnsOfLog(whole), size: whole.length + tail.length })
  assert.equal(w.poll(T + 1000).wakes[0]?.id, 'm-cut')
  // A cut start, which is its own first bytes (the S alone, or a part of its token), NUL bytes and an unterminated tail
  // each read as a start, so each holds the wake.
  for (const [index, line] of ['S', 'S 0123', '\n\0\0\0\n', '\nxyz'].entries()) {
    w.append(APP, line)
    assert.equal(turnsOfLog(w.text(APP)).started, 2 + index, JSON.stringify(line))
    assert.deepEqual(w.poll(T + 2000 + index), { wakes: [] }, JSON.stringify(line))
  }
  // A whole Stop reads the size after all of them: they begin before it, so the next Stop releases the wake.
  w.stopSeen(APP, T + 10_000)
  assert.equal(turnsOfLog(w.text(APP)).stopped, turnsOfLog(w.text(APP)).started)
  assert.deepEqual(w.poll(T + 10_000 + WAKE_IDLE_MS - 1), { wakes: [] })
  assert.equal(w.poll(T + 10_000 + WAKE_IDLE_MS).wakes[0]?.id, 'm-cut')
}))

test('after an upgrade the old order file and start records are not read, and the wake waits for one turn\'s Stop in the log', () => using(w => {
  const folder = dirname(w.log(APP)), id = mailboxId('antigravity', APP)
  // A development copy of D1 left its order file, with a closed list, its lock and a start record.
  const old = new Map([
    [join(folder, `${id}.turns.json`), JSON.stringify({ started: 1, stopped: 1, stoppedAt: T - 20_000, closed: [`${id}.turns.open.${'a'.repeat(32)}`] })],
    [join(folder, `${id}.turns.json.lock`), JSON.stringify({ version: 1, pid: process.pid, started: T, token: 'b'.repeat(32) })],
    [join(folder, `${id}.turns.open.${'c'.repeat(32)}`), ''],
  ])
  for (const [file, content] of old) writeFileSync(file, content)
  // A turn whose line could not be appended made the mailbox, so the board can be sent to; no log is written.
  w.enroll(APP, IDE, T - 30_000, undefined, { isAppendLost: true })
  w.poll(T)
  assert.equal(w.send(APP, 'm-old', T).line, 'now')
  // No log holds the wake, whatever the old file says.
  assert.deepEqual(w.poll(T + 1000), { wakes: [] })
  const handed = w.enroll(APP, IDE, T + 2000)
  assert.equal(handed.id, 'm-old')
  w.hub.act('mailbox-accept', { agent: 'antigravity', session: APP, id: handed.id, nonce: handed.nonce }, T + 2100)
  w.send(APP, 'm-new', T + 2500)
  assert.deepEqual(w.poll(T + 5000), { wakes: [] })
  // One turn's Stop in the log, and the wake follows it by 10 s.
  w.stopSeen(APP, T + 6000)
  assert.deepEqual(w.poll(T + 6000 + WAKE_IDLE_MS - 1), { wakes: [] })
  assert.deepEqual(w.poll(T + 6000 + WAKE_IDLE_MS).wakes.map(one => one.id), ['m-new'])
  // The old files are neither read nor swept.
  for (const [file, content] of old) assert.equal(readFileSync(file, 'utf8'), content)
}))

// The case table of #1890. The waits are written out, ten seconds once every Stop line of a log is settled, by its end mark
// or by the Stop hook's timeout, so each row says the time it holds the board to.
const IDLE = 10_000, NO_MARK = HOOK_TIMEOUTS.antigravity.timeout + IDLE, HOUR = 3_600_000
// An app conversation whose turn runs; the sidecar has not polled yet.
const running = (w, session = APP) => w.enroll(session, IDE, T - 30_000)
const ids = answer => answer.wakes.map(one => one.id)
const attempt = (w, id, now) => w.hub.act('wake-attempt', { id, nonce: w.nonceOf(id) }, now)
const until = async isDone => {
  const end = Date.now() + 10_000
  while (!isDone()) { assert.ok(Date.now() < end, 'timed out'); await new Promise(done => setTimeout(done, 10)) }
}
const isAlive = pid => { try { process.kill(pid, 0); return true } catch { return false } }

test('a Stop whose end mark is read at the same poll is woken one idle wait after that poll on the board\'s clock', () => using(w => {
  running(w)
  // The Stop is stamped 20 s ago by the wall clock; the wait counts from the poll that first reads it.
  w.stop(APP, T - 20_000)
  w.poll(T)
  w.send(APP, 'm', T)
  assert.deepEqual(ids(w.poll(T + IDLE - 1)), [])
  assert.deepEqual(ids(w.poll(T + IDLE)), ['m'])
  assert.deepEqual(attempt(w, 'm', T + IDLE), { ok: true })
  assert.deepEqual(ids(w.poll(T + 60_000)), [])
}))

test('an end mark first read at a later poll starts the idle wait at that poll, and the wake never comes later than the no-mark wait', async () => {
  // Read 2 s after the Stop's line, inside the hook's timeout: the wait counts from that poll.
  await using(w => {
    running(w)
    const size = w.stop(APP, T, false, { isMarkLost: true })
    w.poll(T)
    w.send(APP, 'm', T)
    w.markEnd(APP, size)
    assert.deepEqual(ids(w.poll(T + 2000)), [])
    assert.deepEqual(ids(w.poll(T + 2000 + IDLE - 1)), [])
    assert.deepEqual(ids(w.poll(T + 2000 + IDLE)), ['m'])
  })
  // First read after the timeout: the wake comes when it would with no mark, not an idle wait after the mark.
  await using(w => {
    running(w)
    const size = w.stop(APP, T, false, { isMarkLost: true })
    w.poll(T)
    w.send(APP, 'm', T)
    w.markEnd(APP, size)
    assert.deepEqual(ids(w.poll(T + 3500)), [])
    assert.deepEqual(ids(w.poll(T + NO_MARK - 1)), [])
    assert.deepEqual(ids(w.poll(T + NO_MARK)), ['m'])
  })
})

test('a Stop with no end mark is woken only after the hook\'s timeout and the idle wait from the poll that first saw it', () => using(w => {
  running(w)
  w.stop(APP, T - 20_000, false, { isMarkLost: true })
  w.poll(T)
  w.send(APP, 'm', T)
  assert.deepEqual(ids(w.poll(T + NO_MARK - 1)), [])
  assert.deepEqual(ids(w.poll(T + NO_MARK)), ['m'])
}))

test('the hook worker writes its end mark as its last act, and one the host stops while its board script runs leaves the Stop line with no mark', async () => {
  const h = await workerHome()
  try {
    mkdirSync(h.messages, { recursive: true })
    h.hook('PreInvocation')
    // While the board script runs the log ends with the Stop's line; the mark comes after the script returned, and last.
    const during = join(h.home, 'during.txt')
    h.hook('Stop', { AGY_LOG_SEEN: during })
    const seen = readFileSync(during, 'latin1')
    const [, own] = /\nE 35 \d+ ([0-9a-f]{32})\n$/.exec(seen)
    assert.equal(h.text().startsWith(seen), true)
    assert.equal(h.text().slice(seen.length), `\nER 35 ${own}\n`)
    // A host stops the worker while its board script still runs: the Stop's line is there, and no mark.
    h.hook('PreInvocation')
    const size = h.text().length, release = join(h.home, 'release')
    const child = h.start('Stop', { AGY_HOLD: release })
    const ended = new Promise(done => child.once('exit', done))
    try { await until(() => existsSync(h.seen)) } finally {
      child.kill('SIGKILL')
      await ended
      writeFileSync(release, '')
    }
    const pid = Number(readFileSync(`${release}.pid`, 'utf8'))
    await until(() => !isAlive(pid))
    assert.match(h.text().slice(size), new RegExp(`^\\nE ${size} \\d+ [0-9a-f]{32}\\n$`))
    assert.equal(turnsOfLog(h.text()).stops.at(-1)?.isReturned, false)
  } finally { h.close() }
})

test('a Stop worker at its own deadline stops its board script and queues the event before it writes its end mark', async () => {
  const h = await workerHome()
  const release = join(h.home, 'release')
  try {
    mkdirSync(h.messages, { recursive: true })
    h.hook('PreInvocation')
    // What there is at the moment the worker writes its mark: the events queued for replay, and whether its board script,
    // which runs until it is stopped, is still alive.
    const found = join(h.home, 'at-mark.json'), watch = join(h.home, 'watch.cjs')
    writeFileSync(watch, `const fs = require('node:fs'), write = fs.writeSync
fs.writeSync = (fd, data, ...rest) => {
  if (Buffer.isBuffer(data) && data.toString('latin1').startsWith('\\nER ')) {
    let queued = 0, isScriptAlive = true
    try { queued = fs.readdirSync(${JSON.stringify(join(h.root, 'pending'))}).filter(name => name.endsWith('.json')).length } catch {}
    try { process.kill(Number(fs.readFileSync(${JSON.stringify(`${release}.pid`)}, 'utf8')), 0) } catch (error) { isScriptAlive = error.code !== 'ESRCH' }
    fs.writeFileSync(${JSON.stringify(found)}, JSON.stringify({ queued, isScriptAlive }))
  }
  return write(fd, data, ...rest)
}
`)
    // No host stops it: the worker's own deadline, 2 s after it started, does.
    h.hook('Stop', { AGY_HOLD: release }, { nodeArgs: ['--require', watch] })
    assert.deepEqual(JSON.parse(readFileSync(found, 'utf8')), { queued: 1, isScriptAlive: false })
    assert.match(h.text().slice(35), /^\nE 35 \d+ ([0-9a-f]{32})\n\nER 35 \1\n$/)
    assert.equal(turnsOfLog(h.text()).stops.at(-1)?.isReturned, true)
  } finally {
    writeFileSync(release, '')
    h.close()
  }
})

test('an end mark that is cut short or cannot be written counts as no mark and holds no wake past the no-mark wait', async () => {
  const h = await workerHome()
  try {
    mkdirSync(h.messages, { recursive: true })
    for (const [name, isCut] of [['refused', false], ['cut', true]]) {
      rmSync(h.file, { force: true })
      h.hook('PreInvocation')
      h.hook('Stop', {}, { nodeArgs: ['--require', h.faulty(name, '\nER ', isCut)] })
      const read = turnsOfLog(h.text())
      assert.deepEqual([read.started, read.stopped, read.stops.at(-1)?.isReturned], [1, 1, false], name)
      // Three tries, each of which left its cut piece.
      assert.equal(h.text().split('\nER ').length - 1, isCut ? 3 : 0, name)
    }
  } finally { h.close() }
  await using(w => {
    running(w)
    const size = w.stop(APP, T - 20_000, false, { isMarkLost: true })
    w.append(APP, `\nER ${size} 0a1\nER ${size} 0a1\nER ${size} 0a1`)
    w.poll(T)
    w.send(APP, 'm', T)
    assert.deepEqual(ids(w.poll(T + NO_MARK - 1)), [])
    assert.deepEqual(ids(w.poll(T + NO_MARK)), ['m'])
  })
})

test('a Stop line the board script appended is timed by the worker\'s end mark, or by the hook\'s timeout when there is none', async () => {
  const h = await workerHome()
  try {
    mkdirSync(h.messages, { recursive: true })
    // The worker cannot append its Stop line; the board script (the stand-in) appends it, and the worker's mark follows.
    h.hook('PreInvocation')
    h.hook('Stop', { AGY_APPEND: '1' }, { nodeArgs: ['--require', h.faulty('line', '\nE ', false)] })
    assert.deepEqual(turnsOfLog(h.text()).stops, [{ line: 35, isReturned: true }])
    // A worker that cannot append its mark either leaves the board script's line alone.
    rmSync(h.file)
    h.hook('PreInvocation')
    h.hook('Stop', { AGY_APPEND: '1' }, { nodeArgs: ['--require', h.faulty('both', '\nE', false)] })
    assert.deepEqual(turnsOfLog(h.text()).stops, [{ line: 35, isReturned: false }])
    // Antigravity's real board script appends the line with the token the worker handed it, so that worker's mark is its own.
    rmSync(h.file)
    h.hook('PreInvocation')
    const own = 'c'.repeat(32)
    await boardRun(h.home, 'stop', 'Stop', JSON.stringify({ file: h.file, mark: 'stop', size: 35, id: own }))
    assert.match(h.text().slice(35), new RegExp(`^\\nE 35 \\d+ ${own}\\n$`))
    appendFileSync(h.file, `\nER 35 ${own}\n`)
    assert.deepEqual(turnsOfLog(h.text()).stops, [{ line: 35, isReturned: true }])
  } finally { h.close() }
  for (const [isMarkLost, wait] of [[false, IDLE], [true, NO_MARK]]) await using(w => {
    running(w)
    const size = w.sizeOf(APP), own = 'c'.repeat(32)
    assert.equal(appendTurnStop(w.messages, 'antigravity', APP, size, own), true)
    if (!isMarkLost) w.markEnd(APP, size, own)
    w.poll(T)
    w.send(APP, 'm', T)
    assert.deepEqual(ids(w.poll(T + wait - 1)), [], String(wait))
    assert.deepEqual(ids(w.poll(T + wait)), ['m'], String(wait))
  })
})

test('an end mark with no Stop line of its own ends no turn', () => using(w => {
  running(w)
  w.markEnd(APP, w.sizeOf(APP))
  assert.deepEqual(turnsOfLog(w.text(APP)), { started: 1, stopped: 0, stops: [], size: w.sizeOf(APP) })
  w.poll(T)
  w.send(APP, 'm', T)
  assert.deepEqual(ids(w.poll(T + 60_000)), [])
  // The next Stop ends the turn, and its wait is its own.
  w.stopSeen(APP, T + 60_000)
  assert.deepEqual(ids(w.poll(T + 60_000 + IDLE)), ['m'])
}))

// The reader of #1952, as an older running board has it: a start is a line that is not blank and does not begin with E, and a
// stop a whole line of this grammar whose size is at most its own offset.
const oldRead = text => {
  const starts = []
  let largest = 0, stoppedAt = 0
  for (const found of text.matchAll(/[^\n]+/g)) {
    const line = found[0], offset = Math.max(0, found.index - 1)
    if (!line.startsWith('E')) { starts.push(offset); continue }
    const stop = /^E (\d{1,16}) (\d{1,16}) [0-9a-f]{32}$/.exec(line)
    if (stop !== null && Number(stop[1]) <= offset) { largest = Math.max(largest, Number(stop[1])); stoppedAt = Number(stop[2]) }
  }
  return [starts.length, starts.filter(offset => offset < largest).length, stoppedAt]
}

test('a turn log with end marks reads the same starts and stops as it did before the marks were added', async () => {
  const reads = []
  for (const isMarkLost of [false, true]) await using(w => {
    const seen = []
    // The old reader's starts, stops and last-stop time are all that its wake rule reads from a log.
    const look = () => { const now = turnsOfLog(w.text(APP)), old = oldRead(w.text(APP)); assert.deepEqual(old.slice(0, 2), [now.started, now.stopped]); seen.push(old) }
    running(w); look()
    w.stop(APP, T - 25_000, false, { isMarkLost }); look()
    w.appendStart(APP); w.appendStart(APP); look()
    w.stop(APP, T - 20_000, false, { isMarkLost }); look()
    w.appendStart(APP); look()
    w.stop(APP, T - 15_000, false, { isMarkLost }); look()
    assert.equal(turnsOfLog(w.text(APP)).stops.at(-1)?.isReturned, !isMarkLost)
    reads.push(seen)
  })
  assert.deepEqual(reads[0], reads[1])
  assert.deepEqual(reads[0].at(-1), [4, 4, T - 15_000])
})

test('a late end mark from an earlier Stop that lands after the next turn\'s start starts no wake into that turn', () => using(w => {
  running(w)
  const size = w.stop(APP, T - 20_000, false, { isMarkLost: true })
  w.poll(T)
  w.send(APP, 'm', T)
  // The next turn starts, its take lost so the message stays queued, and only then does the earlier worker's mark land.
  w.appendStart(APP)
  w.markEnd(APP, size)
  for (const later of [500, 2000, NO_MARK, 60_000]) assert.deepEqual(ids(w.poll(T + later)), [], String(later))
  // That turn's own Stop is first read 2 s after its line was written: the wait counts from the read.
  w.stop(APP, T + 70_000)
  assert.deepEqual(ids(w.poll(T + 72_000)), [])
  assert.deepEqual(ids(w.poll(T + 72_000 + IDLE - 1)), [])
  assert.deepEqual(ids(w.poll(T + 72_000 + IDLE)), ['m'])
}))

test('a late end mark from an earlier Stop does not shorten a newer Stop\'s wait', () => using(w => {
  running(w)
  const first = w.stop(APP, T - 25_000, false, { isMarkLost: true })
  w.appendStart(APP)
  w.stop(APP, T - 20_000, false, { isMarkLost: true })
  w.poll(T)
  w.send(APP, 'm', T)
  w.markEnd(APP, first)
  for (const later of [1, 1 + IDLE, NO_MARK - 1]) assert.deepEqual(ids(w.poll(T + later)), [], String(later))
  assert.deepEqual(ids(w.poll(T + NO_MARK)), ['m'])
}))

test('an end mark counts for two Stops that read one log size only once each of them has written its own', async () => {
  // Both workers read the log before either wrote its line, so both lines name one size. One mark then lands: whose it is
  // cannot be told, and the other worker is still running.
  await using(w => {
    running(w)
    const size = w.stop(APP, T - 20_000, false, { isMarkLost: true })
    w.stop(APP, T - 20_000, false, { size, isMarkLost: true })
    w.poll(T)
    w.send(APP, 'm', T)
    w.markEnd(APP, size)
    for (const later of [1, 1 + IDLE, NO_MARK - 1]) assert.deepEqual(ids(w.poll(T + later)), [], String(later))
    assert.deepEqual(ids(w.poll(T + NO_MARK)), ['m'])
  })
  // One worker's line and mark land before the other's line; the wait starts once the other's mark is there too.
  await using(w => {
    running(w)
    const size = w.stop(APP, T - 20_000)
    w.stop(APP, T - 20_000, false, { size, isMarkLost: true })
    w.poll(T)
    w.send(APP, 'm', T)
    assert.deepEqual(ids(w.poll(T + 1000)), [])
    w.markEnd(APP, size)
    assert.deepEqual(ids(w.poll(T + 1500)), [])
    assert.deepEqual(ids(w.poll(T + 1500 + IDLE - 1)), [])
    assert.deepEqual(ids(w.poll(T + 1500 + IDLE)), ['m'])
  })
})

test('the end mark of a Stop worker whose own line never landed does not mark the line of another worker that read the same size', async () => {
  const h = await workerHome()
  try {
    mkdirSync(h.messages, { recursive: true })
    h.hook('PreInvocation')
    // This worker can append no Stop line and its board script appends none for it; another worker's line for the same size
    // lands while it runs (the stand-in writes it), then this worker writes its mark.
    h.hook('Stop', { AGY_APPEND: 'other' }, { nodeArgs: ['--require', h.faulty('line', '\nE ', false)] })
    assert.match(h.text().slice(35), new RegExp(`^\\nE 35 5 ${'a'.repeat(32)}\\n\\nER 35 [0-9a-f]{32}\\n$`))
    assert.deepEqual(turnsOfLog(h.text()).stops, [{ line: 35, isReturned: false }])
  } finally { h.close() }
  // The same for the wake: with only the other worker's mark, which names this size and a token no line carries, it waits
  // as with no mark; with the line's own mark too, one idle wait from the poll that first saw it.
  for (const isOwnMarked of [false, true]) await using(w => {
    running(w)
    const size = w.stop(APP, T - 20_000, false, { isMarkLost: true })
    w.poll(T)
    w.send(APP, 'm', T)
    w.markEnd(APP, size, 'b'.repeat(32))
    for (const later of [1, 1000]) assert.deepEqual(ids(w.poll(T + later)), [], String(later))
    if (isOwnMarked) w.markEnd(APP, size)
    const due = isOwnMarked ? T + 1500 + IDLE : T + NO_MARK
    if (isOwnMarked) assert.deepEqual(ids(w.poll(T + 1500)), [])
    assert.deepEqual(ids(w.poll(due - 1)), [])
    assert.deepEqual(ids(w.poll(due)), ['m'])
  })
})

// The wait counts from the last Stop worker to finish, and no line is picked: the order lines and marks land in says nothing
// of which worker returns last (#1890, the design diagnosis after the second review).
test('an older Stop whose line and end mark land after a newer Stop\'s line starts no wake while the newer Stop has neither its mark nor its timeout', () => using(w => {
  running(w)
  // The older worker reads the log, the next turn starts, and the newer worker reads it, appends its line and still runs.
  const older = w.sizeOf(APP)
  w.appendStart(APP)
  w.stop(APP, T - 20_000, false, { isMarkLost: true })
  // Only then do the older worker's line and its end mark land.
  w.stop(APP, T - 20_000, false, { size: older })
  w.poll(T)
  w.send(APP, 'm', T)
  assert.deepEqual(ids(w.poll(T + IDLE)), [])
  assert.deepEqual(ids(w.poll(T + NO_MARK - 1)), [])
  assert.deepEqual(ids(w.poll(T + NO_MARK)), ['m'])
}))

test('a newer Stop\'s end mark starts no wake while an older Stop\'s line has neither its mark nor its timeout', () => using(w => {
  running(w)
  w.stop(APP, T - 25_000, false, { isMarkLost: true })
  w.appendStart(APP)
  w.stop(APP, T - 20_000)
  w.poll(T)
  w.send(APP, 'm', T)
  assert.deepEqual(ids(w.poll(T + IDLE)), [])
  assert.deepEqual(ids(w.poll(T + NO_MARK - 1)), [])
  assert.deepEqual(ids(w.poll(T + NO_MARK)), ['m'])
}))

test('a second Stop for one turn that returns before the first holds the wake until the first has its mark or its timeout', async () => {
  for (const isFirstMarked of [false, true]) await using(w => {
    running(w)
    // Two Stop events with no start between; the second one's worker returns while the first one's still runs.
    const first = w.stop(APP, T - 20_000, false, { isMarkLost: true })
    w.stop(APP, T - 19_000)
    w.poll(T)
    w.send(APP, 'm', T)
    assert.deepEqual(ids(w.poll(T + 1000)), [])
    if (isFirstMarked) w.markEnd(APP, first)
    assert.deepEqual(ids(w.poll(T + 1500)), [])
    assert.deepEqual(ids(w.poll(T + IDLE)), [])
    const due = isFirstMarked ? T + 1500 + IDLE : T + NO_MARK
    assert.deepEqual(ids(w.poll(due - 1)), [])
    assert.deepEqual(ids(w.poll(due)), ['m'])
  })
})

test('in every order two Stop lines and their end marks can be appended, with one size or two, no wake is due while either Stop has neither its mark nor its timeout', async () => {
  const orders = items => items.length < 2 ? [items] : items.flatMap((first, at) => orders(items.filter((_, other) => other !== at)).map(rest => [first, ...rest]))
  for (const isOneSize of [true, false]) for (const order of orders(['a', 'a mark', 'b', 'b mark'])) await using(w => {
    running(w)
    // Both workers read one size, or the next turn starts between their reads.
    const sizes = { a: w.sizeOf(APP) }
    if (!isOneSize) w.appendStart(APP)
    sizes.b = w.sizeOf(APP)
    const seen = {}, marked = {}
    // Each append is read by a poll of its own, half a second apart.
    order.forEach((step, index) => {
      const stop = step[0], isMark = step !== stop, at = index * 500
      w.append(APP, isMark ? `\nER ${sizes[stop]} ${stop.repeat(32)}\n` : `\nE ${sizes[stop]} ${T} ${stop.repeat(32)}\n`)
      // A mark that lands before its own line counts for nothing.
      if (!isMark) seen[stop] = at
      else if (seen[stop] !== undefined) marked[stop] = at
      w.poll(T + at)
    })
    const settled = Math.max(...['a', 'b'].map(stop => Math.min(marked[stop] ?? Infinity, seen[stop] + HOOK_TIMEOUTS.antigravity.timeout)))
    const name = `${isOneSize ? 'one size' : 'two sizes'}: ${order.join(', ')}`
    w.send(APP, 'm', T + 2000)
    assert.deepEqual(ids(w.poll(T + settled + IDLE - 1)), [], name)
    assert.deepEqual(ids(w.poll(T + settled + IDLE)), ['m'], name)
  })
})

test('an end mark counts once its text is whole, with or without its newline, and one cut inside its text is no mark', async () => {
  for (const [name, cut, isMark] of [['tail', 'newline', true], ['inside', true, false]]) {
    const h = await workerHome()
    let written
    try {
      mkdirSync(h.messages, { recursive: true })
      h.hook('PreInvocation')
      // Every write of the mark lands short, whole but for its final newline or only its first bytes, and is reported so.
      h.hook('Stop', {}, { nodeArgs: ['--require', h.faulty(name, '\nER ', cut)] })
      written = h.text().slice(35)
    } finally { h.close() }
    // Three tries, as many as any write has.
    assert.equal(written.split('\nER ').length - 1, 3, name)
    // Those bytes in a conversation's log.
    await using(w => {
      running(w)
      w.append(APP, written)
      w.poll(T)
      w.send(APP, 'm', T)
      assert.deepEqual(ids(w.poll(T + IDLE - 1)), [], name)
      assert.deepEqual(ids(w.poll(T + IDLE)), isMark ? ['m'] : [], name)
      if (!isMark) assert.deepEqual(ids(w.poll(T + NO_MARK)), ['m'], name)
    })
  }
})

test('a record left without its final newline reads the same after another writer\'s first try, a start\'s or a Stop\'s', async () => {
  const h = await workerHome()
  try {
    mkdirSync(h.messages, { recursive: true })
    // Every try of a hook worker's Stop line lands but for its final newline, and its end mark is refused: it hands the
    // Stop to Antigravity's real board script, whose first try is the next write.
    h.hook('PreInvocation')
    const handed = h.hook('Stop', {}, { nodeArgs: ['--require', h.faulty('line', '\nE ', 'newline'), '--require', h.faulty('refused', '\nER ', false)] })
    assert.deepEqual(Object.keys(handed).sort(), ['file', 'id', 'mark', 'size'])
    const before = turnsOfLog(h.text()).stops
    assert.equal(before.length, 3)
    await boardRun(h.home, 'stop', 'Stop', JSON.stringify(handed))
    const after = turnsOfLog(h.text())
    assert.deepEqual(after.stops.slice(0, 3), before)
    assert.deepEqual([after.started, after.stopped, after.stops.length], [1, 1, 4])
    // Every try of a hook worker's end mark lands but for its final newline; the next turn's start is the next write.
    rmSync(h.file)
    h.hook('PreInvocation')
    h.hook('Stop', {}, { nodeArgs: ['--require', h.faulty('mark', '\nER ', 'newline')] })
    const marked = turnsOfLog(h.text()).stops
    assert.deepEqual(marked.map(stop => stop.isReturned), [true])
    h.hook('PreInvocation')
    const read = turnsOfLog(h.text())
    assert.deepEqual([read.started, read.stopped, read.stops], [2, 1, marked])
  } finally { h.close() }
})

test('a turn start cut after its first byte holds the wake until that turn\'s Stop', async () => {
  for (const landed of [1, 2]) {
    const h = await workerHome()
    let cut
    try {
      mkdirSync(h.messages, { recursive: true })
      // The hook worker is stopped inside its one write of a turn's start, with only the first bytes in the log: it tries
      // no more and starts no board script.
      const stopped = join(h.home, 'stopped.cjs')
      writeFileSync(stopped, `const fs = require('node:fs'), write = fs.writeSync
fs.writeSync = (fd, data, ...rest) => {
  if (!Buffer.isBuffer(data) || !/^\\n?S /.test(data.toString('latin1'))) return write(fd, data, ...rest)
  write(fd, data, 0, ${landed})
  process.exit(0)
}
`)
      assert.equal(h.hook('PreInvocation', {}, { nodeArgs: ['--require', stopped] }), undefined)
      cut = h.text()
    } finally { h.close() }
    assert.equal(cut.length, landed)
    await using(w => {
      w.ready(APP)
      w.poll(T)
      w.append(APP, cut)
      w.send(APP, 'm', T)
      assert.deepEqual(ids(w.poll(T + IDLE)), [], `${landed} bytes`)
      // That turn's own Stop reads the log's size after the cut start, and ends it.
      w.stopSeen(APP, T + 20_000)
      assert.deepEqual(ids(w.poll(T + 20_000 + IDLE - 1)), [])
      assert.deepEqual(ids(w.poll(T + 20_000 + IDLE)), ['m'])
    })
  }
})

// Every cut of every write, alone and followed by every cut of another, by this change's hook worker (its own line builders
// and its own append, from TURN_LOG_SOURCE) and by the writer on `main` since #1952, which puts a newline on each side of
// every line. What a log must read as is worked out here from the bytes that landed, never by the reader. A reading that
// matches it after each append never lost a start, and never gained or lost a Stop or a mark that no write put there.
test('every cut of every turn-log write, alone and followed by every cut of another writer\'s write, reads from its own bytes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cuts-'))
  try {
    const helper = new Function('fs', 'randomUUID', `${TURN_LOG_SOURCE}\nreturn { startLine, stopLine, endMarkLine, appendTurnLine }`)(fs, randomUUID)
    const file = join(dir, 'one.log'), made = new Map()
    // The bytes the hook worker's own append puts in an empty log for a line.
    const appended = line => {
      if (!made.has(line)) {
        rmSync(file, { force: true })
        helper.appendTurnLine(file, line)
        made.set(line, readFileSync(file, 'latin1'))
      }
      return made.get(line)
    }
    // `at` is where the S of a start's write stands: its first byte, or its second for the writer on `main`.
    const writers = {
      worker: { at: 0, start: token => appended(helper.startLine(token)), stop: (size, token) => appended(helper.stopLine(size, T, token)), mark: (size, token) => appended(helper.endMarkLine(size, token)) },
      main: { at: 1, start: token => `\nS ${token}\n`, stop: (size, token) => `\nE ${size} ${T} ${token}\n`, mark: (size, token) => `\nER ${size} ${token}\n` },
    }
    const write = (by, kind, token, size) => ({ by, kind, token, size, bytes: kind === 'start' ? writers[by].start(token) : writers[by][kind](size, token) })
    // One turn that has ended, as `main` writes it: its start, then its Stop with no end mark.
    const first = { token: '1'.repeat(32), size: `\nS ${'0'.repeat(32)}\n`.length }
    const base = `\nS ${'0'.repeat(32)}\n\nE ${first.size} ${T} ${first.token}\n`
    const expected = (log, parts) => {
      const starts = [1], stops = [{ line: first.size, isReturned: false, token: first.token, size: first.size }]
      for (const { one, cut, begin } of parts) {
        const isWhole = cut >= one.bytes.length - 1
        if (one.kind === 'start') { if (cut > writers[one.by].at) starts.push(begin + writers[one.by].at) }
        else if (isWhole && one.kind === 'stop') stops.push({ line: begin, isReturned: false, token: one.token, size: one.size })
        else if (isWhole) for (const stop of stops) if (stop.token === one.token) stop.isReturned = true
      }
      const largest = Math.max(...stops.map(stop => stop.size))
      return { started: starts.length, stopped: starts.filter(at => at < largest).length, stops: stops.map(({ line, isReturned }) => ({ line, isReturned })), size: log.length, starts }
    }
    const check = (log, parts) => {
      const { starts, ...want } = expected(log, parts), read = turnsOfLog(log)
      const name = () => `${parts.map(({ one, cut }) => `${one.by} ${one.kind} cut at ${cut} of ${one.bytes.length}`).join(', then ')}: ${JSON.stringify(log.slice(base.length))}`
      if (JSON.stringify(read) !== JSON.stringify(want)) assert.fail(`${name()} reads ${JSON.stringify(read)}, not ${JSON.stringify(want)}`)
      // A start whose whole token landed is found by it, at its place among the starts.
      for (const { one, cut, begin } of parts) {
        if (one.kind !== 'start' || cut < writers[one.by].at + 34) continue
        const place = starts.indexOf(begin + writers[one.by].at) + 1
        if (startOrdinal(log, one.token) !== place) assert.fail(`${name()}: its start is number ${startOrdinal(log, one.token)}, not ${place}`)
      }
    }
    const kinds = ['start', 'stop', 'mark'], token = '2'.repeat(32), other = '3'.repeat(32)
    for (const by of Object.keys(writers)) for (const kind of kinds) {
      const one = kind === 'mark' ? write(by, kind, first.token, first.size) : write(by, kind, token, base.length)
      for (let cut = 0; cut <= one.bytes.length; cut += 1) {
        const log = base + one.bytes.slice(0, cut), part = { one, cut, begin: base.length }
        check(log, [part])
        // The next write: a start; a Stop that read the size before the first write or after it; the mark of the first
        // write's Stop, or of the one before it.
        for (const next of Object.keys(writers)) {
          const seconds = [write(next, 'start', other), write(next, 'stop', other, base.length), write(next, 'stop', other, log.length),
            kind === 'stop' ? write(next, 'mark', one.token, one.size) : write(next, 'mark', first.token, first.size)]
          for (const two of seconds) for (let end = 0; end <= two.bytes.length; end += 1) check(log + two.bytes.slice(0, end), [part, { one: two, cut: end, begin: log.length }])
        }
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) }
})

test('a second Stop with no start between starts the idle wait again from the poll that first saw it', async () => {
  await using(w => {
    running(w)
    w.stopSeen(APP, T)
    w.send(APP, 'm', T)
    // A second Stop while the first one's wait runs.
    assert.deepEqual(ids(w.stopSeen(APP, T + 800)), [])
    assert.deepEqual(ids(w.poll(T + 800 + IDLE - 1)), [])
    assert.deepEqual(ids(w.poll(T + 800 + IDLE)), ['m'])
    // And one after that wait is over, while the wake is only handed out.
    assert.deepEqual(ids(w.stopSeen(APP, T + 20_000)), [])
    assert.deepEqual(ids(w.poll(T + 20_000 + IDLE)), ['m'])
  })
  // Two read at one poll are one wait.
  await using(w => {
    running(w)
    w.stop(APP, T - 20_000)
    w.stop(APP, T - 19_000)
    w.poll(T)
    w.send(APP, 'm', T)
    assert.deepEqual(ids(w.poll(T + IDLE - 1)), [])
    assert.deepEqual(ids(w.poll(T + IDLE)), ['m'])
  })
})

test('a wait already over for an earlier Stop does not hurry the wake after the next turn\'s Stop', () => using(w => {
  running(w)
  w.stopSeen(APP, T)
  // The person's next turn, with no message queued.
  w.enroll(APP, IDE, T + 40_000)
  w.poll(T + 48_000)
  w.stop(APP, T + 50_000)
  w.send(APP, 'm', T + 50_000)
  // Turn 2's Stop and mark are first read 2 s after they were written.
  assert.deepEqual(ids(w.poll(T + 52_000)), [])
  assert.deepEqual(ids(w.poll(T + 52_000 + IDLE - 1)), [])
  assert.deepEqual(ids(w.poll(T + 52_000 + IDLE)), ['m'])
}))

test('a wall clock set forward after a Stop does not hurry the wake', async () => {
  await using(w => {
    running(w)
    w.stopSeen(APP, T)
    w.send(APP, 'm', T)
    // Set forward an hour before the next poll, then another between two polls.
    w.setWall(HOUR)
    assert.deepEqual(ids(w.poll(T + HOUR + 500)), [])
    w.setWall(2 * HOUR)
    assert.deepEqual(ids(w.poll(T + 2 * HOUR + IDLE - 1)), [])
    assert.deepEqual(ids(w.poll(T + 2 * HOUR + IDLE)), ['m'])
  })
  // Set forward between a poll and an attempt: before the wait is over on the board's clock the attempt is refused.
  await using(w => {
    running(w)
    w.stopSeen(APP, T)
    w.send(APP, 'm', T)
    w.poll(T + 500)
    w.setWall(HOUR)
    assert.deepEqual(attempt(w, 'm', T + HOUR + 600), { ok: false, code: 'NOT_HELD' })
    assert.deepEqual(ids(w.poll(T + HOUR + IDLE)), ['m'])
    assert.deepEqual(attempt(w, 'm', T + HOUR + IDLE), { ok: true })
  })
})

test('a wall clock set back after a Stop does not delay the wake', () => using(w => {
  running(w)
  w.stopSeen(APP, T)
  w.send(APP, 'm', T)
  // Set back an hour before the next poll, another between two polls, and a third between the poll and the attempt.
  w.setWall(-HOUR)
  assert.deepEqual(ids(w.poll(T - HOUR + 500)), [])
  w.setWall(-2 * HOUR)
  assert.deepEqual(ids(w.poll(T - 2 * HOUR + IDLE)), ['m'])
  w.setWall(-3 * HOUR)
  assert.deepEqual(attempt(w, 'm', T - 3 * HOUR + IDLE), { ok: true })
}))

test('a message sent long after a Stop the board already saw is woken at the next poll without waiting again', () => using(w => {
  running(w)
  w.stopSeen(APP, T)
  // The wall clock is then set back an hour, so the Stop's own stamp reads as in the future; the board's wait has run.
  w.setWall(-HOUR)
  const at = after => T - HOUR + after
  // The sidecar polls with nothing queued; a message sent then is listed at once.
  w.poll(at(20_000))
  w.send(APP, 'm', at(20_000))
  assert.deepEqual(ids(w.poll(at(20_001))), ['m'])
  w.hub.act('dismiss', { id: 'm' }, at(20_002))
  w.poll(at(599_000))
  w.send(APP, 'm-later', at(600_000))
  assert.deepEqual(ids(w.poll(at(600_001))), ['m-later'])
}))

test('after a board restart or a sidecar switched on late, a Stop long in the log is waited out from the first poll that reads it', async () => {
  await using(w => {
    running(w)
    w.stopSeen(APP, T)
    w.send(APP, 'm', T)
    assert.deepEqual(ids(w.poll(T + IDLE)), ['m'])
    w.restart(T + 30_000)
    // The wake handed out before the restart: the new board has not timed that Stop.
    assert.deepEqual(attempt(w, 'm', T + 60_000), { ok: false, code: 'NOT_HELD' })
    assert.deepEqual(ids(w.poll(T + 60_000)), [])
    assert.deepEqual(ids(w.poll(T + 60_000 + IDLE - 1)), [])
    assert.deepEqual(ids(w.poll(T + 60_000 + IDLE)), ['m'])
  })
  // A sidecar switched on only now, an hour after a Stop with no mark.
  await using(w => {
    running(w)
    w.stop(APP, T - HOUR, false, { isMarkLost: true })
    w.poll(T)
    w.send(APP, 'm', T)
    assert.deepEqual(ids(w.poll(T + NO_MARK - 1)), [])
    assert.deepEqual(ids(w.poll(T + NO_MARK)), ['m'])
  })
})

test('a mailbox that appears after a Stop is woken one idle wait after the first poll that read its log', () => using(w => {
  // A turn that started and stopped while the board had no mailbox for the conversation.
  w.poll(T - 40_000)
  w.appendStart(APP)
  w.stop(APP, T - 20_000)
  w.poll(T - 10_000)
  w.hub.act('mailbox-open', { agent: 'antigravity', session: APP, surface: IDE }, T)
  w.send(APP, 'm', T)
  assert.deepEqual(ids(w.poll(T)), [])
  assert.deepEqual(ids(w.poll(T + IDLE - 1)), [])
  assert.deepEqual(ids(w.poll(T + IDLE)), ['m'])
}))

test('a wake-attempt that reads a Stop no poll has seen is refused, and the wait counts for that Stop', () => using(w => {
  running(w)
  w.stopSeen(APP, T)
  w.send(APP, 'm', T)
  assert.deepEqual(ids(w.poll(T + IDLE)), ['m'])
  w.stop(APP, T + 11_000)
  assert.deepEqual(attempt(w, 'm', T + 15_000), { ok: false, code: 'NOT_HELD' })
  assert.equal(w.saved('m').woke, undefined)
  assert.deepEqual(ids(w.poll(T + 16_000)), [])
  assert.deepEqual(ids(w.poll(T + 16_000 + IDLE - 1)), [])
  assert.deepEqual(ids(w.poll(T + 16_000 + IDLE)), ['m'])
  assert.deepEqual(attempt(w, 'm', T + 16_000 + IDLE), { ok: true })
}))

test('a Stop seen in one conversation neither starts nor shortens another conversation\'s wait', () => using(w => {
  running(w)
  running(w, APP_2)
  w.stopSeen(APP, T)
  w.send(APP, 'm-a', T)
  w.send(APP_2, 'm-b', T)
  assert.deepEqual(ids(w.poll(T + IDLE)), ['m-a'])
  assert.deepEqual(attempt(w, 'm-a', T + IDLE), { ok: true })
  // The other's Stop is first read 2 s after its line was written: its wait counts from that read.
  w.stop(APP_2, T + 13_000)
  assert.deepEqual(ids(w.poll(T + 15_000)), [])
  assert.deepEqual(ids(w.poll(T + 15_000 + IDLE - 1)), [])
  assert.deepEqual(ids(w.poll(T + 15_000 + IDLE)), ['m-b'])
}))

// Eight processes appending to one log through the hook worker's own helper (`TURN_LOG_SOURCE` in hooks/hook-safety.ts),
// six writing start lines and two writing stop lines, each reading the log's size before each append.
const APPENDERS = `
import { registerHooks } from 'node:module'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
    return next(specifier + '.ts', context)
  }
} })
const { AGY_REPO: repo, AGY_DIR: dir, AGY_LOG: log, AGY_ROLE: role, AGY_NAME: name, AGY_COUNT: count, AGY_PEERS: peers } = process.env
const { TURN_LOG_SOURCE } = await import(new URL('hooks/hook-safety.ts', repo).href)
const helper = new Function('fs', 'randomUUID', TURN_LOG_SOURCE + '\\nreturn { turnToken, startLine, stopLine, appendTurnLine }')(fs, randomUUID)
fs.writeFileSync(join(dir, 'ready-' + name), '')
const until = Date.now() + 20000
while (Date.now() < until && !peers.split(',').every(peer => fs.existsSync(join(dir, 'ready-' + peer)))) await new Promise(done => setTimeout(done, 10))
const sizeNow = () => { try { return fs.lstatSync(log).size } catch (error) { if (error.code === 'ENOENT') return 0; throw error } }
const done = []
for (let index = 0; index < Number(count); index += 1) {
  const size = sizeNow(), token = helper.turnToken()
  const line = role === 'S' ? helper.startLine(token) : helper.stopLine(size, Date.now(), token)
  helper.appendTurnLine(log, line)
  done.push({ token, size, length: line.length, role })
}
fs.writeFileSync(join(dir, 'done-' + name + '.json'), JSON.stringify(done))
`

test('eight processes appending to one turn log leave every line whole, each at or after the size its writer read first', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-append-'))
  const log = join(dir, `${mailboxId('antigravity', APP)}.turns.log`)
  const names = ['s1', 's2', 's3', 's4', 's5', 's6', 'e1', 'e2'], COUNT = 500
  const run = name => new Promise((done, fail) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', APPENDERS], {
      env: { ...process.env, AGY_REPO: new URL('../', import.meta.url).href, AGY_DIR: dir, AGY_LOG: log, AGY_ROLE: name.startsWith('s') ? 'S' : 'E', AGY_NAME: name, AGY_COUNT: String(COUNT), AGY_PEERS: names.join(',') },
      stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
    })
    let errors = ''
    child.stderr.on('data', chunk => { errors += chunk })
    child.on('error', fail)
    child.on('exit', code => code === 0 ? done(JSON.parse(readFileSync(join(dir, `done-${name}.json`), 'utf8'))) : fail(new Error(`${name} exited ${code}: ${errors}`)))
  })
  try {
    const written = (await Promise.all(names.map(run))).flat()
    assert.equal(written.length, names.length * COUNT)
    const text = readFileSync(log, 'latin1')
    // One: the file's length is the sum of the lines' lengths, so no write was cut or overwritten.
    assert.equal(text.length, written.reduce((sum, one) => sum + one.length, 0))
    // Two: every line, between its newlines, is a whole start or stop line.
    const lines = text.split('\n').filter(line => line !== '')
    assert.equal(lines.length, written.length)
    assert.ok(lines.every(line => /^S [0-9a-f]{32}$/.test(line) || /^E \d+ \d+ [0-9a-f]{32}$/.test(line)))
    // Three: every token appears once.
    const tokens = new Set(lines.map(line => line.slice(-32)))
    assert.equal(tokens.size, written.length)
    assert.ok(written.every(one => tokens.has(one.token)))
    // Four: each write begins at or after the size its writer read before it, a start at its S and a stop line at the
    // newline before it, and a stop line names that size.
    for (const one of written) {
      const at = text.indexOf(`${one.token}\n`)
      const begins = one.role === 'S' ? at - 2 : text.lastIndexOf('\n', at - 1)
      assert.ok(begins >= one.size, `${one.role} ${one.token}: begins at ${begins}, writer read ${one.size}`)
      if (one.role === 'S') assert.equal(text.slice(begins, at), 'S ')
      else assert.match(text.slice(begins, at), new RegExp(`^\\nE ${one.size} \\d+ $`))
    }
    // The reader reads it whole: every start counted, and the largest size a stop named ends the starts before it.
    const read = turnsOfLog(text)
    assert.equal(read.started, 6 * COUNT)
    assert.equal(read.size, text.length)
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) }
})

test('the app\'s idle route says a message sent just as the person starts a turn may join that turn, in en, zh-TW and zh-CN', () => {
  const file = `## Synthetic\n<!-- auto session=abcdef01 agent=antigravity resume=${APP} state=waiting updated=${new Date(T - 20_000).toISOString()} -->\n### App card\n- [?] Pick one?\n<!-- /auto session=abcdef01 -->\n`
  const mailboxes = [{ id: mailboxId('antigravity', APP), agent: 'antigravity', session: APP, surface: IDE, turn: 'session', scope: 'mailbox', expires: T + 60_000, origin: 'local' }]
  for (const s of [EN, ZH_TW, ZH_CN]) {
    const view = buildView(parseProgress(file), [], null, T, 0, {}, s)
    const card = sidecar => serveModel(view, [], s, new Set(), false, { connections: [], mailboxes, messages: [], sidecar }, false, { now: T, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [] }, RECEIVER_ROUTES).asks[0]
    assert.equal(typeof s.agyMayJoin, 'string')
    // The owner accepted this window on 2026-11-18 (plan-0.25.1, M5b) on the condition that the card says so plainly.
    const idle = card(true)
    assert.equal(idle.line, 'now')
    assert.ok(idle.lineText.endsWith(` ${s.agyMayJoin}`), idle.lineText)
    // A message that waits for the next turn joins no running turn, so its line does not say it.
    const next = card(false)
    assert.equal(next.line, 'nextTurn')
    assert.ok(!next.lineText.includes(s.agyMayJoin), next.lineText)
  }
})

test('the card says woken, wake failed, waking, sidecar not on or held by a failed wake in en, zh-TW and zh-CN', async () => {
  const file = `## Synthetic\n<!-- auto session=abcdef01 agent=antigravity resume=${APP} state=waiting updated=${new Date(T - 20_000).toISOString()} -->\n### App card\n- [?] Pick one?\n<!-- /auto session=abcdef01 -->\n`
  const target = mailboxId('antigravity', APP)
  const mailboxes = [{ id: target, agent: 'antigravity', session: APP, surface: IDE, turn: 'session', scope: 'mailbox', expires: T + 60_000, origin: 'local' }]
  for (const s of [EN, ZH_TW, ZH_CN]) for (const [wake, key] of [['sent', 'agyWoken'], ['failed', 'agyWakeFailed'], ['started', 'agyWaking'], ['off', 'agySidecarOff'], ['held', 'agyWakeHeld']]) {
    const message = { id: 'm-card', target, turn: 'session', from: 'board', to: `antigravity:${APP}`, text: 'Synthetic', origin: 'local', status: 'queued', updated: T, reply: '', error: '', hops: 1, claimed: 0, line: 'now', surface: IDE, wake }
    const view = buildView(parseProgress(file), [], null, T, 0, {}, s)
    const model = serveModel(view, [], s, new Set(), false, { connections: [], mailboxes, messages: [message], sidecar: wake !== 'off' }, false, { now: T, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [] }, RECEIVER_ROUTES)
    const page = await pageDom(servePage(s, 'synthetic-nonce'), model, async () => ({ ok: true, json: async () => ({ ok: true }) }))
    assert.equal(typeof s[key], 'string', key)
    assert.ok(page.text().includes(s[key]), `${key}: ${page.text()}`)
  }
  // The held words themselves, so an empty or wrong entry in any table fails (#1609).
  assert.equal(EN.agyWakeHeld, 'An earlier wake may have reached Antigravity, so this waits for its next turn.')
  assert.equal(ZH_TW.agyWakeHeld, '先前一次喚醒可能已經送到 Antigravity，這則訊息會等它的下一回合。')
  assert.equal(ZH_CN.agyWakeHeld, '先前一次唤醒可能已经送到 Antigravity，这条消息会等它的下一回合。')
})

// Case table of #2116: an Antigravity desktop app conversation whose first turn started before any board made the
// messages folder writes `E 0 ...` (0 started, 0 stopped) and opens its mailbox; unnumbered app takes hold wakes
// against a running turn whether the turn log is readable or transiently unreadable.
test('a pre-folder Antigravity IDE Stop with no start line wakes 10 s after its first poll and saves wakeAfter 0 (#2116)', () => using(w => {
  w.hub.act('mailbox-open', { agent: 'antigravity', session: APP, surface: IDE }, T - 20_000)
  w.stop(APP, T - 20_000)
  assert.deepEqual(turnsOfLog(w.text(APP)), { started: 0, stopped: 0, stops: stopsOf(w.text(APP)), size: w.sizeOf(APP) })
  w.poll(T)
  assert.equal(w.send(APP, 'm-pre', T).line, 'now')
  assert.deepEqual(ids(w.poll(T + IDLE - 1)), [])
  assert.deepEqual(ids(w.poll(T + IDLE)), ['m-pre'])
  assert.deepEqual(attempt(w, 'm-pre', T + IDLE), { ok: true })
  assert.equal(w.saved('m-pre').wakeAfter, 0)
  assert.deepEqual(w.hub.act('wake-report', { id: 'm-pre', nonce: w.nonceOf('m-pre'), status: 'sent' }, T + IDLE + 100), { ok: true })
  w.restart(T + IDLE + 200)
  assert.equal(w.saved('m-pre').wakeAfter, 0)
  assert.deepEqual(ids(w.poll(T + 60_000)), [])
}))

test('a pre-folder Stop with no end mark or missing trailing newline waits out the hook timeout plus 10 s and wakes without modifying the turn log (#2116)', async () => {
  await using(w => {
    w.hub.act('mailbox-open', { agent: 'antigravity', session: APP, surface: IDE }, T - 20_000)
    w.stop(APP, T - 20_000, false, { isMarkLost: true })
    const kept = w.text(APP)
    w.poll(T)
    w.send(APP, 'm-nomark', T)
    assert.deepEqual(ids(w.poll(T + NO_MARK - 1)), [])
    assert.deepEqual(ids(w.poll(T + NO_MARK)), ['m-nomark'])
    assert.deepEqual(attempt(w, 'm-nomark', T + NO_MARK), { ok: true })
    assert.equal(w.saved('m-nomark').wakeAfter, 0)
    assert.equal(w.text(APP), kept)
  })
  await using(w => {
    w.hub.act('mailbox-open', { agent: 'antigravity', session: APP, surface: IDE }, T - 20_000)
    w.append(APP, `\nE 0 ${T - 20_000} ${'a'.repeat(32)}`)
    const kept = w.text(APP)
    w.poll(T)
    w.send(APP, 'm-nonl', T)
    assert.deepEqual(ids(w.poll(T + NO_MARK - 1)), [])
    assert.deepEqual(ids(w.poll(T + NO_MARK)), ['m-nonl'])
    assert.deepEqual(attempt(w, 'm-nonl', T + NO_MARK), { ok: true })
    assert.equal(w.saved('m-nonl').wakeAfter, 0)
    assert.equal(w.text(APP), kept)
  })
})

test('a pre-folder wakeAfter 0 holds a later message until the next turn stops while an unsent pre-folder wake does not (#2116)', async () => {
  await using(w => {
    w.hub.act('mailbox-open', { agent: 'antigravity', session: APP, surface: IDE }, T - 20_000)
    w.stop(APP, T - 20_000)
    w.poll(T)
    w.send(APP, 'm-fail-pre', T)
    assert.deepEqual(ids(w.poll(T + IDLE)), ['m-fail-pre'])
    assert.deepEqual(attempt(w, 'm-fail-pre', T + IDLE), { ok: true })
    assert.equal(w.saved('m-fail-pre').wakeAfter, 0)
    w.hub.act('wake-report', { id: 'm-fail-pre', nonce: w.nonceOf('m-fail-pre'), status: 'failed', error: 'EXIT_1' }, T + IDLE + 100)
    w.hub.act('dismiss', { id: 'm-fail-pre' }, T + IDLE + 200)
    w.send(APP, 'm-held-pre', T + IDLE + 300)
    assert.deepEqual(ids(w.poll(T + IDLE + 400)), [])
    assert.equal(w.shown('m-held-pre', T + IDLE + 400).wake, 'held')
    assert.equal(readQueuedMessaging(w.messages, T + IDLE + 400, (a, s) => readTurnLog(w.messages, a, s)).messages.find(one => one.id === 'm-held-pre').wake, 'held')
    // Turn 1 starts (`S` -> `seq: 1`, no numbering shift), takes m-held-pre, and a queued m-after-t1 still stays held until Stop 1 (`stopped: 1`), then wakes 10 s later with wakeAfter 1.
    const taken = w.enroll(APP, IDE, T + 20_000)
    assert.equal(taken?.id, 'm-held-pre')
    w.hub.act('mailbox-accept', { agent: 'antigravity', session: APP, id: taken.id, nonce: taken.nonce }, T + 20_100)
    w.send(APP, 'm-after-t1', T + 21_000)
    assert.deepEqual(turnsOfLog(w.text(APP)), { started: 1, stopped: 0, stops: stopsOf(w.text(APP)), size: w.sizeOf(APP) })
    assert.equal(w.shown('m-after-t1', T + 21_500).wake, 'held')
    w.stopSeen(APP, T + 25_000)
    assert.equal(turnsOfLog(w.text(APP)).stopped, 1)
    assert.deepEqual(ids(w.poll(T + 25_000 + IDLE)), ['m-after-t1'])
    assert.deepEqual(attempt(w, 'm-after-t1', T + 25_000 + IDLE), { ok: true })
    assert.equal(w.saved('m-after-t1').wakeAfter, 1)
  })
  // An unsent wake (`SPAWN_FAILED`) with wakeAfter 0 does not hold a subsequent message.
  await using(w => {
    w.hub.act('mailbox-open', { agent: 'antigravity', session: APP_2, surface: IDE }, T - 20_000)
    w.stop(APP_2, T - 20_000)
    w.poll(T)
    w.send(APP_2, 'm-unsent-pre', T)
    assert.deepEqual(ids(w.poll(T + IDLE)), ['m-unsent-pre'])
    assert.deepEqual(attempt(w, 'm-unsent-pre', T + IDLE), { ok: true })
    w.hub.act('wake-report', { id: 'm-unsent-pre', nonce: w.nonceOf('m-unsent-pre'), status: 'failed', error: 'SPAWN_FAILED' }, T + IDLE + 100)
    w.hub.act('dismiss', { id: 'm-unsent-pre' }, T + IDLE + 200)
    w.send(APP_2, 'm-free-pre', T + IDLE + 300)
    assert.deepEqual(ids(w.poll(T + IDLE + 400)), ['m-free-pre'])
    assert.deepEqual(attempt(w, 'm-free-pre', T + IDLE + 400), { ok: true })
    assert.equal(w.saved('m-free-pre').wakeAfter, 0)
  })
})

test('a second pre-folder Stop with no start between restarts the 10 s wait, refuses an in-flight attempt, and never wakes twice (#2116)', () => using(w => {
  w.hub.act('mailbox-open', { agent: 'antigravity', session: APP, surface: IDE }, T - 20_000)
  w.stop(APP, T - 20_000)
  w.poll(T)
  w.send(APP, 'm-two-stops', T)
  assert.deepEqual(ids(w.poll(T + 8_000)), [])
  // Stop 2 arrives at T + 8_000 with no start line between: the 10 s idle wait restarts from the poll that first sees Stop 2.
  w.stop(APP, T + 8_000)
  assert.deepEqual(ids(w.poll(T + 8_000)), [])
  assert.deepEqual(ids(w.poll(T + 10_000)), [])
  assert.deepEqual(ids(w.poll(T + 8_000 + IDLE - 1)), [])
  assert.deepEqual(ids(w.poll(T + 8_000 + IDLE)), ['m-two-stops'])
  // Stop 3 lands between wake-poll and wake-attempt: the re-size check refuses the attempt and clears woke/wakeAfter.
  w.stop(APP, T + 18_000)
  assert.deepEqual(attempt(w, 'm-two-stops', T + 18_000), { ok: false, code: 'NOT_HELD' })
  assert.equal(w.saved('m-two-stops').woke, undefined)
  assert.equal(w.saved('m-two-stops').wakeAfter, undefined)
  assert.deepEqual(ids(w.poll(T + 18_000)), [])
  assert.deepEqual(ids(w.poll(T + 18_000 + IDLE)), ['m-two-stops'])
  assert.deepEqual(attempt(w, 'm-two-stops', T + 18_000 + IDLE), { ok: true })
  assert.equal(w.saved('m-two-stops').wakeAfter, 0)
  w.hub.act('wake-report', { id: 'm-two-stops', nonce: w.nonceOf('m-two-stops'), status: 'sent' }, T + 28_100)
  w.hub.act('dismiss', { id: 'm-two-stops' }, T + 28_200)
  // Another pre-folder Stop with no start between does not wake a second message.
  w.send(APP, 'm-after-two', T + 28_300)
  w.stopSeen(APP, T + 29_000)
  assert.deepEqual(ids(w.poll(T + 29_000 + IDLE)), [])
}))

test('a start appended while a pre-folder wake-attempt decides undoes wakeAfter 0 and refuses the attempt (#2116)', () => {
  let isStarting = false, seq
  const w = world(undefined, undefined, (_agent, session) => { if (isStarting) { isStarting = false; seq = w.appendStart(session) } })
  try {
    w.hub.act('mailbox-open', { agent: 'antigravity', session: APP, surface: IDE }, T - 20_000)
    w.stop(APP, T - 20_000)
    w.poll(T)
    w.send(APP, 'm-undo-pre', T)
    const [wake] = w.poll(T + IDLE).wakes
    assert.equal(wake.id, 'm-undo-pre')
    isStarting = true
    assert.deepEqual(attempt(w, 'm-undo-pre', T + IDLE), { ok: false, code: 'NOT_HELD' })
    assert.equal(isStarting, false)
    assert.equal(w.saved('m-undo-pre').woke, undefined)
    assert.equal(w.saved('m-undo-pre').wakeAfter, undefined)
    assert.deepEqual(ids(w.poll(T + IDLE + 100)), [])
    assert.equal(w.enroll(APP, IDE, T + IDLE + 200, undefined, { seq }).id, 'm-undo-pre')
  } finally { w.close() }
})

test('an unnumbered Antigravity IDE take with a readable turn log raises busySeq to started plus one and holds the wake through the running turn (#2116)', async () => {
  for (const expired of [false, true]) await using(w => {
    w.hub.act('mailbox-open', { agent: 'antigravity', session: APP, surface: IDE }, T - 20_000)
    w.stop(APP, T - 20_000)
    w.poll(T)
    w.send(APP, 'm-unnum', T)
    const body = { agent: 'antigravity', session: APP, surface: IDE, ...(expired ? { before: T - 1 } : {}) }
    const took = w.hub.act('mailbox-turn', body, T + 100).message
    if (expired) assert.equal(took, null)
    else {
      assert.equal(took?.id, 'm-unnum')
      w.hub.act('mailbox-accept', { agent: 'antigravity', session: APP, id: took.id, nonce: took.nonce }, T + 120)
      w.send(APP, 'm-unnum-next', T + 150)
    }
    const targetId = expired ? 'm-unnum' : 'm-unnum-next'
    const box = w.hub.snapshot(T + 150).mailboxes.find(one => one.session === APP)
    assert.equal(box.busySeq, 1)
    assert.equal(box.isBusyUnknown, undefined)
    assert.deepEqual(ids(w.poll(T + IDLE)), [])
    assert.deepEqual(attempt(w, targetId, T + IDLE), { ok: false, code: 'NOT_HELD' })
    // Even after Turn B's own Stop (`stopped: 0`), busySeq 1 holds the wake until a real turn C starts (`S`) and stops (`E`).
    w.stopSeen(APP, T + 20_000)
    assert.deepEqual(ids(w.poll(T + 20_000 + IDLE)), [])
    const taken = w.enroll(APP, IDE, T + 31_000)
    assert.equal(taken.id, targetId)
    w.hub.act('mailbox-accept', { agent: 'antigravity', session: APP, id: taken.id, nonce: taken.nonce }, T + 31_100)
    w.stopSeen(APP, T + 40_000)
    w.send(APP, 'm-after-c', T + 40_500)
    assert.deepEqual(ids(w.poll(T + 40_000 + IDLE)), ['m-after-c'])
  })
  // After Turn 1 (`S` + `E`, stopped: 1), an unnumbered Turn 2 IDE take raises busySeq to 2 and holds wakes through Turn 2.
  await using(w => {
    w.ready(APP)
    w.poll(T)
    w.send(APP, 'm-t2', T)
    assert.equal(w.hub.act('mailbox-turn', { agent: 'antigravity', session: APP, surface: IDE }, T + 100).message?.id, 'm-t2')
    w.hub.act('dismiss', { id: 'm-t2' }, T + 150)
    w.send(APP, 'm-during-t2', T + 200)
    assert.equal(w.hub.snapshot(T + 200).mailboxes.find(one => one.session === APP).busySeq, 2)
    assert.deepEqual(ids(w.poll(T + IDLE)), [])
  })
})

test('an unnumbered Antigravity IDE take during a log read denial sets isBusyUnknown across restart and resolves to busySeq on wake-poll without waking inside the running turn (#2116)', async () => {
  for (const expired of [false, true]) await using(w => {
    w.hub.act('mailbox-open', { agent: 'antigravity', session: APP, surface: IDE }, T - 20_000)
    w.stop(APP, T - 20_000)
    const keptLog = w.text(APP)
    w.poll(T)
    w.send(APP, 'm-denial', T)
    // Transient denial on the turn log: replace file with directory.
    rmSync(w.log(APP))
    mkdirSync(w.log(APP))
    const body = { agent: 'antigravity', session: APP, surface: IDE, ...(expired ? { before: T - 1 } : {}) }
    const took = w.hub.act('mailbox-turn', body, T + 100).message
    if (expired) assert.equal(took, null)
    else {
      assert.equal(took?.id, 'm-denial')
      w.hub.act('mailbox-accept', { agent: 'antigravity', session: APP, id: took.id, nonce: took.nonce }, T + 120)
      w.send(APP, 'm-denial-next', T + 150)
    }
    const targetId = expired ? 'm-denial' : 'm-denial-next'
    assert.equal(w.hub.snapshot(T + 150).mailboxes.find(one => one.session === APP).isBusyUnknown, true)
    // Preserved across mailbox-open and board restart.
    w.hub.act('mailbox-open', { agent: 'antigravity', session: APP, surface: IDE }, T + 200)
    assert.equal(w.hub.snapshot(T + 200).mailboxes.find(one => one.session === APP).isBusyUnknown, true)
    w.restart(T + 300)
    assert.equal(w.hub.snapshot(T + 300).mailboxes.find(one => one.session === APP).isBusyUnknown, true)
    assert.deepEqual(attempt(w, targetId, T + IDLE), { ok: false, code: 'NOT_HELD' })
    // Denial clears: wake-poll resolves isBusyUnknown -> busySeq: 1 (`started + 1`), persists it, and still holds wakes.
    rmdirSync(w.log(APP))
    writeFileSync(w.log(APP), keptLog, 'latin1')
    assert.deepEqual(ids(w.poll(T + IDLE + 1000)), [])
    const resolvedBox = w.hub.snapshot(T + IDLE + 1000).mailboxes.find(one => one.session === APP)
    assert.equal(resolvedBox.busySeq, 1)
    assert.equal(resolvedBox.isBusyUnknown, undefined)
    // Turn B's own Stop leaves started 0, stopped 0 < busySeq 1: wake stays held until Turn C starts and stops.
    w.stopSeen(APP, T + 20_000)
    assert.deepEqual(ids(w.poll(T + 20_000 + IDLE)), [])
    const taken = w.enroll(APP, IDE, T + 31_000)
    w.hub.act('mailbox-accept', { agent: 'antigravity', session: APP, id: taken.id, nonce: taken.nonce }, T + 31_100)
    w.stopSeen(APP, T + 40_000)
    w.send(APP, 'm-after-denial', T + 40_500)
    assert.deepEqual(ids(w.poll(T + 40_000 + IDLE)), ['m-after-denial'])
  })
})

test('a delayed numbered take does not clear isBusyUnknown before wake-poll reads the turn log (#2116)', () => using(w => {
  // Turn 1 started (`S tok1`, started: 1) and stopped (`E 35`, stopped: 1), but its `mailbox-turn(seq: 1)` is delayed.
  const t1Seq = w.appendStart(APP)
  assert.equal(t1Seq, 1)
  w.hub.act('mailbox-open', { agent: 'antigravity', session: APP, surface: IDE }, T - 20_000)
  w.stop(APP, T - 20_000)
  const keptLog = w.text(APP)
  w.poll(T)
  w.send(APP, 'm-stale-seq', T)
  // Turn 2 hits log denial -> unnumbered IDE take sets isBusyUnknown: true.
  rmSync(w.log(APP))
  mkdirSync(w.log(APP))
  w.hub.act('mailbox-turn', { agent: 'antigravity', session: APP, surface: IDE, before: T - 1 }, T + 100)
  assert.equal(w.hub.snapshot(T + 100).mailboxes.find(one => one.session === APP).isBusyUnknown, true)
  // Delayed Turn 1 take (`seq: 1`) arrives now: it must NOT clear isBusyUnknown!
  w.hub.act('mailbox-turn', { agent: 'antigravity', session: APP, surface: IDE, seq: 1, before: T - 1 }, T + 200)
  const box = w.hub.snapshot(T + 200).mailboxes.find(one => one.session === APP)
  assert.equal(box.busySeq, 1)
  assert.equal(box.isBusyUnknown, true)
  assert.deepEqual(attempt(w, 'm-stale-seq', T + IDLE), { ok: false, code: 'NOT_HELD' })
  // Denial clears -> wake-poll resolves isBusyUnknown to `started + 1` (= 2) and returns no wake inside running Turn 2.
  rmdirSync(w.log(APP))
  writeFileSync(w.log(APP), keptLog, 'latin1')
  assert.deepEqual(ids(w.poll(T + IDLE + 1000)), [])
  const resolved = w.hub.snapshot(T + IDLE + 1000).mailboxes.find(one => one.session === APP)
  assert.equal(resolved.busySeq, 2)
  assert.equal(resolved.isBusyUnknown, undefined)
}))

test('a late Antigravity IDE take arriving before mailbox-open enrolls the mailbox and keeps busySeq or isBusyUnknown across the open (#2116)', () => using(w => {
  // Subcase A: readable log, unnumbered expired IDE take arrives before Stop A's mailbox-open.
  w.stop(APP, T - 20_000)
  w.hub.act('mailbox-turn', { agent: 'antigravity', session: APP, surface: IDE, before: T - 1 }, T)
  assert.equal(w.hub.snapshot(T).mailboxes.find(one => one.session === APP).busySeq, 1)
  w.hub.act('mailbox-open', { agent: 'antigravity', session: APP, surface: IDE }, T + 100)
  assert.equal(w.hub.snapshot(T + 100).mailboxes.find(one => one.session === APP).busySeq, 1)
  w.poll(T + 200)
  w.send(APP, 'm-late-a', T + 200)
  assert.deepEqual(ids(w.poll(T + IDLE + 1000)), [])
  // Subcase B: unreadable log on APP_2 before mailbox-open.
  mkdirSync(w.log(APP_2))
  w.hub.act('mailbox-turn', { agent: 'antigravity', session: APP_2, surface: IDE, before: T - 1 }, T)
  assert.equal(w.hub.snapshot(T).mailboxes.find(one => one.session === APP_2).isBusyUnknown, true)
  w.hub.act('mailbox-open', { agent: 'antigravity', session: APP_2, surface: IDE }, T + 100)
  assert.equal(w.hub.snapshot(T + 100).mailboxes.find(one => one.session === APP_2).isBusyUnknown, true)
  rmdirSync(w.log(APP_2))
  w.stop(APP_2, T - 20_000)
  w.send(APP_2, 'm-late-b', T + 200)
  assert.deepEqual(ids(w.poll(T + IDLE + 1000)), [])
  assert.equal(w.hub.snapshot(T + IDLE + 1000).mailboxes.find(one => one.session === APP_2).busySeq, 1)
  assert.equal(w.hub.snapshot(T + IDLE + 1000).mailboxes.find(one => one.session === APP_2).isBusyUnknown, undefined)
  // Subcase C: expired numbered take arriving before mailbox-open.
  const third = '3e9a0b3b-9276-4f3e-8d8b-6b4d0b6d4f44'
  w.hub.act('mailbox-turn', { agent: 'antigravity', session: third, surface: IDE, seq: 1, before: T - 1 }, T)
  assert.equal(w.hub.snapshot(T).mailboxes.find(one => one.session === third).busySeq, 1)
  w.hub.act('mailbox-open', { agent: 'antigravity', session: third, surface: IDE }, T + 100)
  assert.equal(w.hub.snapshot(T + 100).mailboxes.find(one => one.session === third).busySeq, 1)
}))

test('an offline unnumbered Antigravity IDE take records busySeq or isBusyUnknown directly in the message store (#2116)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-offline-'))
  try {
    const messages = join(dir, 'messages')
    const now = Date.now()
    // Seed an open IDE mailbox and close the board so hookMailbox uses the offline store path.
    let board = createMessaging(messages, false, { routes: RECEIVER_ROUTES, stateOfSession: () => 'idle', turnsOfSession: (a, s) => readTurnLog(messages, a, s) })
    board.act('mailbox-open', { agent: 'antigravity', session: APP, surface: IDE }, now)
    board.act('mailbox-open', { agent: 'antigravity', session: APP_2, surface: IDE }, now)
    board.close()
    // Case 1: readable log with pre-folder Stop on APP -> offline unnumbered take writes busySeq: 1.
    writeFileSync(join(messages, `${mailboxId('antigravity', APP)}.turns.log`), `\nE 0 ${now - 10_000} ${'a'.repeat(32)}\n\nER 0 ${'a'.repeat(32)}\n`, 'latin1')
    assert.equal(await hookMailbox(messages, 500, 150, 120).turn('antigravity', APP, IDE, now + 10), null)
    // Case 2: unreadable log (directory) on APP_2 -> offline unnumbered take writes isBusyUnknown: true.
    mkdirSync(join(messages, `${mailboxId('antigravity', APP_2)}.turns.log`))
    assert.equal(await hookMailbox(messages, 500, 150, 120).turn('antigravity', APP_2, IDE, now + 20), null)
    const savedBoxes = JSON.parse(readFileSync(join(messages, 'messages.json'), 'utf8')).mailboxes
    assert.equal(savedBoxes.find(one => one.session === APP).busySeq, 1)
    assert.equal(savedBoxes.find(one => one.session === APP).isBusyUnknown, undefined)
    assert.equal(savedBoxes.find(one => one.session === APP_2).isBusyUnknown, true)
    // Restarting board loads both and holds wakes through Turn B.
    let mono = now - T
    board = createMessaging(messages, false, { routes: RECEIVER_ROUTES, stateOfSession: () => 'idle', turnsOfSession: (a, s) => readTurnLog(messages, a, s), clock: () => mono })
    try {
      board.act('wake-poll', { agent: 'antigravity' }, now + 30)
      board.act('send', { id: 'm-off-1', target: mailboxId('antigravity', APP), turn: 'session', text: 'Synthetic offline 1' }, now + 40)
      board.act('send', { id: 'm-off-2', target: mailboxId('antigravity', APP_2), turn: 'session', text: 'Synthetic offline 2' }, now + 40)
      mono += IDLE + 5000
      assert.deepEqual(board.act('wake-poll', { agent: 'antigravity' }, now + IDLE + 5000).wakes, [])
    } finally { board.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('an unnumbered Antigravity unknown-surface take holds an IDE wake while agy TUI and mcp unnumbered takes leave busy state untouched (#2116)', async () => {
  await using(w => {
    w.hub.act('mailbox-open', { agent: 'antigravity', session: APP, surface: IDE }, T - 20_000)
    w.stop(APP, T - 20_000)
    w.poll(T)
    w.send(APP, 'm-ctrl', T)
    assert.equal(w.hub.act('mailbox-turn', { agent: 'antigravity', session: APP, surface: TUI, before: T - 1 }, T + 100).message, null)
    assert.equal(w.hub.act('mailbox-turn', { agent: 'antigravity', session: APP, surface: MCP_SURFACE, before: T - 1 }, T + 200).message, null)
    const box = w.hub.snapshot(T + 200).mailboxes.find(one => one.session === APP)
    assert.equal(box.busySeq, undefined)
    assert.equal(box.isBusyUnknown, undefined)
    assert.deepEqual(ids(w.poll(T + IDLE)), ['m-ctrl'])
  })
  await using(w => {
    w.hub.act('mailbox-open', { agent: 'antigravity', session: APP, surface: IDE }, T - 20_000)
    w.stop(APP, T - 20_000)
    w.poll(T)
    w.send(APP, 'm-unknown-surf', T)
    assert.equal(w.hub.act('mailbox-turn', { agent: 'antigravity', session: APP, surface: SURFACE_IDS.unknown, before: T - 1 }, T + 100).message, null)
    assert.equal(w.hub.snapshot(T + 100).mailboxes.find(one => one.session === APP).busySeq, 1)
    assert.deepEqual(ids(w.poll(T + IDLE)), [])
  })
})

test('parseMessageStore accepts wakeAfter 0 and isBusyUnknown true, rejects invalid wakeAfter or busy fields, and keeps E 0 then S then E aligned with wakeAfter 1 (#2116)', () => using(w => {
  const target = mailboxId('antigravity', APP)
  const msgBase = { id: 'm-parse', target, turn: 'session', from: 'board', to: `antigravity:${APP}`, text: 'Synthetic', hash: textHash('Synthetic'), origin: 'local', status: 'queued', updated: T, reply: '', error: '', hops: 1, claimed: 0, nonce: '', line: 'now', surface: IDE, woke: T }
  const boxBase = { id: target, agent: 'antigravity', session: APP, surface: IDE, turn: 'session', scope: 'mailbox', expires: T + 60_000, origin: 'local' }
  const storeText = (messages, mailboxes = []) => JSON.stringify({ version: 2, messages, mailboxes })
  assert.equal(parseMessageStore(storeText([{ ...msgBase, wakeAfter: 0 }], [{ ...boxBase, isBusyUnknown: true }]), T).messages[0].wakeAfter, 0)
  assert.equal(parseMessageStore(storeText([], [{ ...boxBase, isBusyUnknown: true }]), T).mailboxes[0].isBusyUnknown, true)
  for (const wakeAfter of [-1, 1.5, '0', null]) assert.throws(() => parseMessageStore(storeText([{ ...msgBase, wakeAfter }]), T), /INVALID_MESSAGE_STORE/)
  for (const busySeq of [0, -1, 1.5, '1']) assert.throws(() => parseMessageStore(storeText([], [{ ...boxBase, busySeq }]), T), /INVALID_MESSAGE_STORE/)
  for (const isBusyUnknown of [false, 1, 'true', null]) assert.throws(() => parseMessageStore(storeText([], [{ ...boxBase, isBusyUnknown }]), T), /INVALID_MESSAGE_STORE/)
  // Upgrade compatibility: `E 0` followed by `S` + `E` still reads started: 1, stopped: 1 (matches wakeAfter: 1).
  w.stop(APP, T - 30_000)
  w.enroll(APP, IDE, T - 20_000)
  w.stop(APP, T - 10_000)
  assert.deepEqual(turnsOfLog(w.text(APP)), { started: 1, stopped: 1, stops: stopsOf(w.text(APP)), size: w.sizeOf(APP) })
  w.poll(T)
  w.send(APP, 'm-upg-1', T)
  const [wake] = w.poll(T + IDLE).wakes
  assert.deepEqual(attempt(w, wake.id, T + IDLE), { ok: true })
  assert.equal(w.saved('m-upg-1').wakeAfter, 1)
  w.hub.act('wake-report', { id: 'm-upg-1', nonce: w.nonceOf('m-upg-1'), status: 'failed', error: 'EXIT_1' }, T + IDLE + 10)
  w.hub.act('dismiss', { id: 'm-upg-1' }, T + IDLE + 20)
  w.send(APP, 'm-upg-2', T + IDLE + 30)
  assert.deepEqual(ids(w.poll(T + IDLE + 40)), [])
  assert.equal(w.shown('m-upg-2', T + IDLE + 40).wake, 'held')
}))
