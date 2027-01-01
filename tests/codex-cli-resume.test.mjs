// A Codex terminal session whose window closed (#2037): once the daemon no longer lists its thread, a board answer runs as the
// session's next turn in the background with Codex's own `codex exec resume <id> -`, as the Codex desktop app's do (#557).
// While the window is open the daemon receiver keeps the route. A refused writer is tried again with no time limit, and an
// answer is never delivered twice, a window reopened meanwhile included. Synthetic data only: a stand-in board client or a
// local board store, the stand-in daemon (tests/helpers/codex-daemon-mock.mjs) and a stand-in run, so no Codex program, Codex
// home or real board is touched.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context)
    } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
      return next(`${specifier}.ts`, context)
    }
  },
})

const { EN } = await import('../hooks/strings-en.ts')
const { ZH_TW } = await import('../hooks/i18n.ts')
const { ZH_CN } = await import('../hooks/strings-zh-cn.ts')
const { CODEX_TERMINAL_LINES, SURFACE_IDS, isHeldTooLong, OPEN_LIMIT_MS, routeLine, routeRecord, sendDecision } = await import('../hooks/messaging.ts')
const { RECEIVER_ROUTES } = await import('../hooks/receiver-routes.ts')
const { messagingReceiver: cliRecord } = await import('../hooks/receivers/codex-cli.ts')
const { routeText } = await import('../hooks/serve.ts')
const { messageStatus } = await import('../hooks/message-status.ts')
const { createMessaging } = await import('../scripts/board-messaging.ts')
const { runBackgroundProcess } = await import('../scripts/background-resume.ts')
const { isDaemonsThread, startCodexAppReceiver } = await import('../scripts/codex-app-receiver.ts')
const { startCodexReceiver } = await import('../scripts/codex-receiver.mjs')

const THREAD = '11111111-2222-4333-8444-555555555555'
const OTHER = '66666666-7777-4888-8999-aaaaaaaaaaaa'
const DIR = process.cwd()
const NONCE = 'AB12CD'
const EXE = process.platform === 'win32' ? 'C:\\synthetic\\codex.exe' : '/synthetic/codex'
const CLI = 'Codex CLI resume'
const message = { id: 'AB-CLI-1', nonce: NONCE, prompt: `Synthetic board reply: Blue.\nReply with the line ACK ${NONCE} first.` }
const printed = id => `Error: thread/resume: thread/resume failed: thread ${id} already has an active writer (code -32600)\n`
const writerHeld = { started: true, exitCode: 1, timedOut: false, spawnErrorCode: null, spawnErrorMessage: null, stdout: '', stdoutHead: '', stderr: printed(THREAD), hasStdout: false, isStderrCut: false, isOutputOpen: false }
const answered = { started: true, exitCode: 0, timedOut: false, spawnErrorCode: null, spawnErrorMessage: null, stdout: `ACK ${NONCE}\nBlue it is.\n`, stdoutHead: `ACK ${NONCE}\nBlue it is.\n`, hasStdout: true, stderr: '', isStderrCut: false, isOutputOpen: false }
// The routes a board with the live record would ship: the daemon's line on its surface, and the resume line on the new one.
const ROUTES = [{
  agent: 'codex', kind: 'live', routes: {
    idle: { line: 'now', record: 'docs/validation/synthetic-codex-cli.md', surfaces: [SURFACE_IDS.codexDaemon, CLI], surfaceLines: { [SURFACE_IDS.codexDaemon]: 'afterWait', [CLI]: 'reopen' } },
    working: { line: 'stepEnd', record: null, surfaces: [] },
    ended: { line: 'none', record: null, surfaces: [] },
  },
}]

// A stand-in board client: attach() keeps what the receiver gave it, so a test can deliver a message the way the board would.
const fakeClient = () => {
  const attached = new Map()
  return {
    attached,
    attach: async options => {
      if (!await options.verify()) throw new Error('HOST_NOT_CONNECTED')
      let isClosed = false
      const one = { options, closed: [], sending: 0, close: async how => { isClosed = true; one.closed.push(how ?? {}) }, isClosed: () => isClosed, isContested: () => false, isSending: () => one.sending > 0 }
      attached.set(options.session, one)
      return one
    },
  }
}
const callbacks = () => {
  const said = []
  return {
    said,
    accept: async () => { said.push('accepted') },
    begin: () => { said.push('begin') },
    unsent: async () => { said.push('unsent') },
    starting: async () => { said.push('starting') },
    held: async () => { said.push('held') },
  }
}
const deliverWith = (one, cb) => one.options.deliver(message, cb.accept, cb.begin, cb.unsent, cb.starting, cb.held)
const processWith = async (one, cb, receipt) => {
  one.sending += 1
  try {
    const reply = await deliverWith(one, cb)
    await receipt()
    return reply
  } finally { one.sending -= 1 }
}
const settle = () => new Promise(done => setImmediate(done))

// The resume receiver on the closed window's surface, attached through a stand-in daemon receiver whose listing the test sets.
const receiver = (over = {}) => {
  const client = fakeClient(), runs = []
  let clock = 0
  const state = new Map([[THREAD, 'idle']])
  const daemon = { listed: 'listed' in over ? over.listed : false, attached: [], isListed: () => daemon.listed }
  const results = over.results ?? [answered]
  const app = startCodexAppReceiver({
    boardUrl: 'http://127.0.0.1:9/?t=synthetic', client, executable: EXE, tickMs: 60_000, retryMs: 30_000, surface: SURFACE_IDS.codexCli,
    sessions: over.sessions ?? (() => [{ id: THREAD, dir: DIR }]),
    stateOf: id => state.get(id),
    isTaken: id => isDaemonsThread({ attached: () => daemon.attached, isListed: daemon.isListed }, id),
    now: () => clock,
    run: over.run ?? (async (program, options) => { runs.push({ program, options }); return results[Math.min(runs.length - 1, results.length - 1)] }),
    giveBackWaitMs: 0, env: { PATH: 'synthetic' },
  })
  return { app, client, runs, state, daemon, advance: ms => { clock += ms } }
}
const attachedOne = async r => {
  await r.app.tick()
  const one = r.client.attached.get(THREAD)
  assert.ok(one, 'attached')
  // Every connection of this route is on the closed window's own surface, never the app's or the daemon's.
  assert.equal(one.options.surface, CLI)
  return one
}

