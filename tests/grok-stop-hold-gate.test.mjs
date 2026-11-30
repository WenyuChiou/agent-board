import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { session, tsMod, fixture, claimsFile, savedClaims, endedPid, standIn, killed, hookLog, looks } from './helpers/grok-stop-hold.mjs'

// Grok Build's Stop hold (#1404): which Grok may take at all. Every Grok on a session has the same session id, so the hold reads
// the row of the shell Grok ran its hook in, before anything touches the mailbox: only the window Grok lists as that shell's
// parent, or a run with no window, takes. Any other Stop leaves the answer queued and the saved ACK codes alone, and its code
// reaches the hook log only from a fixed set.

const ownCode = /AGENT_BOARD_HOOK_CODE GROK_OWNER_UNKNOWN/

test('grok run nested in a window session never takes its queued answer', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-nested', 'For the window')
  // The session's window is listed (this test process stands in for it). A `grok -p --resume` of the session starts while it is
  // open: a headless stand-in Grok, which Grok does not list, starts the hook's shell.
  const nested = await f.run('StopHold', {}, 9000, {}, { grok: true, listed: false })
  assert.equal(nested.status, 0, nested.stderr)
  assert.equal(nested.stdout, '')
  assert.equal(board.calls.length, 0, 'the nested run asks the board nothing')
  assert.equal(board.one('m-nested').status, 'queued')
  assert.match(hookLog(f), /GROK_NOT_OWNER/)
  assert.doesNotMatch(hookLog(f), /GROK_OWNER_UNKNOWN/)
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
  const calls = board.calls.length
  const nested = await f.run('StopHold', { lastAssistantMessage: 'No acknowledgement.' }, 9000, {}, { grok: true, listed: false })
  assert.equal(nested.stdout, '')
  // `notOwner`, not `unknown`; and the board is not called at all, so there is no ACK pass.
  assert.match(hookLog(f), /GROK_NOT_OWNER/)
  assert.doesNotMatch(hookLog(f), /GROK_OWNER_UNKNOWN/)
  assert.equal(board.calls.length, calls)
  assert.deepEqual(savedClaims(f).map(one => one.id), ['m-acked'])
  // The window's continuation Stop then acknowledges it.
  await f.run('StopHold', { stopHookActive: true, lastAssistantMessage: `ACK ${nonce}
Blue.` })
  assert.equal(board.one('m-acked').status, 'acknowledged')
}))

test('grok Stop whose shell row cannot be read takes nothing', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-no-row')
  const res = await f.run('StopHold', {}, 9000, {}, { shell: true, row: false })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.equal(board.calls.length, 0)
  assert.equal(board.one('m-no-row').status, 'queued')
  assert.match(hookLog(f), /GROK_OWNER_UNKNOWN/)
  assert.doesNotMatch(hookLog(f), /GROK_NOT_OWNER/)
}))

test('grok Stop whose shell has gone takes nothing', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-shell-gone')
  const res = await f.run('StopHold', {}, 6000, { AGENT_BOARD_HOOK_PARENT: String(await endedPid()) })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.doesNotMatch(res.stderr, /AGENT_BOARD_HOOK_CODE/)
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
  assert.doesNotMatch(res.stderr, /GROK_NOT_OWNER/)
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
  assert.doesNotMatch(hookLog(f), /GROK_OWNER_UNKNOWN/)
}))

test('grok hook log keeps only the hold fixed codes when the script exits 0', () => fixture(async f => {
  // The board refuses the take with a code of its own, and the script writes a line that only looks like a code, then exits 0.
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
  assert.doesNotMatch(res.stderr, /GROK_NOT_OWNER/)
}))

// A queued answer and a saved ACK code: the window's own Stop handed over the first answer, and a second waits.
const withCode = async (f, board) => {
  board.queue('m-first', 'First answer')
  assert.equal(JSON.parse((await f.run('StopHold')).stdout.trim()).decision, 'block')
  assert.deepEqual(savedClaims(f).map(one => one.id), ['m-first'])
  board.queue('m-waiting', 'Waiting answer')
}
const writeList = (f, entries) => {
  mkdirSync(f.env.GROK_HOME, { recursive: true })
  writeFileSync(join(f.env.GROK_HOME, 'active_sessions.json'), JSON.stringify(entries))
}

test('grok Stop whose Grok ended before the gate takes nothing', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  await withCode(f, board)
  // No other window is open. A stand-in Grok starts the shell and is ended before the board script reads anything, as when Grok
  // quits while its hook runs; its shell and worker live on.
  f.openWindow(null)
  const before = looks(board)
  const saved = readFileSync(claimsFile(f), 'utf8')
  const hold = f.run('StopHold', {}, 12000, {}, { grok: true, listed: false, gated: true })
  await f.shellOf(hold.child)
  await killed(hold.child)
  f.go()
  const res = await hold
  assert.equal(res.stdout, '', res.stderr)
  assert.equal(looks(board) - before, 0, 'the board is asked nothing')
  assert.equal(board.one('m-waiting').status, 'queued')
  assert.deepEqual(savedClaims(f).map(one => one.id), ['m-first'])
  assert.equal(readFileSync(claimsFile(f), 'utf8'), saved, 'the code file is as it was')
  // The Grok that ended is a window that is not the shell's parent (`notOwner`), not a list or a row that could not be read.
  assert.match(hookLog(f), /GROK_NOT_OWNER/)
  assert.doesNotMatch(hookLog(f), /GROK_OWNER_UNKNOWN/)
}))