test('codex-cli-resume: a run the resume receiver still holds reads delivered on the card, not unsure', async () => {
  const { sampleOf, SAMPLE_NOW } = await import('../hooks/delivery-states.ts')
  const { shownMessages } = await import('../hooks/queued-store.ts')
  const { rowReceipt } = await import('../hooks/serve.ts')
  const { state } = sampleOf('claimed')
  const stored = state.messages[0]
  const live = { id: stored.target, agent: 'codex', session: 's1', turn: stored.turn, surface: CLI, expires: SAMPLE_NOW + 10 * 60_000 }
  const stateOn = (surface, holdUntil = live.expires) => rowReceipt('codex', 's1', shownMessages({ ...state, messages: [{ ...stored, surface, ...(holdUntil === null ? {} : { holdUntil }) }] }), SAMPLE_NOW + 60_000, EN, undefined, undefined, []).receipt?.shown?.state
  // A minute after `starting`, Codex is still running the turn in the background while the stored hold lasts.
  assert.equal(stateOn(CLI), 'delivered')
  assert.equal(stateOn(SURFACE_IDS.codexApp), 'delivered')
  // The daemon route has no background turn: a minute with no answer is unsure there, as before.
  assert.equal(stateOn(SURFACE_IDS.codexDaemon), 'unsure')
  // With the hold cleared or expired, nothing holds the run: unsure.
  assert.equal(stateOn(CLI, null), 'unsure')
  assert.equal(stateOn(CLI, SAMPLE_NOW + 60_000), 'unsure')
})

test('codex-cli-resume: a queued answer on the resume route reads runs in the background, never once the app quits, in every language', async () => {
  const { sampleOf } = await import('../hooks/delivery-states.ts')
  const { shownMessages } = await import('../hooks/queued-store.ts')
  const { messageStatus } = await import('../hooks/message-status.ts')
  const { state } = sampleOf('queued')
  const stored = { ...state.messages[0], line: 'reopen', to: `codex:${THREAD}` }
  const lineOn = (surface, s) => messageStatus(shownMessages({ ...state, messages: [{ ...stored, surface }] })[0], stored.updated, s)?.line
  for (const s of [EN, ZH_TW, ZH_CN]) {
    assert.match(lineOn(CLI, s), new RegExp(s.statusWhenBackground))
    assert.doesNotMatch(lineOn(CLI, s), new RegExp(s.statusWhenReopen))
    // The Codex desktop app keeps its own words: it runs once the app quits.
    assert.match(lineOn(SURFACE_IDS.codexApp, s), new RegExp(s.statusWhenReopen))
  }
})

test('codex-cli-resume: the card says the answer waits and runs once the Codex window is closed, in every language', () => {
  assert.equal(SURFACE_IDS.codexCli, CLI)
  for (const s of [EN, ZH_TW, ZH_CN]) {
    const text = routeText('reopen', true, 'codex', s, 'idle', undefined, SURFACE_IDS.codexCli)
    assert.equal(text, s.serveLineReopenCodexCli)
    assert.notEqual(text, s.serveLineReopenCodexApp)
    assert.notEqual(text, s.serveLineReopen)
  }
  assert.match(EN.serveLineReopenCodexCli, /waits here/)
  assert.match(EN.serveLineReopenCodexCli, /no time limit/)
  // With a recorded route, Send reaches the resume connection with the reopen line; never mid-turn.
  const one = { id: 'c-cli', agent: 'codex', session: THREAD, surface: CLI, turn: 'session', scope: 'session', expires: Date.now() + 60_000 }
  const idle = sendDecision(one.id, [one], [], () => 'idle', ROUTES, Date.now())
  assert.equal(idle.canSend, true)
  assert.equal(idle.line, 'reopen')
  assert.equal(sendDecision(one.id, [one], [], () => 'working', ROUTES, Date.now()).canSend, false)
  // The routes the board ships record this surface (live run of 2026-12-02), idle and ended, as its own record module does.
  for (const state of ['idle', 'ended']) {
    const shipped = sendDecision(one.id, [one], [], () => state, RECEIVER_ROUTES, Date.now())
    assert.deepEqual([shipped.canSend, shipped.line], [true, 'reopen'], state)
  }
  // A queued answer that moves between the two surfaces takes the line the routes give the surface it moves to.
  const live = RECEIVER_ROUTES.find(entry => entry.agent === 'codex' && entry.kind === 'live')
  assert.equal(CODEX_TERMINAL_LINES[SURFACE_IDS.codexDaemon], routeLine(live.routes.idle, SURFACE_IDS.codexDaemon))
  assert.equal(CODEX_TERMINAL_LINES[CLI], routeLine(live.routes.idle, CLI))
  for (const state of ['idle', 'ended']) {
    const own = cliRecord.routes[state]
    assert.deepEqual([own.line, own.record, own.surfaces], [routeLine(live.routes[state], CLI), routeRecord(live.routes[state], CLI), [CLI]], state)
  }
})

test('codex-cli-resume: an open, unknown or stale listing is never read as a closed window', async () => {
  // The resume receiver reads the daemon receiver: listed, attached, or unable to tell keeps the thread on the daemon route.
  for (const [name, listed, attached] of [['listed', true, []], ['cannot tell', undefined, []], ['attached', false, [THREAD]]]) {
    const r = receiver({ listed })
    r.daemon.attached = attached
    await r.app.tick()
    assert.equal(r.client.attached.size, 0, name)
    assert.equal(r.runs.length, 0, name)
    r.app.kill()
  }
  assert.equal(isDaemonsThread(null, THREAD), true, 'no daemon receiver at all')
  // The daemon receiver itself: no listing before it has a connection and has listed, none after a stop, and a listing older
  // than two ticks says nothing.
  const dir = mkdtempSync(join(tmpdir(), 'codex-cli-resume-'))
  let clock = 1000
  try {
    const d = mockDaemon(dir, 'stale', { loaded: [THREAD], person: join(dir, 'person-never') })
    const daemon = startCodexReceiver({ boardUrl: 'http://127.0.0.1:9/?t=synthetic', threads: () => [THREAD], executable: d.executable, env: d.env, tickMs: 100, now: () => clock, clients: async () => [] })
    assert.equal(daemon.isListed(THREAD), undefined, 'before any listing')
    await waitFor(() => daemon.isListed(THREAD) === false, 10_000, 'a fresh listing without the thread')
    clock += 201
    assert.equal(daemon.isListed(THREAD), undefined, 'a listing older than two ticks')
    await daemon.close()
    assert.equal(daemon.isListed(THREAD), undefined, 'after a stop')
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }) }
})

test('codex-cli-resume: a refused writer goes back queued and is tried again with no time limit', async () => {
  const r = receiver({ results: [writerHeld, writerHeld, writerHeld, answered] })
  const one = await attachedOne(r)
  for (const after of [0, 30_000, 31 * 60 * 1000]) {
    r.advance(after)
    assert.equal(await one.options.canReceive(), true, `${after / 60_000} minutes on`)
    const cb = callbacks()
    assert.equal(await deliverWith(one, cb), undefined)
    // A plain give-back: nothing was sent, and no clock starts, so the board never refuses it for its age (owner, 2026-11-29).
    assert.deepEqual(cb.said, ['starting', 'unsent'], `given back unsent, never begun (${after / 60_000} minutes on)`)
    r.advance(29_999)
    assert.equal(await one.options.canReceive(), false, 'waits for the retry')
    r.advance(1)
  }
  const last = callbacks()
  assert.equal(await deliverWith(one, last), `ACK ${NONCE} Blue it is.`)
  assert.deepEqual(last.said, ['starting', 'begin'])
  assert.equal(r.runs.length, 4)
  r.app.kill()
  // The board side: a message given back unsent from the resume surface keeps no clock, so it never expires as the app's does.
  const dir = mkdtempSync(join(tmpdir(), 'codex-cli-resume-'))
  try {
    const messaging = createMessaging(join(dir, 'messages'), false, { routes: ROUTES, stateOfSession: () => 'idle' })
    const conn = messaging.act('register', { agent: 'codex', session: THREAD, surface: CLI, turn: 'session', scope: 'session', unclaimed: true }, 1000)
    messaging.act('send', { id: 'AB-CLI-2', target: conn.id, turn: 'session', text: 'Synthetic answer' }, 1000)
    const nonce = messaging.act('poll', { connection: conn.id, secret: conn.secret, turn: 'session' }, 1001).messages[0].nonce
    messaging.act('receipt', { connection: conn.id, secret: conn.secret, id: 'AB-CLI-2', nonce, status: 'unsent' }, 1002)
    const later = 1002 + 2 * OPEN_LIMIT_MS
    const one = messaging.snapshot(later).messages.find(m => m.id === 'AB-CLI-2')
    assert.equal(one.status, 'queued')
    assert.equal(one.heldSince, undefined)
    assert.equal(isHeldTooLong(one, later), false)
    messaging.close?.()
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }) }
})

test('codex-cli-resume: the Codex desktop app keeps its 30-minute held limit', async () => {
  const client = fakeClient()
  const app = startCodexAppReceiver({ boardUrl: 'http://127.0.0.1:9/?t=synthetic', client, executable: EXE, tickMs: 60_000, sessions: () => [{ id: THREAD, dir: DIR }], stateOf: () => 'idle', env: {}, run: async () => writerHeld, giveBackWaitMs: 0 })
  await app.tick()
  const one = client.attached.get(THREAD)
  assert.equal(one.options.surface, SURFACE_IDS.codexApp)
  const cb = callbacks()
  await deliverWith(one, cb)
  assert.deepEqual(cb.said, ['starting', 'held'])
  assert.equal(isHeldTooLong({ heldSince: 0 }, OPEN_LIMIT_MS), true)
  // Its answers never move to a Codex terminal surface, so its clock stays with it.
  assert.equal(Object.hasOwn(CODEX_TERMINAL_LINES, SURFACE_IDS.codexApp), false)
  app.kill()
})

test('codex-cli-resume: never mid-turn, and a listing, a refused starting receipt or an ended session runs nothing', async () => {
  // A turn running, or a state the board cannot read: nothing is taken, and a claim that finds one gives it back unrun.
  {
    const r = receiver()
    const one = await attachedOne(r)
    r.state.set(THREAD, 'working')
    assert.equal(await one.options.canReceive(), false)
    const cb = callbacks()
    assert.equal(await deliverWith(one, cb), undefined)
    assert.deepEqual(cb.said, ['unsent'])
    r.app.kill()
  }
  // The daemon lists the thread again, or a turn starts, while the starting receipt is on its way: nothing is spawned.
  for (const change of ['listed', 'working']) {
    const r = receiver()
    const one = await attachedOne(r)
    const cb = callbacks()
    cb.starting = async () => { cb.said.push('starting'); if (change === 'listed') r.daemon.listed = true; else r.state.set(THREAD, 'working') }
    assert.equal(await deliverWith(one, cb), undefined, change)
    assert.deepEqual(cb.said, ['starting', 'unsent'], change)
    assert.equal(r.runs.length, 0, change)
    r.app.kill()
  }
  // A starting receipt the board does not take.
  {
    const r = receiver()
    const one = await attachedOne(r)
    const cb = callbacks()
    cb.starting = async () => { cb.said.push('starting'); throw new Error('DELIVERY_STARTED') }
    assert.equal(await deliverWith(one, cb), undefined)
    assert.deepEqual(cb.said, ['starting', 'unsent'])
    assert.equal(r.runs.length, 0)
    r.app.kill()
  }
  // A session that leaves the board's list (removed, or ended another way than by the daemon's unload, which stays listed:
  // tests/codex-cli-ended.test.mjs): let go, never resumed, and its retry wait is dropped.
  {
    let listed = [{ id: THREAD, dir: DIR }]
    const r = receiver({ sessions: () => listed, results: [writerHeld] })
    const one = await attachedOne(r)
    await deliverWith(one, callbacks())
    listed = []
    await r.app.tick()
    assert.equal(one.isClosed(), true)
    assert.equal(r.app.holds(THREAD), false)
    assert.equal(r.runs.length, 1)
    r.app.kill()
  }
})