test('grok Stop with no window listed and no row for its shell takes nothing', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  board.queue('m-unknown', 'Unknown owner')
  f.openWindow(null)
  const res = await f.run('StopHold', {}, 9000, {}, { shell: true, row: false })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '')
  assert.equal(looks(board), 0)
  assert.equal(board.one('m-unknown').status, 'queued')
  assert.match(hookLog(f), /GROK_OWNER_UNKNOWN/)
  assert.doesNotMatch(hookLog(f), /GROK_NOT_OWNER/)
}))

test('grok Stop whose session entry has no usable pid takes nothing', () => fixture(async f => {
  f.writeWaitingBlock()
  const board = await f.startBoard()
  await withCode(f, board)
  // The entry may be the open window: a headless Grok must not take for it. One with no pid, then one whose pid is text.
  for (const [index, entry] of [{ session_id: session }, { session_id: session, pid: '4242' }].entries()) {
    writeList(f, [entry])
    const before = looks(board), saved = readFileSync(claimsFile(f), 'utf8')
    const res = await f.run('StopHold', {}, 9000, {}, { grok: true, listed: false })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.stdout, '', JSON.stringify(entry))
    assert.equal(looks(board) - before, 0, `the board is asked nothing for ${JSON.stringify(entry)}`)
    assert.equal(board.one('m-waiting').status, 'queued')
    assert.deepEqual(savedClaims(f).map(one => one.id), ['m-first'])
    assert.equal(readFileSync(claimsFile(f), 'utf8'), saved, 'the code file is as it was')
    // The hook log adds up across the two entries: one code line for each entry so far, and the last is this entry's.
    const codes = hookLog(f).split('\n').filter(line => line.includes('GROK_'))
    assert.equal(codes.length, index + 1, `one code for ${JSON.stringify(entry)}`)
    assert.match(codes[index], /GROK_OWNER_UNKNOWN$/)
  }
}))

test('grok hook log keeps no reason from a failed exit of a hold', () => fixture(async f => {
  const board = await f.startBoard()
  board.queue('m-failed-exit', 'Taken, then the script fails')
  // The script prints a parenthesised line and exits nonzero: once before it does anything, once after it wrote a block.
  const early = { worker: true, preload: `if (isScript) { process.stderr.write('(SYNTH_STRAY_CODE)\\n'); process.exit(3) }` }
  const late = { worker: true, preload: `if (isScript) {
  const write = process.stdout.write.bind(process.stdout)
  process.stdout.write = (chunk, ...rest) => String(chunk).includes('"decision":"block"') ? write(chunk, () => { process.stderr.write('(SYNTH_STRAY_CODE)\\n'); process.exit(3) }) : write(chunk, ...rest)
}` }
  const none = await f.run('StopHold', { lastAssistantMessage: 'Done.' }, 6000, {}, early)
  assert.equal(none.stdout, '')
  assert.match(hookLog(f), /REPORTER_FAILED/)
  assert.doesNotMatch(hookLog(f), /SYNTH_STRAY_CODE/)
  const block = await f.run('StopHold', { lastAssistantMessage: 'Done.' }, 6000, {}, late)
  assert.equal(JSON.parse(block.stdout.trim()).decision, 'block')
  // Each of the two lines ends with the bare code: nothing follows it.
  const failed = hookLog(f).split(String.fromCharCode(10)).filter(line => line.includes('REPORTER_FAILED'))
  assert.equal(failed.length, 2)
  for (const line of failed) assert.match(line, /REPORTER_FAILED$/)
  assert.doesNotMatch(hookLog(f), /SYNTH_STRAY_CODE/)
}))