test('codex-cli-resume: a run that may have reached the model without an ACK is uncertain and never run again', async () => {
  for (const [result, code] of [
    [{ ...answered, stdout: 'Blue it is.\n', stdoutHead: 'Blue it is.\n' }, 'ACK_REQUIRED'],
    [{ ...answered, stdout: 'ACK FFFFFF\nBlue.\n', stdoutHead: 'ACK FFFFFF\nBlue.\n' }, 'ACK_REQUIRED'],
    [{ ...answered, exitCode: 1, stdout: '', stdoutHead: '', stderr: 'Error: model request failed' }, 'TURN_NOT_COMPLETED'],
    [{ ...answered, exitCode: null, timedOut: true, stdout: '', stdoutHead: '' }, 'EXIT_TIMEOUT'],
    [{ ...writerHeld, isOutputOpen: true }, 'EXIT_FAILED'],
    [{ ...writerHeld, isStderrCut: true }, 'TURN_NOT_COMPLETED'],
  ]) {
    const r = receiver({ results: [result] })
    const one = await attachedOne(r)
    const cb = callbacks()
    await assert.rejects(deliverWith(one, cb), new RegExp(code))
    assert.deepEqual(cb.said, ['starting', 'begin'], code)
    r.app.kill()
  }
})

// A stand-in Codex: this Node, printing the ACK line first and then a reply longer than the 8,000 characters kept at the end of the output (#2486).
const longReply = (ack, characters) => ({ command: process.execPath, isShell: false, args: ['-e', `process.stdout.write(${JSON.stringify(ack)} + '\\n'); for (let n = 0; n < ${characters} / 11; n += 1) process.stdout.write('Blue it is\\n')`] })

test('codex-cli-resume: a reply of 9,000 characters with the right ACK on its first line is read, with the ACK in the part kept at the start (#2486)', async () => {
  const r = receiver({ run: (program, options) => runBackgroundProcess(longReply(`ACK ${NONCE}`, 9000), { cwd: options.cwd, maxWaitMs: 20_000 }) })
  const one = await attachedOne(r)
  const cb = callbacks()
  const reply = await deliverWith(one, cb)
  assert.ok(reply.startsWith(`ACK ${NONCE} Blue it is`), reply)
  assert.deepEqual(cb.said, ['starting', 'begin'])
  r.app.kill()
})

test('codex-cli-resume: a reply of 9,000 characters with no ACK, the wrong one, or the right one only as an example further down, is still uncertain (#2486)', async () => {
  for (const ack of ['Blue it is', 'ACK FFFFFF', `The line to send is:\n\`\`\`\nACK ${NONCE}\n\`\`\``]) {
    const r = receiver({ run: (program, options) => runBackgroundProcess(longReply(ack, 9000), { cwd: options.cwd, maxWaitMs: 20_000 }) })
    const one = await attachedOne(r)
    const cb = callbacks()
    await assert.rejects(deliverWith(one, cb), /ACK_REQUIRED/, ack)
    r.app.kill()
  }
})

test('codex-cli-resume: a missing folder or program runs nothing', async () => {
  {
    const r = receiver({ sessions: () => [{ id: THREAD, dir: DIR + '-synthetic-gone' }] })
    const cb = callbacks()
    await assert.rejects(deliverWith(await attachedOne(r), cb), /FOLDER_GONE/)
    assert.deepEqual(cb.said, [])
    assert.equal(r.runs.length, 0)
    r.app.kill()
  }
  {
    const r = receiver({ results: [{ started: false, exitCode: null, timedOut: false, spawnErrorCode: 'ENOENT', spawnErrorMessage: 'not found', stdout: '', stdoutHead: '', stderr: '' }] })
    const cb = callbacks()
    await assert.rejects(deliverWith(await attachedOne(r), cb), /COMMAND_MISSING/)
    assert.deepEqual(cb.said, ['starting'])
    r.app.kill()
  }
})

test('codex-cli-resume: a receiver stopped, killed or restarted during a run never runs it again', async () => {
  let release
  const r = receiver({ run: () => new Promise(done => { release = () => done(answered) }) })
  const one = await attachedOne(r)
  const cb = callbacks()
  const reply = deliverWith(one, cb)
  await settle()
  r.app.kill()
  await settle()
  assert.equal(one.isClosed(), true)
  // The turn has the answer already: it runs on, and the board counts it as sending until it ends.
  assert.equal(r.app.sending(), 1)
  assert.equal(r.app.holds(THREAD), true)
  release()
  assert.equal(await reply, `ACK ${NONCE} Blue it is.`)
  assert.equal(r.app.sending(), 0)
  // The board's side: a claim with a starting receipt and no answer reads uncertain at a restart and is never handed out again;
  // one still waiting, whose receiver let go as a stopping board's does, is kept with its text and taken over by the next one.
  const dir = mkdtempSync(join(tmpdir(), 'codex-cli-resume-'))
  try {
    const messages = join(dir, 'messages')
    let messaging = createMessaging(messages, false, { routes: ROUTES, stateOfSession: () => 'idle' })
    const conn = messaging.act('register', { agent: 'codex', session: THREAD, surface: CLI, turn: 'session', scope: 'session', unclaimed: true, marksStart: true }, 1000)
    messaging.act('send', { id: 'AB-CLI-RUN', target: conn.id, turn: 'session', text: 'Synthetic answer in flight' }, 1000)
    const nonce = messaging.act('poll', { connection: conn.id, secret: conn.secret, turn: 'session' }, 1001).messages[0].nonce
    messaging.act('receipt', { connection: conn.id, secret: conn.secret, id: 'AB-CLI-RUN', nonce, status: 'starting' }, 1002)
    const other = messaging.act('register', { agent: 'codex', session: OTHER, surface: CLI, turn: 'session', scope: 'session', unclaimed: true, marksStart: true }, 1003)
    messaging.act('send', { id: 'AB-CLI-WAIT', target: other.id, turn: 'session', text: 'Synthetic answer that waits' }, 1003)
    messaging.act('disconnect', { connection: other.id, secret: other.secret, turn: 'session' }, 1004)
    messaging.close?.()
    messaging = createMessaging(messages, false, { routes: ROUTES, stateOfSession: () => 'idle' })
    const again = messaging.act('register', { agent: 'codex', session: OTHER, surface: CLI, turn: 'session', scope: 'session', unclaimed: true, marksStart: true }, 1005)
    const after = messaging.snapshot(1006).messages
    assert.equal(after.find(m => m.id === 'AB-CLI-RUN').status, 'uncertain')
    const wait = after.find(m => m.id === 'AB-CLI-WAIT')
    assert.equal(wait.status, 'queued')
    assert.equal(wait.target, again.id)
    assert.equal(wait.text, 'Synthetic answer that waits')
    // Neither is handed out to the run's own session again.
    const repoll = messaging.act('register', { agent: 'codex', session: THREAD, surface: CLI, turn: 'session', scope: 'session', unclaimed: true, marksStart: true }, 1007)
    assert.deepEqual(messaging.act('poll', { connection: repoll.id, secret: repoll.secret, turn: 'session' }, 1008).messages, [])
    messaging.close?.()
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }) }
})

test('codex-cli-resume: the daemon receiver skips a thread the resume receiver holds', async () => {
  // The daemon lists the thread and nobody else has it: the daemon receiver attaches. While the resume receiver holds it, it does not.
  for (const isHeld of [true, false]) {
    await withHub(async f => {
      const d = f.daemon(`skip-${isHeld}`, { loaded: [THREAD] })
      const errors = []
      f.startDaemon(d, { isTaken: () => isHeld, onError: error => errors.push(error.message) })
      // The idle stand-in gets config/read once the tick is past the thread: skipped while held, registered when free (#2231).
      await waitFor(() => d.saw('config/read'), 10_000, 'daemon sample')
      const daemonConn = f.snapshot().connections.find(one => one.session === THREAD && one.surface === SURFACE_IDS.codexDaemon)
      assert.equal(daemonConn === undefined, isHeld, `held ${isHeld}`)
    })
  }
  // The resume receiver's own answer: attaching, attached, or with a run or receipt in flight, it holds the thread.
  let release
  const r = receiver({ run: () => new Promise(done => { release = () => done(answered) }) })
  assert.equal(r.app.holds(THREAD), false)
  const one = await attachedOne(r)
  assert.equal(r.app.holds(THREAD), true)
  const reply = processWith(one, callbacks(), async () => undefined)
  await settle()
  r.daemon.listed = true
  await r.app.tick()
  assert.equal(r.app.holds(THREAD), true, 'a run in flight keeps the thread, whatever the listing says')
  assert.equal(one.isClosed(), false)
  release()
  await reply
  await r.app.tick()
  assert.equal(one.isClosed(), true, 'let go once the run and its receipt are over')
  assert.equal(r.app.holds(THREAD), false)
  r.app.kill()
})

// A local board store and a server for it, the stand-in daemon, and both receivers wired as the board wires them.
const codexMock = fileURLToPath(new URL('./helpers/codex-daemon-mock.mjs', import.meta.url))
const waitFor = async (fn, ms = 15_000, label = 'condition') => {
  const limit = Date.now() + ms
  while (Date.now() < limit) {
    const value = await fn()
    if (value) return value
    await new Promise(done => setTimeout(done, 25))
  }
  throw new Error(`Timed out waiting for ${label}`)
}
const readCalls = log => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(line => line.trim() !== '').flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } }) : []
const mockDaemon = (dir, name, config) => {
  const sub = join(dir, name)
  mkdirSync(sub, { recursive: true })
  const file = join(sub, 'mock.json'), log = join(sub, 'rpc.log')
  writeFileSync(file, JSON.stringify({ log, status: 'idle', start: 'ack', turn: 'turn-busy', unloadDelay: 150, ...config }))
  return { executable: codexMock, env: { ...process.env, CODEX_MOCK_CONFIG: file, AGENT_BOARD_TEST_PID: String(process.pid) }, starts: () => readCalls(log).filter(one => one.method === 'turn/start').length, saw: method => readCalls(log).some(call => call.method === method) }
}
const withHub = async fn => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-cli-resume-'))
  const token = 'synthetic-2037-token'
  const messaging = createMessaging(join(dir, 'messages'), false, { stateOfSession: () => 'idle', routes: ROUTES })
  const started = []
  // A test's own hooks (#2487): before(action, body) runs before the board acts on a request and may hold it; after(action, body,
  // result, error) runs once it has, before its answer goes back. `seen` lists every request with the board's result or error.
  const hooks = {}, seen = []
  const server = createServer((req, res) => {
    if (req.headers['x-board-token'] !== token) { res.writeHead(403); return res.end('{}') }
    if (req.url === '/api/board' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ messaging: messaging.snapshot(Date.now()) }))
    }
    if (req.url?.startsWith('/api/messages/') && req.method === 'POST') {
      let raw = ''
      req.on('data', chunk => { raw += chunk })
      req.on('end', async () => {
        try {
          const action = req.url.slice('/api/messages/'.length), body = JSON.parse(raw || '{}')
          await hooks.before?.(action, body)
          let result, failure
          try { result = messaging.act(action, body, Date.now()) } catch (error) { failure = error }
          seen.push({ action, body, ...(failure === undefined ? { result } : { error: failure instanceof Error ? failure.message : 'ERROR' }) })
          await hooks.after?.(action, body, result, failure)
          if (failure !== undefined) throw failure
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(result))
        } catch (error) {
          const code = error instanceof Error ? error.message : 'ERROR'
          res.writeHead(code === 'MESSAGE_STORE_BUSY' ? 503 : 409, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: code }))
        }
      })
      return
    }
    res.writeHead(404); res.end('{}')
  })
  try {
    await new Promise(done => server.listen(0, '127.0.0.1', done))
    const { port } = server.address()
    const url = `http://127.0.0.1:${port}/?t=${token}`
    const snapshot = () => messaging.snapshot(Date.now())
    let daemonReceiver = null, resumeReceiver = null
    const startDaemon = (d, extra = {}) => {
      daemonReceiver = startCodexReceiver({ boardUrl: url, threads: () => [THREAD], executable: d.executable, env: d.env, tickMs: 100, pollMs: 200, unloadMs: 400, unloadMarginMs: 400, clients: async () => [], isTaken: id => resumeReceiver?.holds(id) === true, ...extra })
      started.push(() => daemonReceiver.close())
      return daemonReceiver
    }
    const startResume = run => {
      resumeReceiver = startCodexAppReceiver({ boardUrl: url, executable: EXE, tickMs: 100, pollMs: 200, retryMs: 300, surface: SURFACE_IDS.codexCli, sessions: () => [{ id: THREAD, dir: DIR }], stateOf: () => 'idle', isTaken: id => isDaemonsThread(daemonReceiver, id), run, env: {}, giveBackWaitMs: 0 })
      started.push(() => resumeReceiver.kill())
      return resumeReceiver
    }
    const send = (conn, id) => messaging.act('send', { id, target: conn.id, turn: 'session', text: 'Synthetic answer for a closed window' }, Date.now())
    const messageOf = id => snapshot().messages.find(one => one.id === id)
    // The connection the board has now. Its receiver may let go of it and register another while a test waits (a listing older
    // than two ticks, #2297), so a send after any wait looks it up again and goes out before anything else can run.
    const connectionOn = surface => waitFor(() => snapshot().connections.find(one => one.session === THREAD && one.surface === surface), 10_000, `${surface} connection`)
    await fn({ dir, snapshot, daemon: (name, config) => mockDaemon(dir, name, config), startDaemon, startResume, send, messageOf, connectionOn, receivers: () => ({ daemon: daemonReceiver, resume: resumeReceiver }), hooks, seen })
  } finally {
    for (const stop of started.reverse()) await Promise.resolve(stop()).catch(() => {})
    server.closeAllConnections?.()
    await new Promise(done => server.close(done))
    try { messaging.close?.() } catch {}
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }) } catch {}
  }
}
// A stand-in for Codex's resume run: it answers with the ACK line the prompt asks for, after `before` has run.
const ackRun = (runs, before = async () => answered) => async (program, options) => {
  runs.push({ program, options })
  const early = await before(runs.length)
  if (early !== answered) return early
  const nonce = /ACK ([0-9A-Za-z]+)/.exec(options.stdin ?? '')?.[1] ?? 'none'
  return { ...answered, stdout: `ACK ${nonce}\nok\n`, stdoutHead: `ACK ${nonce}\nok\n` }
}