test('grok gate decides each combination of list, row and parent', () => fixture(async f => {
  // No process runs but the two stand-ins: the list and the process rows are plainly made-up inputs (pids 900001 and up, starts
  // at one fixed time), and `alive` and `ended` are a process that lives and one that has ended.
  const alive = (await standIn(f)).pid, ended = await endedPid(), shell = 900001, T = 1_000_000_000_000
  const table = join(f.home, 'grid-table.txt')
  const gate = (rows, entries, shellPid = shell) => {
    writeFileSync(table, `${rows.map(row => row.join(' ')).join('\n')}\n`)
    return tsMod.grokGate(session, f.home, () => entries === null ? null : typeof entries === 'string' ? entries : JSON.stringify(entries), shellPid)
  }
  const ok = [[shell, alive, T], [alive, 1, T - 1000]]
  const gone = [[shell, ended, T], [ended, 1, T - 1000]]
  const listed = [{ session_id: session, pid: alive }]
  const owner = { kind: 'owner', pid: alive, shellStarted: T }
  const saved = { ...process.env }
  process.env.AGENT_BOARD_TEST_PID = '1'
  process.env.AGENT_BOARD_TEST_PROCESS_TABLE = table
  try {
    const lines = [
      // Decision (a): no live window listed. A run with no window takes only when its shell's parent lives and started no later.
      ['empty list, parent alive, started before the shell', gate(ok, []), { kind: 'windowless', pid: alive }],
      ['empty list, parent alive, started with the shell', gate([[shell, alive, T], [alive, 1, T]], []), { kind: 'windowless', pid: alive }],
      ['empty list, parent started after the shell', gate([[shell, alive, T], [alive, 1, T + 1000]], []), { kind: 'notOwner' }],
      ['empty list, parent ended', gate(gone, []), { kind: 'notOwner' }],
      ['empty list, parent start not read', gate([[shell, alive, T], [alive, 1]], []), { kind: 'unknown' }],
      ['empty list, shell start not read', gate([[shell, alive], [alive, 1, T]], []), { kind: 'unknown' }],
      ['empty list, shell has no row', gate([[alive, 1, T]], []), { kind: 'unknown' }],
      ['empty list, the shell parent is pid 1', gate([[shell, 1, T]], []), { kind: 'unknown' }],
      ['only an ended window listed, parent ended', gate(gone, [{ session_id: session, pid: ended }]), { kind: 'notOwner' }],
      // Decision (b): an entry for this session that cannot be read makes the list unreadable; other sessions' entries do not matter.
      ['entry with no pid', gate(ok, [{ session_id: session }]), { kind: 'unknown' }],
      ['entry with a text pid', gate(ok, [{ session_id: session, pid: '4242' }]), { kind: 'unknown' }],
      ['entry with pid 0', gate(ok, [{ session_id: session, pid: 0 }]), { kind: 'unknown' }],
      ['entry with a negative pid', gate(ok, [{ session_id: session, pid: -5 }]), { kind: 'unknown' }],
      ['entry with a fractional pid', gate(ok, [{ session_id: session, pid: 1.5 }]), { kind: 'unknown' }],
      ['entry with no session id', gate(ok, [{ pid: alive }]), { kind: 'unknown' }],
      ['entry with a blank session id', gate(ok, [{ session_id: '', pid: alive }]), { kind: 'unknown' }],
      ['entry with a session id of spaces', gate(ok, [{ session_id: '   ', pid: alive }]), { kind: 'unknown' }],
      ['entry with the session id and a space each side', gate(ok, [{ session_id: ` ${session} `, pid: alive }]), { kind: 'unknown' }],
      ['a blank session id beside the readable entry', gate(ok, [...listed, { session_id: '', pid: alive }]), { kind: 'unknown' }],
      ['an unreadable entry beside the readable one', gate(ok, [...listed, { session_id: session }]), { kind: 'unknown' }],
      ['another session entry with no pid', gate(ok, [{ session_id: 'another-session' }]), { kind: 'windowless', pid: alive }],
      ['another session entry with a text pid', gate(ok, [{ session_id: 'another-session', pid: 'x' }]), { kind: 'windowless', pid: alive }],
      ['a good pid whose process ended is dropped', gate(ok, [{ session_id: session, pid: ended }]), { kind: 'windowless', pid: alive }],
      // The rest of the order, as it was.
      ['no shell named', gate(ok, listed, 0), { kind: 'unknown' }],
      ['list unreadable', gate(ok, null), { kind: 'unknown' }],
      ['list not JSON', gate(ok, '{ not json'), { kind: 'unknown' }],
      ['list not an array', gate(ok, '{}'), { kind: 'unknown' }],
      ['window listed, shell has no row', gate([[alive, 1, T]], listed), { kind: 'unknown' }],
      ['parent listed, alive, started before the shell', gate(ok, listed), owner],
      ['parent listed, started with the shell (the equal tie)', gate([[shell, alive, T], [alive, 1, T]], listed), owner],
      ['parent listed, started after the shell', gate([[shell, alive, T], [alive, 1, T + 1000]], listed), { kind: 'notOwner' }],
      ['parent listed, its start not read', gate([[shell, alive, T], [alive, 1]], listed), { kind: 'unknown' }],
      ['parent listed, shell start not read', gate([[shell, alive], [alive, 1, T - 1000]], listed), { kind: 'unknown' }],
      ['parent not listed, another window listed', gate(gone, listed), { kind: 'notOwner' }],
    ]
    // One line of text per case, so a failure names each case that differs.
    const text = (label, one) => `${label}: ${one.kind}${one.kind === 'owner' ? ` of ${one.pid}, shell started ${one.shellStarted}` : one.kind === 'windowless' ? ` of ${one.pid}` : ''}`
    assert.deepEqual(lines.map(([label, got]) => text(label, got)), lines.map(([label, , want]) => text(label, want)))
  } finally {
    for (const key of ['AGENT_BOARD_TEST_PID', 'AGENT_BOARD_TEST_PROCESS_TABLE']) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key] }
  }
}))