// A closed window's two answers, one after the other, each with one background run. `between` runs once the first has its receipt.
const twoAnswers = async (f, { between = async () => undefined, ...daemon } = {}) => {
  // The window is closed: the stand-in daemon has the thread unloaded (no person, nobody subscribed), so it lists nothing.
  const d = f.daemon('closed', { loaded: [THREAD], person: join(f.dir, 'person-closed') })
  const runs = []
  f.startDaemon(d, daemon)
  const resume = f.startResume(ackRun(runs))
  const conn = await f.connectionOn(CLI)
  assert.equal(f.snapshot().connections.some(one => one.session === THREAD && one.surface === SURFACE_IDS.codexDaemon), false)
  f.send(conn, 'AB-CLI-CLOSED-1')
  // One open answer per session at a time: the board refuses a second until the first is settled.
  assert.throws(() => f.send(conn, 'AB-CLI-CLOSED-2'), /PAIR_BUSY/)
  await waitFor(() => f.messageOf('AB-CLI-CLOSED-1')?.status === 'acknowledged', 15_000, 'the first answer acknowledged')
  await between(resume, conn)
  f.send(await f.connectionOn(CLI), 'AB-CLI-CLOSED-2')
  await waitFor(() => f.messageOf('AB-CLI-CLOSED-2')?.status === 'acknowledged', 15_000, 'the second answer acknowledged')
  // One run per answer, one at a time, and nothing again on later ticks; the daemon started no turn.
  await new Promise(done => setTimeout(done, 600))
  assert.equal(runs.length, 2)
  const args = runs[0].program.command === EXE ? runs[0].program.args : runs[0].program.args.slice(1)
  assert.deepEqual(args, ['exec', 'resume', '--skip-git-repo-check', THREAD, '-'])
  assert.equal(runs[0].options.cwd, DIR)
  assert.equal(d.starts(), 0)
  assert.equal(resume.sending(), 0)
}

test('codex-cli-resume: a closed window\'s answer runs Codex\'s own resume command once, and its ACK is the receipt', { timeout: 30_000 }, () => withHub(f => twoAnswers(f)))

test('codex-cli-resume: a listing gone stale between two answers ends the connection, and the second answer runs once on the next one', { timeout: 30_000 }, () => withHub(async f => {
  // The daemon receiver's clock is put ahead, so its last listing is older than two of its ticks and no longer says that the
  // window is closed (#2297: a slow runner does the same). The resume receiver lets go at its next look, and registers again
  // once the daemon has listed.
  let ahead = 0
  await twoAnswers(f, {
    now: () => performance.now() + ahead,
    between: (resume, conn) => waitFor(async () => {
      ahead += 201
      await resume.tick()
      return !f.snapshot().connections.some(one => one.id === conn.id)
    }, 10_000, 'the first connection let go'),
  })
}))

test('codex-cli-resume: an open window keeps the daemon route and nothing is resumed', { timeout: 30_000 }, () => withHub(async f => {
  // The window is open: the stand-in daemon lists the thread for as long as the person's client is on it.
  const person = join(f.dir, 'person-open')
  writeFileSync(person, '')
  const d = f.daemon('open', { loaded: [THREAD], person })
  const runs = []
  f.startDaemon(d)
  f.startResume(ackRun(runs))
  const conn = await f.connectionOn(SURFACE_IDS.codexDaemon)
  f.send(conn, 'AB-CLI-OPEN')
  await waitFor(() => f.messageOf('AB-CLI-OPEN')?.status === 'acknowledged', 15_000, 'acknowledged by the daemon route')
  assert.equal(runs.length, 0)
  assert.equal(d.starts(), 1)
  assert.equal(f.snapshot().connections.some(one => one.session === THREAD && one.surface === CLI), false)
}))

test('codex-cli-resume: a window reopened while the answer waits hands it to the daemon route, and it is never resumed', { timeout: 30_000 }, () => withHub(async f => {
  const person = join(f.dir, 'person-reopen')
  const d = f.daemon('reopen', { loaded: [THREAD], person })
  const runs = []
  f.startDaemon(d)
  // Codex refuses the writer because the person opened the window again just then: nothing was sent.
  f.startResume(ackRun(runs, async () => { writeFileSync(person, ''); return writerHeld }))
  const conn = await f.connectionOn(CLI)
  f.send(conn, 'AB-CLI-REOPEN')
  await waitFor(() => f.messageOf('AB-CLI-REOPEN')?.status === 'acknowledged', 20_000, 'acknowledged once, by the daemon route')
  await new Promise(done => setTimeout(done, 600))
  assert.equal(runs.length, 1, 'the refused run only')
  assert.equal(d.starts(), 1, 'one daemon turn')
}))

test('codex-cli-resume: a window reopened during a run keeps the connection until the receipt, and the daemon does not attach meanwhile', { timeout: 30_000 }, () => withHub(async f => {
  const person = join(f.dir, 'person-during')
  const d = f.daemon('during', { loaded: [THREAD], person })
  const runs = []
  f.startDaemon(d)
  let sawDaemonAttach = false
  f.startResume(ackRun(runs, async () => {
    // The person opens the window while the turn runs; the daemon lists the thread, and its receiver must not take it.
    writeFileSync(person, '')
    await waitFor(() => f.receivers().daemon.isListed(THREAD) === true, 10_000, 'the daemon lists the thread again')
    await new Promise(done => setTimeout(done, 500))
    sawDaemonAttach = f.receivers().daemon.attached().includes(THREAD)
    return answered
  }))
  const conn = await f.connectionOn(CLI)
  f.send(conn, 'AB-CLI-DURING')
  await waitFor(() => f.messageOf('AB-CLI-DURING')?.status === 'acknowledged', 20_000, 'acknowledged by the run')
  assert.equal(sawDaemonAttach, false)
  // Once the receipt is in, the open window's thread goes to the daemon route; nothing ran twice.
  await f.connectionOn(SURFACE_IDS.codexDaemon)
  await new Promise(done => setTimeout(done, 400))
  assert.equal(runs.length, 1)
  assert.equal(d.starts(), 0)
  assert.equal(f.snapshot().connections.some(one => one.session === THREAD && one.surface === CLI), false)
  if (existsSync(person)) unlinkSync(person)
}))

test('codex-cli-resume: a window closed while the daemon route holds the answer hands it to the resume route, and it runs once', { timeout: 30_000 }, () => withHub(async f => {
  const person = join(f.dir, 'person-closing')
  writeFileSync(person, '')
  const d = f.daemon('closing', { loaded: [THREAD], person })
  const runs = []
  // The window has just been quit: the daemon still lists the thread, and its route waits out the unload delay (long here)
  // before it starts a turn, so the answer is still queued when the daemon unloads the thread.
  f.startDaemon(d, { unloadMs: 20_000, unloadMarginMs: 20_000 })
  f.startResume(ackRun(runs))
  const conn = await f.connectionOn(SURFACE_IDS.codexDaemon)
  const from = f.seen.length
  f.send(conn, 'AB-CLI-CLOSING')
  // The daemon route has asked the board for its messages twice since, and neither route started a turn with the answer. It may
  // hold the answer at this moment while it checks, so its status is not read here (#2489).
  await waitFor(() => f.seen.slice(from).filter(one => one.action === 'poll' && one.body.connection === conn.id && one.body.receive !== false && one.result !== undefined).length > 1, 10_000, 'two looks of the daemon route at its messages')
  assert.deepEqual([d.starts(), runs.length], [0, 0])
  // The daemon unloads the thread: its receiver lets go, and the resume receiver takes the answer over.
  unlinkSync(person)
  await waitFor(() => f.messageOf('AB-CLI-CLOSING')?.status === 'acknowledged', 20_000, 'acknowledged by the resume run')
  assert.equal(f.messageOf('AB-CLI-CLOSING').line, 'reopen')
  await new Promise(done => setTimeout(done, 400))
  assert.equal(runs.length, 1)
  assert.equal(d.starts(), 0)
}))

// #2487: the daemon receiver took the answer just as the window closed. The claim's check finds the thread unloaded and gives the
// answer back, and the background resume receiver takes it over. While `board` is 'unreadable', the daemon receiver's board read
// fails, so each of its ticks stops before it looks at the daemon: the claim's own check is the next listing asked for.
const closingWindow = (f, name) => {
  const person = join(f.dir, 'person-' + name), unload = join(f.dir, 'unload-' + name)
  writeFileSync(person, '')
  // unreadable: how many of the daemon receiver's board reads failed.
  const closing = { d: f.daemon(name, { loaded: [THREAD], person, unloadOnList: unload }), board: 'listed', claimAt: -1, unreadable: 0 }
  f.startDaemon(closing.d, { threads: () => { if (closing.board === 'unreadable') { closing.unreadable += 1; throw new Error('SYNTHETIC_BOARD_UNREADABLE') } return [THREAD] } })
  // The daemon receiver has the answer: the person quits the window as its check asks for the listing, so the daemon unloads the
  // thread, tells the receiver, and then answers with no thread. The receiver lets the thread go on that notice, and its goodbye
  // waits (in each test's hook) until the check's receipt has reached the board, which is where main's refusal lands. The poll's
  // answer waits here until a tick has found the board unreadable: ticks run one at a time (codex-receiver.mjs, tick), so a listing
  // an earlier tick had asked for has its answer by then, and the window closes on the listing the claim's check asks for.
  closing.onClaim = async (action, body, result, id) => {
    if (action !== 'poll' || closing.claimAt >= 0 || !result?.messages?.some(one => one.id === id)) return
    closing.claimAt = f.seen.length - 1
    closing.board = 'unreadable'
    const from = closing.unreadable
    await waitFor(() => closing.unreadable > from, 10_000, 'a tick that found the board unreadable')
    writeFileSync(unload, '')
  }
  return closing
}

test('an answer taken as its Codex window closed goes back and runs once in the background (#2487)', { timeout: 30_000 }, () => withHub(async f => {
  const id = 'AB-CLI-2487-CLOSED'
  const closing = closingWindow(f, 'closed-2487')
  const runs = []
  let back = null, card = null
  f.startResume(ackRun(runs))
  const conn = await f.connectionOn(SURFACE_IDS.codexDaemon)
  f.hooks.before = async (action, body) => {
    // A goodbye after the claim waits for the check's receipt, so that receipt reaches the board first, here as on main.
    if (action === 'disconnect' && closing.claimAt >= 0) await waitFor(() => back !== null, 10_000, 'the check\'s receipt').catch(() => undefined)
    // What the card reads once the answer is on the resume route, queued, before the resume receiver takes it.
    const shown = f.messageOf(id)
    if (action === 'poll' && card === null && shown?.status === 'queued' && shown.line === 'reopen' && shown.target === body.connection) card = messageStatus(shown, Date.now(), EN)?.line ?? ''
  }
  f.hooks.after = async (action, body, result) => {
    await closing.onClaim(action, body, result, id)
    if (action === 'receipt' && body.id === id && back === null) { back = { status: body.status, message: f.messageOf(id) }; closing.board = 'listed' }
  }
  f.send(conn, id)
  await waitFor(() => back !== null, 15_000, 'the check\'s receipt')
  assert.equal(back.status, 'unsent')
  assert.equal(back.message.status, 'queued')
  await waitFor(() => ['acknowledged', 'rejected'].includes(f.messageOf(id)?.status), 20_000, 'the answer settled')
  assert.equal(f.messageOf(id).status, 'acknowledged')
  assert.equal(f.messageOf(id).line, 'reopen')
  assert.ok(card?.startsWith(EN.statusQueued(EN.statusWhenBackground)), String(card))
  await new Promise(done => setTimeout(done, 400))
  assert.equal(runs.length, 1)
  assert.equal(closing.d.starts(), 0)
}))

test('an answer going back while the resume receiver takes its thread over runs once, by one receiver (#2487)', { timeout: 30_000 }, () => withHub(async f => {
  const id = 'AB-CLI-2487-TAKEOVER'
  const closing = closingWindow(f, 'takeover-2487')
  const runs = []
  let isHeld = false, receiptAt = -1, inGap
  const isResumeRegister = one => one.action === 'register' && one.body.surface === SURFACE_IDS.codexCli
  f.startResume(ackRun(runs))
  const conn = await f.connectionOn(SURFACE_IDS.codexDaemon)
  f.hooks.before = async (action, body) => {
    // The check's receipt is on its way: it reaches the board once the resume receiver, which the daemon receiver's fresh listings
    // now leave the thread to, has asked for it. The daemon receiver's goodbye waits behind the receipt.
    if (action === 'receipt' && body.id === id && !isHeld) {
      isHeld = true
      const from = f.seen.length
      closing.board = 'listed'
      await waitFor(() => f.seen.slice(from).some(isResumeRegister), 4000, 'the resume receiver asking for the thread').catch(() => undefined)
    }
    if (action === 'disconnect' && body.connection === conn.id) {
      await waitFor(() => receiptAt >= 0, 10_000, 'the check\'s receipt').catch(() => undefined)
      // The gap the board must keep shut: the answer is given back and the daemon receiver's connection still lives. The goodbye
      // waits, at most 2 s (the resume receiver asks every 100 ms), until the board has had a registration from the resume
      // receiver in that gap; the test reads below what the board answered it.
      if (inGap === undefined && receiptAt >= 0) {
        inGap = null
        await waitFor(() => f.seen.slice(receiptAt + 1).some(isResumeRegister), 2000, 'a resume registration after the give-back').catch(() => undefined)
        inGap = f.seen.slice(receiptAt + 1).find(isResumeRegister) ?? null
      }
    }
  }
  f.hooks.after = async (action, body, result) => {
    await closing.onClaim(action, body, result, id)
    if (action === 'receipt' && body.id === id && receiptAt < 0) receiptAt = f.seen.length - 1
  }
  f.send(conn, id)
  await waitFor(() => ['acknowledged', 'rejected'].includes(f.messageOf(id)?.status), 25_000, 'the answer settled')
  assert.equal(f.seen[receiptAt].body.status, 'unsent')
  assert.equal(f.messageOf(id).status, 'acknowledged')
  // The resume receiver was refused while the daemon receiver's connection lived: after the claim, before the receipt landed.
  const refused = f.seen.findIndex((one, at) => at > closing.claimAt && isResumeRegister(one) && one.error === 'TARGET_CLAIMED')
  assert.ok(refused > closing.claimAt && refused < receiptAt, `claim ${closing.claimAt}, refused ${refused}, receipt ${receiptAt}`)
  // In the gap between the give-back and the daemon receiver's goodbye, the resume receiver asked for the thread and was refused.
  assert.equal(inGap?.error, 'TARGET_CLAIMED')
  // The board had the daemon receiver's goodbye before the resume receiver's first registration that it took: the answer was
  // given back, then the daemon connection ended, then the resume receiver took the thread, in that order.
  const goodbye = f.seen.findIndex(one => one.action === 'disconnect' && one.body.connection === conn.id && one.error === undefined)
  const registered = f.seen.findIndex((one, at) => at > closing.claimAt && isResumeRegister(one) && one.error === undefined)
  assert.ok(receiptAt < goodbye && goodbye < registered, `receipt ${receiptAt}, goodbye ${goodbye}, registered ${registered}`)
  await new Promise(done => setTimeout(done, 400))
  assert.equal(runs.length, 1)
  assert.equal(closing.d.starts(), 0)
  assert.equal(f.messageOf(id).line, 'reopen')
}))
