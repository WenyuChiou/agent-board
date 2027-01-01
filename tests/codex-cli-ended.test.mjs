// An ended Codex terminal session (#2037, way 2): the Codex daemon runs SessionEnd when it unloads a closed window's thread, so
// the row reads ended at the moment only a background resume can reach it. An ended row whose end came from the daemon, whose
// history file is under `sessions` and names `codex-tui`, and which a fresh daemon listing leaves out, is resumed as #2054's
// idle row is. Each test is named in the case table on #2037. Synthetic data only: a temporary Codex home and board store, the
// stand-in daemon (tests/helpers/codex-daemon-mock.mjs) and a stand-in run, so no Codex program, Codex home or real board is
// touched.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { CLI, DAEMON, ENDED_OFF, OTHER, ROUTES, THREAD, candidate, mockDaemon, pause, readCalls, waitFor, withWorld } from './helpers/codex-ended.mjs'

const { EN } = await import('../hooks/strings-en.ts')
const { ZH_TW } = await import('../hooks/i18n.ts')
const { ZH_CN } = await import('../hooks/strings-zh-cn.ts')
const { confirmKey, confirmTask } = await import('../hooks/blocks.ts')
const { boardText } = await import('../hooks/board.ts')
const { boardDocument } = await import('../hooks/board-json.ts')
const { codexEvent, putCodexBlock } = await import('../hooks/codex.ts')
const { HOOK_VERSION, hookWorker } = await import('../hooks/hook-safety.ts')
const { messageStatus } = await import('../hooks/message-status.ts')
const { SURFACE_IDS, routeLine, sendDecision } = await import('../hooks/messaging.ts')
const { parseProgress } = await import('../hooks/parse.ts')
const { shownMessages } = await import('../hooks/queued-store.ts')
const { RECEIVER_ROUTES } = await import('../hooks/receiver-routes.ts')
const { rowReceipt, serveModel, servePage } = await import('../hooks/serve.ts')
const { createMessaging } = await import('../scripts/board-messaging.ts')
const { startServer } = await import('../scripts/board-serve.ts')
const { emptyQuestions, observeQuestions } = await import('../hooks/questions.ts')
const { buildView } = await import('../hooks/view.ts')
const appReceiver = await import('../scripts/codex-app-receiver.ts')
const { isDaemonsThread, startCodexAppReceiver } = appReceiver
const { startCodexReceiver } = await import('../scripts/codex-receiver.mjs')
const { openBoardView, pageDom } = await import('./e2e/lib/surfaces.mjs')
const { boardClient } = await import('../scripts/message-client.mjs')

const NONCE = 'AB12CD'
const EXE = process.platform === 'win32' ? 'C:\\synthetic\\codex.exe' : '/synthetic/codex'
const LEFT_MS = 10 * 60_000
const LANGUAGES = [['en', EN], ['zh-TW', ZH_TW], ['zh-CN', ZH_CN]]
const message = { id: 'AB-END-1', nonce: NONCE, prompt: `Synthetic board reply: Blue.\nReply with the line ACK ${NONCE} first.` }
const failed = stderr => ({ started: true, exitCode: 1, timedOut: false, spawnErrorCode: null, spawnErrorMessage: null, stdout: '', stdoutHead: '', stderr, hasStdout: false, isStderrCut: false, isOutputOpen: false })
const writerHeld = failed(`Error: thread/resume: thread/resume failed: thread ${THREAD} already has an active writer (code -32600)\n`)
const archivedLine = id => `Error: thread/resume: thread/resume failed: session ${id} is archived. Run \`codex unarchive ${id}\` to unarchive it first. (code -32600)`
const archivedRefusal = failed(`${archivedLine(THREAD)}\n`)
const answered = { started: true, exitCode: 0, timedOut: false, spawnErrorCode: null, spawnErrorMessage: null, stdout: `ACK ${NONCE}\nBlue it is.\n`, stdoutHead: `ACK ${NONCE}\nBlue it is.\n`, hasStdout: true, stderr: '', isStderrCut: false, isOutputOpen: false }

const settle = () => new Promise(done => setImmediate(done))
const ids = list => list.map(one => one.id)

const modelOf = (world, { s = EN, connections = [], messages = [], routes = ROUTES } = {}) =>
  serveModel(world.view(s), [], s, new Set(), false, { connections, mailboxes: [], messages }, false, { now: Date.now(), repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [] }, routes)
const rowOf = (model, id = THREAD) => {
  const row = [...model.stopped, ...model.idle, ...model.groups.flatMap(one => one.rows)].find(one => one.title === `Task ${id.slice(0, 4)}`)
  assert.ok(row, 'the row is on the board')
  return row
}
const connectionOf = (id = THREAD, surface = CLI) => ({ id: `conn-${id.slice(0, 4)}`, agent: 'codex', session: id, surface, turn: 'session', scope: 'session', expires: Date.now() + 60_000 })
const promisesNothing = (world, routes = ROUTES, connections = []) => {
  for (const [lang, s] of LANGUAGES) {
    const row = rowOf(modelOf(world, { s, routes, connections }))
    assert.equal(row.canSend, false, lang)
    assert.equal(row.delivery, undefined, lang)
    assert.equal(row.lineText, s.serveCodexResumePrompt, lang)
    assert.notEqual(row.send, 'connected', lang)
    assert.equal(row.hasCopyBox, false, lang)
  }
}

// A stand-in board client: attach() keeps what the receiver gave it, so a test can deliver a message the way the board would.
const fakeClient = (onAttach = () => undefined) => {
  const attached = new Map(), all = []
  return {
    attached, all,
    attach: async options => {
      if (!await options.verify()) throw new Error('HOST_NOT_CONNECTED')
      let isClosed = false
      const one = { options, closed: [], sending: 0, close: async how => { isClosed = true; one.closed.push(how ?? {}) }, isClosed: () => isClosed, isContested: () => false, isSending: () => one.sending > 0 }
      attached.set(options.session, one)
      all.push(options.session)
      onAttach(options.session)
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
// The resume receiver over the board's own listing, attached through a stand-in daemon receiver whose listing the test sets.
const receiver = (world, over = {}) => {
  const client = fakeClient(over.onAttach), runs = []
  let clock = 0
  const lists = world.lists()
  const daemon = { listed: 'listed' in over ? over.listed : false, attached: [], isListed: over.isListed ?? (() => daemon.listed) }
  const results = over.results ?? [answered]
  const app = startCodexAppReceiver({
    boardUrl: 'http://127.0.0.1:9/?t=synthetic', client, executable: EXE, tickMs: 60_000, retryMs: 30_000, surface: over.surface ?? CLI,
    sessions: over.sessions ?? (() => lists.cli(true)),
    stateOf: over.stateOf ?? (id => world.stateOf(id)),
    isTaken: id => isDaemonsThread({ attached: () => daemon.attached, isListed: daemon.isListed }, id),
    now: () => clock,
    run: over.run ?? (async (program, options) => { runs.push({ program, options }); return results[Math.min(runs.length - 1, results.length - 1)] }),
    giveBackWaitMs: 0, env: { PATH: 'synthetic' },
  })
  return { app, client, runs, daemon, lists, advance: ms => { clock += ms } }
}
const attachedOne = async (r, id = THREAD) => {
  await r.app.tick()
  const one = r.client.attached.get(id)
  assert.ok(one, 'attached')
  assert.equal(one.options.surface, CLI)
  return one
}

// A local board store and a server for it, the stand-in daemon, and both receivers wired as the board wires them.
const withHub = fn => withWorld(async world => {
  const token = 'synthetic-2037-token'
  const messaging = createMessaging(join(world.dir, 'messages'), false, { stateOfSession: (_agent, session) => world.stateOf(session), routes: ROUTES })
  const started = []
  const server = createServer((req, res) => {
    if (req.headers['x-board-token'] !== token) { res.writeHead(403); return res.end('{}') }
    if (req.url?.startsWith('/api/messages/') && req.method === 'POST') {
      let raw = ''
      req.on('data', chunk => { raw += chunk })
      req.on('end', () => {
        try {
          const result = messaging.act(req.url.slice('/api/messages/'.length), JSON.parse(raw || '{}'), Date.now())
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
    const url = `http://127.0.0.1:${server.address().port}/?t=${token}`
    const lists = world.lists()
    const snapshot = (at = Date.now()) => messaging.snapshot(at)
    const receivers = { daemon: null, resume: null }
    const threads = () => [...parseProgress(world.read()).flatMap(one => one.tasks).flatMap(one => one.auto !== null && one.auto.state !== 'ended' ? [one.auto.resume] : []), ...ids(lists.cli(true))]
    const startDaemon = (d, extra = {}) => {
      const one = receivers.daemon = startCodexReceiver({ boardUrl: url, threads, executable: d.executable, env: d.env, tickMs: 100, pollMs: 200, unloadMs: 400, unloadMarginMs: 400, clients: async () => [], isTaken: id => receivers.resume?.holds(id) === true, ...extra })
      started.push(() => one.close())
      return one
    }
    const startResume = (run, extra = {}) => {
      const one = receivers.resume = startCodexAppReceiver({ boardUrl: url, executable: EXE, tickMs: 100, pollMs: 200, retryMs: 300, surface: CLI, sessions: () => lists.cli(true), stateOf: id => world.stateOf(id), isTaken: id => isDaemonsThread(receivers.daemon, id), run, env: {}, giveBackWaitMs: 0, ...extra })
      started.push(() => one.kill())
      return one
    }
    const on = surface => snapshot().connections.find(one => one.session === THREAD && one.surface === surface)
    await fn({
      world, dir: world.dir, url, snapshot, receivers, startDaemon, startResume, on,
      daemon: (name, config) => mockDaemon(world.dir, name, config),
      send: (conn, id) => messaging.act('send', { id, target: conn.id, turn: 'session', text: 'Synthetic answer for an ended session' }, Date.now()),
      messageOf: id => snapshot().messages.find(one => one.id === id),
      connectionOn: surface => waitFor(() => on(surface), 10_000, `${surface} connection`),
    })
  } finally {
    for (const stop of started.reverse()) await Promise.resolve(stop()).catch(() => {})
    server.closeAllConnections?.()
    await new Promise(done => server.close(done))
    try { messaging.close?.() } catch {}
  }
})
// A stand-in for Codex's resume run: it answers with the ACK line the prompt asks for, after `before` has run.
const ackRun = (runs, before = async () => answered) => async (program, options) => {
  runs.push({ program, options })
  const early = await before(runs.length)
  if (early !== answered) return early
  const nonce = /ACK ([0-9A-Za-z]+)/.exec(options.stdin ?? '')?.[1] ?? 'none'
  return { ...answered, stdout: `ACK ${nonce}\nok\n`, stdoutHead: `ACK ${nonce}\nok\n` }
}
const argsOf = run => run.program.command === EXE ? run.program.args : run.program.args.slice(1)
// The board's store alone, with times a test names; connections are registered as the receivers register theirs.
const withStore = fn => withWorld(async world => {
  const open = () => createMessaging(join(world.dir, 'messages'), false, { routes: ROUTES, stateOfSession: (_agent, session) => world.stateOf(session) })
  let messaging = open()
  const store = {
    world,
    act: (...args) => messaging.act(...args),
    register: (surface, at, session = THREAD) => messaging.act('register', { agent: 'codex', session, surface, turn: 'session', scope: 'session', unclaimed: true, marksStart: true }, at),
    send: (conn, id, at, answers) => messaging.act('send', { id, target: conn.id, turn: 'session', text: `Synthetic words ${id}`, ...(answers === undefined ? {} : { answers }) }, at),
    poll: (conn, at) => messaging.act('poll', { connection: conn.id, secret: conn.secret, turn: 'session' }, at).messages,
    receipt: (conn, one, status, at) => messaging.act('receipt', { connection: conn.id, secret: conn.secret, id: one.id, nonce: one.nonce, status }, at),
    leave: (conn, at) => messaging.act('disconnect', { connection: conn.id, secret: conn.secret, turn: 'session' }, at),
    of: (id, at) => messaging.snapshot(at).messages.find(one => one.id === id),
    restart: () => { messaging.close?.(); messaging = open() },
  }
  try { await fn(store) } finally { try { messaging.close?.() } catch {} }
})

test('codex-cli-ended: an ended row\'s answer runs Codex\'s resume command once, and its ACK is the receipt', { timeout: 30_000 }, () => withHub(async f => {
  candidate(f.world)
  const d = f.daemon('ended')
  const runs = []
  let release
  const first = new Promise(done => { release = done })
  f.startDaemon(d)
  f.startResume(ackRun(runs, async count => { if (count === 1) await first; return answered }))
  const conn = await f.connectionOn(CLI)
  assert.equal(f.on(DAEMON), undefined)
  f.send(conn, 'AB-END-A')
  // One open answer per session: while the first is queued, and while its run lasts, a second send is refused with PAIR_BUSY.
  assert.throws(() => f.send(conn, 'AB-END-B'), /PAIR_BUSY/)
  await waitFor(() => runs.length === 1, 15_000, 'the first run under way')
  // Looked up again after each wait: a listing older than two ticks may have ended the first connection meanwhile (#2297).
  const running = await f.connectionOn(CLI)
  assert.throws(() => f.send(running, 'AB-END-B'), /PAIR_BUSY/)
  release()
  await waitFor(() => f.messageOf('AB-END-A')?.status === 'acknowledged', 15_000, 'the first answer acknowledged')
  f.send(await f.connectionOn(CLI), 'AB-END-B')
  await waitFor(() => f.messageOf('AB-END-B')?.status === 'acknowledged', 15_000, 'the second answer acknowledged')
  await pause(600)
  assert.equal(runs.length, 2, 'later ticks run nothing')
  assert.deepEqual(argsOf(runs[0]), ['exec', 'resume', '--skip-git-repo-check', THREAD, '-'])
  assert.equal(runs[0].options.cwd, f.dir)
  assert.equal(d.starts(), 0)
  assert.equal(messageStatus(f.messageOf('AB-END-A'), Date.now(), EN).state, 'read')
}))

test('codex-cli-ended: the daemon connection stays open while an ended row can still be resumed', { timeout: 30_000 }, () => withHub(async f => {
  candidate(f.world)
  // isListed also reads a listing a late tick left old as undefined (#2485), so open and closed are told from the stand-in's side:
  // a connection is one proxy process, which writes its number to pidFile and one `argv` line to its log.
  const pidFile = join(f.dir, 'kept.pid'), log = join(f.dir, 'kept', 'rpc.log')
  const daemon = f.startDaemon(f.daemon('kept', { pidFile }))
  const listings = () => readCalls(log).filter(one => one.method === 'thread/loaded/list').length
  const isOpen = () => { try { process.kill(Number(readFileSync(pidFile, 'utf8')), 0); return true } catch { return false } }
  await waitFor(() => daemon.isListed(THREAD) === false, 10_000, 'a listing with only an ended row')
  const before = listings()
  await waitFor(() => listings() >= before + 5, 10_000, 'listed again, ticks later')
  assert.equal(readCalls(log).filter(one => one.argv).length, 1, 'on the one connection')
  assert.equal(isOpen(), true, 'still connected')
  f.world.archive(THREAD)
  await waitFor(() => !isOpen(), 10_000, 'closed once no row can be resumed')
}))

test('codex-cli-ended: no connection, no listing or a stale listing never resumes an ended row', { timeout: 30_000 }, async () => {
  await withWorld(async world => {
    candidate(world)
    const r = receiver(world, { listed: undefined })
    await r.app.tick()
    assert.equal(r.client.all.length, 0)
    // A connection made on a fresh listing takes nothing once the listing cannot say, and lets go at the next tick.
    r.daemon.listed = false
    const one = await attachedOne(r)
    r.daemon.listed = undefined
    assert.equal(await one.options.canReceive(), false)
    const cb = callbacks()
    assert.equal(await deliverWith(one, cb), undefined)
    assert.deepEqual(cb.said, ['unsent'])
    await r.app.tick()
    assert.equal(one.isClosed(), true)
    assert.equal(r.runs.length, 0)
    r.daemon.listed = false
    const again = await attachedOne(r)
    assert.equal(await again.options.canReceive(), true)
    r.app.kill()
  })
  // A daemon that cannot be reached at all: no resume connection, so the card promises nothing.
  await withHub(async f => {
    candidate(f.world)
    const away = join(f.dir, 'away')
    writeFileSync(away, '')
    const runs = []
    f.startDaemon(f.daemon('unreachable', { away }), { onError: () => undefined })
    f.startResume(ackRun(runs))
    await pause(800)
    assert.equal(f.snapshot().connections.length, 0)
    assert.equal(runs.length, 0)
    promisesNothing(f.world, ROUTES, f.snapshot().connections)
  })
})

test('codex-cli-ended: a listed thread stays on the daemon route', { timeout: 30_000 }, () => withHub(async f => {
  f.world.row(THREAD, 'waiting')
  f.world.history(THREAD)
  const d = f.daemon('listed')
  d.open()
  const runs = []
  f.startDaemon(d)
  f.startResume(ackRun(runs))
  const conn = await f.connectionOn(DAEMON)
  f.send(conn, 'AB-END-LISTED')
  await waitFor(() => f.messageOf('AB-END-LISTED')?.status === 'acknowledged', 15_000, 'acknowledged by the daemon route')
  assert.equal(runs.length, 0)
  assert.equal(d.starts(), 1)
  // The row of a thread that is still listed is the daemon's when it reads ended, too.
  candidate(f.world)
  await pause(500)
  assert.equal(f.on(CLI), undefined)
  assert.equal(runs.length, 0)
}))

test('codex-cli-ended: an answer queued before the unload is handed to the resume side and runs once', { timeout: 30_000 }, () => withHub(async f => {
  f.world.row(THREAD, 'waiting')
  f.world.history(THREAD)
  const d = f.daemon('unload')
  d.open()
  const runs = [], seen = new Set()
  f.startDaemon(d, { unloadMs: 20_000, unloadMarginMs: 20_000 })
  f.startResume(ackRun(runs))
  const conn = await f.connectionOn(DAEMON)
  f.send(conn, 'AB-END-UNLOAD')
  await pause(500)
  assert.equal(f.messageOf('AB-END-UNLOAD').status, 'queued')
  // The daemon unloads the thread and runs SessionEnd at the same moment.
  d.shut()
  candidate(f.world)
  await waitFor(() => { const one = f.messageOf('AB-END-UNLOAD'); seen.add(one?.status); return one?.status === 'acknowledged' }, 20_000, 'acknowledged by the resume run')
  assert.equal(seen.has('rejected'), false)
  const one = f.messageOf('AB-END-UNLOAD')
  assert.equal(one.line, 'reopen')
  assert.equal(one.leftAt, undefined)
  await pause(400)
  assert.equal(runs.length, 1)
  assert.equal(d.starts(), 0)
}))

test('codex-cli-ended: an answer nobody can take over is refused by the leave rule with its text kept', { timeout: 30_000 }, async () => {
  // The unload's SessionEnd, and the daemon gone with it: no listing comes, so nothing takes the answer over, and it is not
  // refused at once as an answer of a session that ended is.
  await withHub(async f => {
    f.world.row(THREAD, 'waiting')
    f.world.history(THREAD)
    const away = join(f.dir, 'away'), pidFile = join(f.dir, 'daemon.pid')
    // A turn is running in the thread, so the daemon receiver claims nothing before the daemon is gone.
    const d = f.daemon('lost', { away, pidFile, status: 'active' })
    d.open()
    const runs = []
    f.startDaemon(d, { unloadMs: 20_000, unloadMarginMs: 20_000, onError: () => undefined })
    f.startResume(ackRun(runs))
    f.send(await f.connectionOn(DAEMON), 'AB-END-LOST')
    writeFileSync(away, '')
    candidate(f.world)
    process.kill(Number(readFileSync(pidFile, 'utf8')))
    await waitFor(() => typeof f.messageOf('AB-END-LOST')?.leftAt === 'number', 10_000, 'left queued')
    await pause(500)
    const left = f.messageOf('AB-END-LOST')
    assert.deepEqual([left.status, left.text], ['queued', 'Synthetic answer for an ended session'])
    assert.equal(f.on(CLI), undefined)
    const end = f.snapshot(left.leftAt + LEFT_MS).messages.find(one => one.id === 'AB-END-LOST')
    assert.deepEqual([end.status, end.error], ['rejected', 'DISCONNECTED'])
    assert.equal(runs.length, 0)
  })
  await withStore(async f => {
    const t = Date.now()
    f.world.row(THREAD, 'waiting')
    const daemon = f.register(DAEMON, t)
    f.send(daemon, 'AB-END-LEFT', t)
    candidate(f.world)
    f.leave(daemon, t + 1)
    // Its words stay in the board until the limit; then it reads not delivered, and the page that sent it still has them.
    const before = f.of('AB-END-LEFT', t + LEFT_MS)
    assert.equal(before.status, 'queued')
    assert.equal(before.text, 'Synthetic words AB-END-LEFT')
    const after = f.of('AB-END-LEFT', t + 1 + LEFT_MS)
    assert.deepEqual([after.status, after.error], ['rejected', 'DISCONNECTED'])
    assert.equal(rowReceipt('codex', THREAD, shownMessages({ messages: [{ ...after, nonce: '', hash: '' }] }), t + 1 + LEFT_MS, EN).receipt.shown.state, 'notDelivered')
    // Never run later, by a connection that comes after.
    let at = t + 2 + LEFT_MS
    const late = f.register(CLI, at)
    assert.deepEqual(f.poll(late, at += 1), [])
    // A refused writer keeps its connection, so no limit starts for it.
    f.send(late, 'AB-END-HELD', at += 1)
    const [claim] = f.poll(late, at += 1)
    f.receipt(late, claim, 'starting', at += 1)
    f.receipt(late, claim, 'unsent', at += 1)
    for (const end = at + 3 * LEFT_MS; at < end; at += 10_000) f.act('poll', { connection: late.id, secret: late.secret, turn: 'session', receive: false }, at)
    const held = f.of('AB-END-HELD', at)
    assert.equal(held.status, 'queued')
    assert.equal(held.leftAt, undefined)
    // The ended row's own line, which the resume side is sent on.
    assert.equal(held.line, 'reopen')
  })
})

test('codex-cli-ended: a later ended close waits for a close already under way, and the answer it left is still refused at the leave limit', { timeout: 30_000 }, () => withHub(async f => {
  // The daemon receiver's connection (an automatic receiver, `unclaimed`), with the real board client against the board.
  f.world.row(THREAD, 'waiting')
  const one = await boardClient(f.url).attach({
    agent: 'codex', session: THREAD, scope: 'session', turn: 'session', surface: DAEMON, unclaimed: true, marksStart: true, pollMs: 60_000,
    verify: async () => true, canReceive: async () => false, deliver: async () => '',
  })
  f.send(await f.connectionOn(DAEMON), 'AB-END-RACE')
  // The client closes the connection itself (a poll, a lost lease or lost ownership pass no `ended`), and while that goodbye is on
  // its way the receiver reads the session as ended (scripts/codex-receiver.mjs, `drop(thread, true)`).
  const first = one.close()
  const later = one.close({ ended: true })
  await later
  // The later call returns only once the board has the first goodbye: the connection is gone and the answer is left queued.
  assert.equal(f.on(DAEMON), undefined)
  const left = f.messageOf('AB-END-RACE')
  assert.equal(left.status, 'queued')
  assert.equal(typeof left.leftAt, 'number')
  await first
  // Its `ended` cannot reach the board after that (the board ended the connection), so the answer is not refused at once; it
  // is refused at the leave limit, as any answer an automatic receiver left is (#318), and never stays queued.
  const end = f.snapshot(left.leftAt + LEFT_MS).messages.find(message => message.id === 'AB-END-RACE')
  assert.deepEqual([end.status, end.error], ['rejected', 'DISCONNECTED'])
}))

// A board for the stop below: the real store behind a page server that can hold its first `/disconnect` until the test lets it
// through, and counts them. Its close is the board's own stop: server and store close and its process ends, so a request still
// held then is never answered and saves nothing.
const openStopHub = async (world, dir, isHeld = false) => {
  const token = 'synthetic-2037-stop'
  const messaging = createMessaging(dir, false, { stateOfSession: (_agent, session) => world.stateOf(session), routes: ROUTES })
  let isOpen = true, goodbyes = 0, release = () => undefined, onHeld = () => undefined
  const held = new Promise(done => { onHeld = done })
  const answer = (res, action, body) => {
    if (!isOpen) return
    try {
      const result = messaging.act(action, body, Date.now())
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      const code = error instanceof Error ? error.message : 'ERROR'
      res.writeHead(code === 'MESSAGE_STORE_BUSY' ? 503 : 409, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: code }))
    }
  }
  const server = createServer((req, res) => {
    if (req.headers['x-board-token'] !== token || !req.url?.startsWith('/api/messages/') || req.method !== 'POST') { res.writeHead(404); return res.end('{}') }
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      const action = req.url.slice('/api/messages/'.length), body = JSON.parse(raw || '{}')
      if (action === 'disconnect') goodbyes += 1
      if (action === 'disconnect' && isHeld) { isHeld = false; release = () => answer(res, action, body); onHeld(); return }
      answer(res, action, body)
    })
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  return {
    url: `http://127.0.0.1:${server.address().port}/?t=${token}`, held, goodbyes: () => goodbyes, release: () => release(),
    messageOf: id => messaging.snapshot(Date.now()).messages.find(one => one.id === id),
    connection: () => messaging.snapshot(Date.now()).connections.find(one => one.session === THREAD && one.surface === CLI),
    send: (conn, id, text) => messaging.act('send', { id, target: conn.id, turn: 'session', text }, Date.now()),
    close: async () => {
      if (!isOpen) return
      isOpen = false
      server.closeAllConnections?.()
      await new Promise(done => server.close(done))
      try { messaging.close?.() } catch {}
    },
  }
}

// Round 5's case (codex_803): the board stops while a connection the resume receiver has already let go of is still saying
// goodbye, an answer it never took queued on it. `byClient`: the board client closed the connection itself (it lost ownership
// at its poll: the daemon's listing named the thread again for a moment); otherwise the receiver's own look is closing it. The
// board's stop waits for the receiver's goodbyes for at most 1.5 s (scripts/board-serve.ts); the goodbye is let through 200 ms
// into it. The stop waits for it, so the board saves the leave, and the next board takes the answer with its words, once.
const stopWhileLeaving = byClient => withWorld(async world => {
  candidate(world)
  const lists = world.lists()
  const words = 'Kept while its goodbye was on its way.'
  const dir = join(world.dir, 'messages')
  const id = 'AB-END-LEAVING'
  let isTaken = false
  const firstRuns = [], runs = []
  const first = await openStopHub(world, dir, true)
  const r = startCodexAppReceiver({ boardUrl: first.url, executable: EXE, surface: CLI, tickMs: 60_000, pollMs: byClient ? 100 : 60_000, sessions: () => lists.cli(true), stateOf: one => world.stateOf(one), isTaken: () => isTaken, run: ackRun(firstRuns), env: {}, giveBackWaitMs: 0 })
  let next = null, r2 = null
  try {
    await r.tick()
    assert.deepEqual(r.attached(), [THREAD])
    const conn = first.connection()
    assert.ok(conn)
    // The daemon takes the thread back for a moment: the receiver lets go of it, with an answer queued that it never took.
    isTaken = true
    first.send(conn, id, words)
    // The board client's poll finds it no longer owns the session and closes it, then the receiver looks; or the receiver's look
    // closes it. Either way the goodbye is held, and the connection is no longer the receiver's.
    const looking = byClient ? first.held.then(() => r.tick()) : r.tick()
    await first.held
    await waitFor(() => r.attached().length === 0, 5000, 'let go')
    // The board's stop, as scripts/board-serve.ts makes it.
    const released = pause(200).then(() => first.release())
    await Promise.race([r.kill(), pause(1500)])
    await first.close()
    await released
    await looking
    assert.equal(first.goodbyes(), 1, 'one goodbye, never a second')
    assert.equal(firstRuns.length, 0)
    // The next board on the same store: the answer is still queued with its words, taken over and run once, its ACK the receipt.
    next = await openStopHub(world, dir)
    const kept = next.messageOf(id)
    assert.deepEqual([kept?.status, kept?.text], ['queued', words], 'kept for the next board')
    isTaken = false
    r2 = startCodexAppReceiver({ boardUrl: next.url, executable: EXE, surface: CLI, tickMs: 100, pollMs: 100, sessions: () => lists.cli(true), stateOf: one => world.stateOf(one), isTaken: () => false, run: ackRun(runs), env: {}, giveBackWaitMs: 0 })
    await waitFor(() => next.messageOf(id)?.status === 'acknowledged', 15_000, 'acknowledged by the next board')
    await pause(400)
    assert.equal(runs.length, 1, 'run once')
    assert.ok(runs[0].options.stdin.includes(words))
  } finally {
    await r.kill()
    await r2?.kill()
    await first.close()
    await next?.close()
  }
})

test('codex-cli-ended: a board that stops while the board client is still saying goodbye for a connection it closed itself waits for it, and the next board takes the answer once', { timeout: 30_000 }, () => stopWhileLeaving(true))

test('codex-cli-ended: a board that stops while the receiver is closing a connection at its look waits for that goodbye, and the next board takes the answer once', { timeout: 30_000 }, () => stopWhileLeaving(false))

test('codex-cli-ended: a thread listed again goes back to the daemon route and is never resumed', { timeout: 60_000 }, async () => {
  const reopened = withHub(async f => {
    // Nothing attached: the reopened window's thread is the daemon's, and the ended row asks for the reconnecting prompt first.
    candidate(f.world)
    const d = f.daemon('again')
    d.open()
    const runs = []
    f.startDaemon(d)
    f.startResume(ackRun(runs))
    const conn = await f.connectionOn(DAEMON)
    assert.equal(f.on(CLI), undefined)
    promisesNothing(f.world, ROUTES, [conn])
    assert.throws(() => f.send(conn, 'AB-END-EARLY'), /NO_RECORDED_ROUTE/)
    f.world.row(THREAD, 'waiting')
    f.send(conn, 'AB-END-AGAIN')
    await waitFor(() => f.messageOf('AB-END-AGAIN')?.status === 'acknowledged', 15_000, 'acknowledged by the daemon route')
    await pause(400)
    assert.equal(runs.length, 0)
    assert.equal(d.starts(), 1)
  })
  const waiting = withHub(async f => {
    // An answer waits on the resume side, and no run is in flight, when the window is opened again.
    candidate(f.world)
    const d = f.daemon('waiting')
    const runs = []
    f.startDaemon(d)
    f.startResume(ackRun(runs, async () => { d.open(); return writerHeld }))
    const conn = await f.connectionOn(CLI)
    f.send(conn, 'AB-END-WAIT')
    await waitFor(() => f.messageOf('AB-END-WAIT')?.status === 'acknowledged', 20_000, 'acknowledged by the daemon route')
    assert.equal(f.messageOf('AB-END-WAIT').line, 'afterWait')
    await pause(400)
    assert.equal(runs.length, 1, 'the refused run only')
    assert.equal(d.starts(), 1, 'one daemon turn')
  })
  await Promise.all([reopened, waiting])
})

test('codex-cli-ended: a listing, an archive or a turn seen right before the spawn runs nothing', async () => {
  for (const [what, change] of [
    ['listed', (_world, r) => { r.daemon.listed = true }],
    ['a listing that cannot say', (_world, r) => { r.daemon.listed = undefined }],
    ['archived', world => world.archive(THREAD)],
    ['deleted', world => world.remove(THREAD)],
    ['a turn', world => world.row(THREAD, 'working')],
    ['removed from the board', world => world.unrow(THREAD)],
    ['ended in process', world => world.row(THREAD, 'ended', { mark: false })],
  ]) await withWorld(async world => {
    candidate(world)
    const r = receiver(world)
    const one = await attachedOne(r)
    const cb = callbacks()
    cb.starting = async () => { cb.said.push('starting'); change(world, r) }
    assert.equal(await deliverWith(one, cb), undefined, what)
    assert.deepEqual(cb.said, ['starting', 'unsent'], what)
    assert.equal(r.runs.length, 0, what)
    r.app.kill()
  })
})

test('codex-cli-ended: a thread listed again during a run waits for the receipt', { timeout: 30_000 }, async () => {
  await withHub(async f => {
    candidate(f.world)
    const d = f.daemon('during')
    const runs = []
    let sawDaemon = false
    f.startDaemon(d)
    f.startResume(ackRun(runs, async () => {
      d.open()
      await waitFor(() => f.receivers.daemon.isListed(THREAD) === true, 10_000, 'the daemon lists the thread again')
      await pause(500)
      sawDaemon = f.receivers.daemon.attached().includes(THREAD)
      return answered
    }))
    const conn = await f.connectionOn(CLI)
    f.send(conn, 'AB-END-DURING')
    await waitFor(() => f.messageOf('AB-END-DURING')?.status === 'acknowledged', 20_000, 'acknowledged by the run')
    assert.equal(sawDaemon, false)
    await f.connectionOn(DAEMON)
    assert.equal(runs.length, 1)
    assert.equal(d.starts(), 0)
  })
  // Archived, deleted, removed or done during the run: the connection is kept until the receipt, and nothing runs again.
  for (const [what, change] of [
    ['archived', world => world.archive(THREAD)], ['deleted', world => world.remove(THREAD)],
    ['removed', world => world.unrow(THREAD)], ['done', world => world.row(THREAD, 'done', { mark: true })],
  ]) for (const result of [answered, { ...answered, stdout: 'Blue it is.\n', stdoutHead: 'Blue it is.\n' }]) await withWorld(async world => {
    candidate(world)
    let release, count = 0
    const r = receiver(world, { run: () => { count += 1; return new Promise(done => { release = () => done(result) }) } })
    const one = await attachedOne(r)
    const cb = callbacks()
    const reply = deliverWith(one, cb)
    await settle()
    change(world)
    await r.app.tick()
    assert.equal(one.isClosed(), false, what)
    assert.equal(r.app.holds(THREAD), true, what)
    release()
    if (result === answered) assert.equal(await reply, `ACK ${NONCE} Blue it is.`, what)
    else await assert.rejects(reply, /ACK_REQUIRED/, what)
    assert.deepEqual(cb.said, ['starting', 'begin'], what)
    await r.app.tick()
    assert.equal(one.isClosed(), true, what)
    assert.equal(count, 1, what)
    r.app.kill()
  })
})

test('codex-cli-ended: an archived thread is skipped and its card promises nothing', () => withWorld(async world => {
  candidate(world)
  world.archive(THREAD)
  const r = receiver(world)
  await r.app.tick()
  assert.equal(r.client.all.length, 0)
  promisesNothing(world)
  r.app.kill()
}))

test('codex-cli-ended: archiving is looked up again at attach and right before a run', async () => {
  // Read once as not archived, its metadata kept; the archive is seen at the next look all the same.
  await withWorld(async world => {
    candidate(world)
    const lists = world.lists()
    assert.deepEqual(ids(lists.cli(true)), [THREAD])
    world.archive(THREAD)
    assert.deepEqual(lists.cli(true), [])
  })
  // Archived after the tick's listing and before its own attach.
  await withWorld(async world => {
    candidate(world, OTHER, { updated: Date.now() - 1000 })
    candidate(world)
    const r = receiver(world, { onAttach: id => { if (id === OTHER) world.archive(THREAD) } })
    await r.app.tick()
    assert.deepEqual(r.client.all, [OTHER])
    r.app.kill()
  })
  // Archived after the attach and before the claim: nothing is spawned, and the next tick lets go.
  await withWorld(async world => {
    candidate(world)
    const r = receiver(world)
    const one = await attachedOne(r)
    world.archive(THREAD)
    const cb = callbacks()
    assert.equal(await deliverWith(one, cb), undefined)
    assert.deepEqual(cb.said.at(-1), 'unsent')
    assert.equal(r.runs.length, 0)
    await r.app.tick()
    assert.equal(one.isClosed(), true)
    r.app.kill()
  })
})

test('codex-cli-ended: an answer waiting for a thread that is archived, deleted or removed is refused as not sent', { timeout: 60_000 }, async () => {
  const done = world => {
    const text = world.read(), task = parseProgress(text)[0].tasks[0]
    const next = confirmTask(text, { project: 'Synthetic', title: task.title, line: task.line, session: task.auto.session, expected: confirmKey('Synthetic', task, 1) }, Date.now(), EN)
    assert.ok(next, 'the board marks the ended task done')
    world.write(next.text)
  }
  // Each in its own store and Codex home, side by side.
  await Promise.all([['archived', world => world.archive(THREAD)], ['deleted', world => world.remove(THREAD)], ['removed', world => world.unrow(THREAD)], ['done', done]].map(([what, change]) => withHub(async f => {
    candidate(f.world)
    const runs = []
    f.startDaemon(f.daemon('gone'))
    // Codex refuses the writer once, so the answer waits on the resume side with no run in flight.
    f.startResume(ackRun(runs, async () => writerHeld), { retryMs: 60_000 })
    const conn = await f.connectionOn(CLI)
    f.send(conn, 'AB-END-GONE')
    await waitFor(() => runs.length === 1 && f.messageOf('AB-END-GONE')?.status === 'queued', 10_000, 'given back')
    change(f.world)
    await waitFor(() => f.on(CLI) === undefined, 10_000, `let go (${what})`)
    await pause(300)
    const left = f.messageOf('AB-END-GONE')
    assert.deepEqual([left.status, left.text], ['queued', 'Synthetic answer for an ended session'], what)
    const end = f.snapshot(Date.now() + LEFT_MS).messages.find(one => one.id === 'AB-END-GONE')
    assert.deepEqual([end.status, end.error], ['rejected', 'DISCONNECTED'], what)
    assert.equal(runs.length, 1, what)
  })))
})

test('codex-cli-ended: Codex\'s own archived refusal sent nothing and is not retried', async () => {
  await withWorld(async world => {
    candidate(world)
    const r = receiver(world, { results: [archivedRefusal] })
    const one = await attachedOne(r)
    const cb = callbacks()
    assert.equal(await deliverWith(one, cb), undefined)
    assert.deepEqual(cb.said, ['starting', 'unsent'])
    assert.equal(await one.options.canReceive(), false)
    // Let go at once, whatever the file's place says, so the board's leave rule counts for the answer.
    await r.app.tick()
    assert.equal(one.isClosed(), true)
    r.advance(29_999)
    await r.app.tick()
    assert.deepEqual([r.client.all.length, r.runs.length], [1, 1])
    // Archived for good, its file leaves `sessions`: nothing is tried again, however long it waits.
    world.archive(THREAD)
    r.advance(10 * 60_000)
    await r.app.tick()
    await r.app.tick()
    assert.deepEqual([r.client.all.length, r.runs.length], [1, 1])
    r.app.kill()
  })
  // Only that line, whole and for this conversation, on a run that failed and printed nothing, counts.
  const { isArchivedRefusal } = appReceiver
  assert.equal(typeof isArchivedRefusal, 'function')
  assert.equal(isArchivedRefusal(archivedRefusal, THREAD), true)
  assert.equal(isArchivedRefusal({ ...archivedRefusal, stderr: `a log line\n${archivedLine(THREAD)}\n\n` }, THREAD), true)
  for (const other of [
    failed(`${archivedLine(OTHER)}\n`), failed(`${archivedLine(THREAD)} \n`), failed(`${archivedLine(THREAD)}\nmore\n`), failed(archivedLine(THREAD).replace('Error: ', '')),
    failed(archivedLine(THREAD).replace(' (code -32600)', '')), { ...archivedRefusal, exitCode: 0 }, { ...archivedRefusal, exitCode: null }, { ...archivedRefusal, timedOut: true },
    { ...archivedRefusal, stdout: 'x', hasStdout: true }, { ...archivedRefusal, hasStdout: undefined }, { ...archivedRefusal, isStderrCut: true }, { ...archivedRefusal, isOutputOpen: true }, { ...archivedRefusal, started: false }, writerHeld,
  ]) assert.equal(isArchivedRefusal(other, THREAD), false, JSON.stringify(other))
  // The Codex desktop app's route reads it as any other failure, as before.
  await withWorld(async world => {
    const r = receiver(world, { results: [archivedRefusal], surface: SURFACE_IDS.codexApp, sessions: () => [{ id: THREAD, dir: world.dir }], stateOf: () => 'idle' })
    await r.app.tick()
    await assert.rejects(deliverWith(r.client.attached.get(THREAD), callbacks()), /TURN_NOT_COMPLETED/)
    r.app.kill()
  })
})

test('codex-cli-ended: a thread unarchived between two looks gets its message box back', () => withWorld(async world => {
  candidate(world)
  // Archived after the last look and unarchived before the next one, so no look ever saw its file gone.
  const r = receiver(world, { results: [archivedRefusal, answered] })
  const first = await attachedOne(r)
  await deliverWith(first, callbacks())
  await r.app.tick()
  assert.equal(first.isClosed(), true)
  r.advance(29_999)
  await r.app.tick()
  assert.equal(r.client.all.length, 1, 'not looked at again before the wait is over')
  r.advance(1)
  const again = await attachedOne(r)
  assert.notEqual(again, first)
  assert.equal(await deliverWith(again, callbacks()), `ACK ${NONCE} Blue it is.`)
  assert.equal(r.runs.length, 2)
  r.app.kill()
}))

test('codex-cli-ended: an unarchived thread can be resumed again', async () => {
  await withWorld(async world => {
    candidate(world)
    const r = receiver(world, { results: [archivedRefusal, answered] })
    const first = await attachedOne(r)
    await deliverWith(first, callbacks())
    world.archive(THREAD)
    await r.app.tick()
    assert.equal(first.isClosed(), true)
    world.unarchive(THREAD)
    world.advance(60_000)
    const again = await attachedOne(r)
    assert.notEqual(again, first)
    assert.equal(await deliverWith(again, callbacks()), `ACK ${NONCE} Blue it is.`)
    assert.equal(r.runs.length, 2)
    r.app.kill()
  })
  // The answer refused meanwhile stays refused.
  await withStore(async f => {
    const t = Date.now()
    candidate(f.world)
    const conn = f.register(CLI, t)
    f.send(conn, 'AB-END-OLD', t)
    f.leave(conn, t + 1)
    assert.equal(f.of('AB-END-OLD', t + 1 + LEFT_MS).status, 'rejected')
    const again = f.register(CLI, t + 2 + LEFT_MS)
    assert.deepEqual(f.poll(again, t + 3 + LEFT_MS), [])
    assert.equal(f.of('AB-END-OLD', t + 4 + LEFT_MS).status, 'rejected')
  })
})

// The board's own reporter, as the hook's words reach it: the events, then the row it writes.
const OWNER = createHash('sha256').update(`codex:${THREAD}`).digest('hex')
const START = ['SessionStart'], PROMPT = ['UserPromptSubmit', { turn_id: 'turn-1' }], STOP = ['Stop', { turn_id: 'turn-1' }]
const UNLOAD = ['SessionEnd', { daemon_end: true }]
const put = (world, ...events) => {
  let report = null
  for (const [index, [name, extra = {}]] of events.entries()) report = { ...codexEvent(report, { session_id: THREAD, hook_event_name: name, ...extra }, new Date(Date.now() - 60_000 + index * 1000).toISOString(), EN), agent: 'codex' }
  world.write(putCodexBlock('## Synthetic\n', { ...report, project: 'Synthetic', title: `Task ${THREAD.slice(0, 4)}` }, OWNER))
  return parseProgress(world.read())[0].tasks[0].auto
}

test('codex-cli-ended: an end that was not the daemon\'s is not resumed', () => withWorld(async world => {
  world.history(THREAD)
  // The daemon's SessionEnd marks the row, and the mark is in the board's file, so a board start reads it too.
  const ended = put(world, START, PROMPT, STOP, UNLOAD)
  assert.deepEqual([ended.state, ended.isDaemonEnd], ['ended', true])
  assert.deepEqual(ids(world.lists().cli(true)), [THREAD])
  // An in-process /exit's SessionEnd has no such mark, also after a daemon's end and a reopened window.
  for (const events of [[START, PROMPT, STOP, ['SessionEnd']], [START, PROMPT, STOP, UNLOAD, START, ['SessionEnd']]]) {
    const own = put(world, ...events)
    assert.deepEqual([own.state, own.isDaemonEnd], ['ended', undefined])
    assert.deepEqual(world.lists().cli(true), [])
  }
  // A session that is open again, or the end of the board's own run, has no mark either.
  for (const last of [START, ['UserPromptSubmit', { turn_id: 'turn-2' }], ['SessionEnd', { daemon_end: true, background_turn: true }]]) {
    const open = put(world, START, PROMPT, STOP, UNLOAD, last)
    assert.deepEqual([open.state === 'ended', open.isDaemonEnd], [false, undefined], last[0])
  }
  // A hook event that has to wait is queued with the mark that the variable was there, not with its value.
  const root = join(world.dir, '.agent-board'), script = join(root, 'stand-in.mjs'), worker = join(root, 'hook.mjs')
  mkdirSync(root)
  writeFileSync(script, `globalThis.AGENT_BOARD = {"hookVersion":${HOOK_VERSION},"x":1}\nprocess.exit(0)\n`)
  writeFileSync(worker, hookWorker(world.dir, script, 'const isBoardRequest = () => false; const isDeliveryRequest = () => false;'))
  const queuedEnv = value => {
    const queued = spawnSync(process.execPath, [worker, '--hook-version', String(HOOK_VERSION), '--hook-event', 'SessionEnd', '--hook-deadline', String(Date.now() - 1), '--codex-event', '--agent', 'codex', '--progress-file', world.progress], {
      cwd: world.dir, encoding: 'utf8', windowsHide: true, timeout: 10_000, env: { ...process.env, CODEX_DAEMON_SHUTDOWN_SOCKET: value }, input: JSON.stringify({ session_id: THREAD, hook_event_name: 'SessionEnd' }),
    })
    assert.equal(queued.status, 0, queued.stderr)
    const raw = readdirSync(join(root, 'pending')).filter(name => name.endsWith('.raw.json'))
    assert.equal(raw.length, 1)
    const file = join(root, 'pending', raw[0]), env = JSON.parse(readFileSync(file, 'utf8')).env
    unlinkSync(file)
    return env
  }
  assert.equal(queuedEnv('synthetic-private-place').CODEX_DAEMON_SHUTDOWN_SOCKET, '1')
  // An empty value is no daemon's, as the hook read at once tells it: queued, it is not turned into the mark.
  assert.equal(queuedEnv('').CODEX_DAEMON_SHUTDOWN_SOCKET, undefined)
  // The card of a row with no mark.
  world.row(THREAD, 'ended', { mark: false })
  const r = receiver(world)
  await r.app.tick()
  assert.equal(r.client.all.length, 0)
  promisesNothing(world)
  r.app.kill()
}))

test('codex-cli-ended: a newer ordinary end of the same session is not resumed', () => withWorld(async world => {
  world.history(THREAD)
  // Two blocks of one Codex session: the card shows the newer one, and the receiver reads the same one.
  const block = (short, state, at, mark) => `<!-- auto session=${short} agent=codex source=codex-local state=${state} updated=${new Date(at).toISOString()} resume=${THREAD}${mark ? ' endedby=daemon' : ''} -->\n### Task ${THREAD.slice(0, 4)}\n- [ ] Next step\n<!-- /auto session=${short} -->`
  const t = Date.now() - 120_000
  world.write(`## Synthetic\n${block('aaaaaaaa', 'ended', t, true)}\n${block('bbbbbbbb', 'ended', t + 60_000, false)}\n`)
  assert.deepEqual(world.lists().cli(true), [], 'the newer block ended on its own')
  const r = receiver(world)
  await r.app.tick()
  assert.equal(r.client.all.length, 0)
  promisesNothing(world)
  r.app.kill()
  // The other way round, the newer block is the daemon's end: resumed.
  world.write(`## Synthetic\n${block('aaaaaaaa', 'ended', t, false)}\n${block('bbbbbbbb', 'ended', t + 60_000, true)}\n`)
  assert.deepEqual(ids(world.lists().cli(true)), [THREAD])
}))

test('codex-cli-ended: the old session of a /new is resumed like a closed window', () => withWorld(async world => {
  // The old session is ended by the daemon's unload; the new one is in the open window.
  candidate(world)
  world.row(OTHER, 'waiting')
  world.history(OTHER)
  const r = receiver(world, { isListed: id => id === OTHER })
  await r.app.tick()
  assert.deepEqual(r.client.all, [THREAD])
  const before = world.read()
  assert.equal(await deliverWith(r.client.attached.get(THREAD), callbacks()), `ACK ${NONCE} Blue it is.`)
  assert.equal(argsOf(r.runs[0])[3], THREAD)
  assert.equal(world.read(), before, 'the new session\'s row is untouched')
  r.app.kill()
}))

test('codex-cli-ended: a closed window with no SessionEnd keeps the #2054 route', () => withWorld(async world => {
  world.row(THREAD, 'waiting')
  world.history(THREAD)
  const r = receiver(world, { listed: undefined })
  await r.app.tick()
  assert.equal(r.client.all.length, 0, 'with no daemon connection nothing is resumed')
  r.daemon.listed = false
  const one = await attachedOne(r)
  assert.equal(await deliverWith(one, callbacks()), `ACK ${NONCE} Blue it is.`)
  // With the ended rows off (no record), the idle rows are listed as before.
  assert.deepEqual(ids(r.lists.cli(false)), [THREAD])
  r.app.kill()
}))

test('codex-cli-ended: the run\'s own hooks never end, re-run or strand the row', { timeout: 30_000 }, () => withHub(async f => {
  f.world.history(THREAD)
  const chain = [START, PROMPT, STOP, UNLOAD]
  put(f.world, ...chain)
  const runs = [], states = [], held = new Set()
  f.startDaemon(f.daemon('hooks'))
  f.startResume(ackRun(runs, async () => {
    for (const event of [START, ['UserPromptSubmit', { turn_id: `run-${runs.length}` }], ['Stop', { turn_id: `run-${runs.length}` }], ['SessionEnd', { background_turn: true }]]) {
      chain.push(event)
      put(f.world, ...chain)
      states.push(f.world.stateOf(THREAD))
      await pause(200)
      held.add(f.on(CLI)?.id)
    }
    return answered
  }))
  const conn = await f.connectionOn(CLI)
  f.send(conn, 'AB-END-HOOKS')
  await waitFor(() => f.messageOf('AB-END-HOOKS')?.status === 'acknowledged', 20_000, 'acknowledged')
  assert.deepEqual(states, ['idle', 'working', 'idle', 'idle'])
  // The run's own: before it starts, a listing older than two ticks may end the one the answer was sent on (#2297).
  assert.equal(held.size, 1, 'the one connection is kept through the run')
  assert.equal(held.has(undefined), false, 'and there is one all along')
  await pause(500)
  assert.equal(runs.length, 1)
  // The row waits, so a second answer goes by the #2054 route, once.
  f.send(await f.connectionOn(CLI), 'AB-END-HOOKS-2')
  await waitFor(() => f.messageOf('AB-END-HOOKS-2')?.status === 'acknowledged', 20_000, 'the second acknowledged')
  await pause(400)
  assert.equal(runs.length, 2)
}))

test('codex-cli-ended: a daemon or board restart never runs an answer twice', { timeout: 60_000 }, async () => {
  // The daemon restarts while an answer waits: unknown until the new one has listed.
  await withHub(async f => {
    candidate(f.world)
    const runs = []
    f.startDaemon(f.daemon('first'))
    f.startResume(ackRun(runs, async count => count === 1 ? writerHeld : answered), { retryMs: 900 })
    f.send(await f.connectionOn(CLI), 'AB-END-DAEMON')
    await waitFor(() => runs.length === 1, 10_000, 'the refused run')
    await f.receivers.daemon.close()
    await waitFor(() => f.on(CLI) === undefined, 10_000, 'let go with no listing')
    await pause(1100)
    assert.equal(runs.length, 1, 'nothing runs while the listing is unknown')
    assert.equal(f.messageOf('AB-END-DAEMON').status, 'queued')
    f.startDaemon(f.daemon('second'))
    await waitFor(() => f.messageOf('AB-END-DAEMON')?.status === 'acknowledged', 15_000, 'acknowledged once')
    await pause(400)
    assert.equal(runs.length, 2, 'the refused run and one that answered')
  })
  // The board restarts: a queued answer is taken over once, and a claim that said `starting` is never run again.
  await withStore(async f => {
    const t = Date.now()
    candidate(f.world)
    candidate(f.world, OTHER)
    assert.equal(f.world.lists().cli(true).length, 2)
    const waits = f.register(CLI, t), runs = f.register(CLI, t, OTHER)
    f.send(waits, 'AB-END-WAITS', t)
    f.send(runs, 'AB-END-RUNS', t)
    const [claim] = f.poll(runs, t + 1)
    f.receipt(runs, claim, 'starting', t + 2)
    f.leave(waits, t + 3)
    f.world.archive(OTHER)
    f.restart()
    // Nothing is carried over: the new board looks the files up afresh.
    assert.deepEqual(ids(f.world.lists().cli(true)), [THREAD])
    const again = f.register(CLI, t + 4)
    const [taken] = f.poll(again, t + 5)
    assert.deepEqual([taken.id, taken.text], ['AB-END-WAITS', 'Synthetic words AB-END-WAITS'])
    assert.deepEqual(f.poll(again, t + 6), [])
    assert.equal(f.of('AB-END-RUNS', t + 6).status, 'uncertain')
    assert.deepEqual(f.poll(f.register(CLI, t + 7, OTHER), t + 8), [])
  })
})

test('codex-cli-ended: two ticks or two receivers never both take an ended row', async () => {
  await withWorld(async world => {
    candidate(world)
    let release
    const r = receiver(world, { run: () => new Promise(done => { release = () => done(answered) }) })
    await Promise.all([r.app.tick(), r.app.tick()])
    assert.deepEqual(r.client.all, [THREAD])
    assert.equal(r.app.holds(THREAD), true, 'the daemon receiver skips a thread this one holds')
    const one = r.client.attached.get(THREAD)
    const second = callbacks()
    const reply = deliverWith(one, callbacks())
    await settle()
    // The listing flips while a run is in flight, and a second claim comes in: neither starts another run.
    r.daemon.listed = true
    await Promise.all([r.app.tick(), r.app.tick()])
    assert.equal(await one.options.canReceive(), false)
    assert.equal(await deliverWith(one, second), undefined)
    assert.deepEqual(second.said, ['unsent'])
    assert.equal(r.app.holds(THREAD), true)
    release()
    await reply
    r.app.kill()
    // A thread the daemon receiver is attached to is not attached here.
    const other = receiver(world)
    other.daemon.attached = [THREAD]
    await other.app.tick()
    assert.equal(other.client.all.length, 0)
    other.app.kill()
  })
  await withStore(async f => {
    const t = Date.now()
    candidate(f.world)
    f.register(DAEMON, t)
    assert.throws(() => f.register(CLI, t + 1), /TARGET_CLAIMED/)
  })
})

test('codex-cli-ended: a refused writer on an ended row goes back queued and is retried', () => withWorld(async world => {
  candidate(world)
  const r = receiver(world, { results: [writerHeld, writerHeld, writerHeld, answered] })
  const one = await attachedOne(r)
  for (const after of [0, 30_000, 31 * 60_000]) {
    r.advance(after)
    assert.equal(await one.options.canReceive(), true, `${after}`)
    const cb = callbacks()
    assert.equal(await deliverWith(one, cb), undefined)
    assert.deepEqual(cb.said, ['starting', 'unsent'], 'no clock starts')
    r.advance(29_999)
    assert.equal(await one.options.canReceive(), false, 'waits for the retry')
    r.advance(1)
  }
  assert.equal(await deliverWith(one, callbacks()), `ACK ${NONCE} Blue it is.`)
  assert.equal(r.runs.length, 4)
  r.app.kill()
}))

test('codex-cli-ended: a run that may have reached the model without an ACK is uncertain and never run again', async () => {
  for (const [result, code] of [
    [{ ...answered, stdout: 'Blue it is.\n', stdoutHead: 'Blue it is.\n' }, 'ACK_REQUIRED'],
    [{ ...answered, stdout: 'ACK FFFFFF\nBlue.\n', stdoutHead: 'ACK FFFFFF\nBlue.\n' }, 'ACK_REQUIRED'],
    [failed('Error: model request failed'), 'TURN_NOT_COMPLETED'],
    [{ ...answered, exitCode: null, timedOut: true, stdout: '', stdoutHead: '' }, 'EXIT_TIMEOUT'],
    [{ ...archivedRefusal, stderr: `${archivedLine(THREAD)}\nError: something else\n` }, 'TURN_NOT_COMPLETED'],
    [{ ...archivedRefusal, isOutputOpen: true }, 'EXIT_FAILED'],
    [{ ...writerHeld, isStderrCut: true }, 'TURN_NOT_COMPLETED'],
  ]) await withWorld(async world => {
    candidate(world)
    const r = receiver(world, { results: [result] })
    const cb = callbacks()
    await assert.rejects(deliverWith(await attachedOne(r), cb), new RegExp(code))
    assert.deepEqual(cb.said, ['starting', 'begin'], code)
    r.app.kill()
  })
})

test('codex-cli-ended: an ended Codex desktop app row is still not resumed', () => withWorld(async world => {
  candidate(world, THREAD, { originator: 'Codex Desktop' })
  const lists = world.lists()
  assert.deepEqual(lists.app(), [])
  assert.deepEqual(lists.cli(true), [])
  promisesNothing(world)
  // An idle one keeps its own route, and its refused writer its clock.
  world.row(THREAD, 'waiting')
  assert.deepEqual(ids(lists.app()), [THREAD])
  assert.deepEqual(lists.cli(true), [])
  const r = receiver(world, { results: [writerHeld], surface: SURFACE_IDS.codexApp, sessions: () => lists.app() })
  await r.app.tick()
  const cb = callbacks()
  await deliverWith(r.client.attached.get(THREAD), cb)
  assert.deepEqual(cb.said, ['starting', 'held'])
  // And an ended one is not taken by the app's receiver, whatever lists it.
  world.row(THREAD, 'ended')
  const ended = receiver(world, { surface: SURFACE_IDS.codexApp, sessions: () => [{ id: THREAD, dir: world.dir }] })
  await ended.app.tick()
  assert.equal(await ended.client.attached.get(THREAD).options.canReceive(), false)
  r.app.kill()
  ended.app.kill()
}))

test('codex-cli-ended: only a codex-tui session is resumed', () => withWorld(async world => {
  for (const originator of ['codex_exec', 'codex_vscode', 'Codex Desktop', 'codex-tui ', 'CODEX-TUI', null]) for (const state of ['waiting', 'ended']) {
    world.row(THREAD, state)
    world.history(THREAD, originator)
    assert.deepEqual(world.lists().cli(true), [], `${state} ${originator}`)
  }
  promisesNothing(world)
  for (const state of ['ended', 'waiting']) {
    candidate(world)
    world.row(THREAD, state)
    assert.deepEqual(world.lists().cli(true), [{ id: THREAD, dir: world.dir }], state)
  }
}))

test('codex-cli-ended: a session whose file is not found is not resumed and not promised', () => withWorld(async world => {
  world.row(THREAD, 'ended')
  const lists = world.lists()
  assert.deepEqual(lists.cli(true), [], 'no file')
  promisesNothing(world)
  // Unreadable, then whole a lookup later: never kept as a no.
  writeFileSync(world.file(THREAD), '{"type":"session_meta","payl')
  world.advance(60_000)
  assert.deepEqual(lists.cli(true), [], 'cut off')
  world.history(THREAD)
  world.advance(60_000)
  assert.deepEqual(ids(lists.cli(true)), [THREAD])
  // Past the search bound: newer day folders use up the reads.
  for (const month of ['01', '02', '03']) for (let day = 1; day <= 28; day += 1) mkdirSync(join(world.home, 'sessions', '2027', month, String(day).padStart(2, '0')), { recursive: true })
  assert.deepEqual(world.lists().cli(true), [])
}))

test('codex-cli-ended: the number of ended rows held for resume is bounded', () => withWorld(async world => {
  const t = Date.now() - 3_600_000
  const all = Array.from({ length: 25 }, (_, at) => `11111111-2222-4333-8444-5555555555${String(at).padStart(2, '0')}`)
  for (const [at, id] of all.entries()) candidate(world, id, { updated: t + at * 1000, title: `Bound ${at}` })
  const lists = world.lists()
  assert.deepEqual(new Set(ids(lists.cli(true))), new Set(all.slice(5)), 'the 20 most recently updated')
  // Rows that are no candidates take no place, and idle rows are not counted.
  world.archive(all[24])
  world.row(all[23], 'waiting', { title: 'Bound 23' })
  assert.deepEqual(new Set(ids(lists.cli(true))), new Set(all.slice(3, 24)))
  const r = receiver(world)
  await r.app.tick()
  assert.equal(r.client.all.length, 21)
  r.app.kill()
}))

test('codex-cli-ended: the card says the conversation will be resumed on the computer, in every language', () => withWorld(async world => {
  candidate(world)
  for (const [lang, s] of LANGUAGES) {
    const model = modelOf(world, { s, connections: [connectionOf()] })
    const row = rowOf(model)
    assert.deepEqual([row.canSend, row.line, row.send], [true, 'reopen', 'connected'], lang)
    assert.equal(row.lineText, s.serveLineReopenCodexEnded, lang)
    assert.ok(row.delivery, lang)
    assert.match(row.lineText, { en: /resumed on the computer.*in the background/, 'zh-TW': /電腦上續接.*背景/, 'zh-CN': /电脑上恢复.*后台/ }[lang])
    assert.notEqual(row.lineText, s.serveCodexResumePrompt, lang)
    assert.doesNotMatch(row.lineText, /window is closed|視窗已關閉|窗口已关闭/, lang)
    const dom = await pageDom(servePage(s, 'synthetic-ended'), model, async () => ({ ok: true, json: async () => ({ ok: true }) }))
    // An ended row sits in the Stopped shelf: open its row as a person would (#2722).
    openBoardView(dom, 'all', s.pgStopped)
    assert.ok(dom.text().includes(s.serveLineReopenCodexEnded), `${lang}: drawn on the page`)
    // Queued: it runs in the background. Running, with its receiver still there: delivered, not Unsure.
    const stored = { id: 'AB-END-S', target: connectionOf().id, turn: 'session', from: 'board', to: `codex:${THREAD}`, text: 'Teal', hash: '0'.repeat(64), origin: 'local', status: 'queued', updated: Date.now() - 60_000, reply: '', error: '', hops: 1, claimed: 0, nonce: '', line: 'reopen', surface: CLI }
    const receiptOf = one => rowOf(modelOf(world, { s, connections: [connectionOf()], messages: shownMessages({ messages: [one] }) })).receipt.shown
    assert.equal(receiptOf(stored).state, 'queued', lang)
    assert.ok(receiptOf(stored).line.includes(s.statusWhenBackground), lang)
    // The terminal board and --json word the stored message the same way.
    assert.ok(messageStatus(shownMessages({ messages: [stored] })[0], Date.now(), s).line.includes(s.statusWhenBackground), lang)
    assert.equal(receiptOf({ ...stored, status: 'uncertain', claimed: Date.now() - 60_000, nonce: NONCE, holdUntil: Date.now() + 60_000 }).state, 'delivered', lang)
    // Past the 20 s clock, every surface reads the receiver's stored hold (#2221): delivered while it lasts, and Unsure once
    // the hub has cleared it, live connection or not. The run's own hooks have the row working meanwhile.
    world.row(THREAD, 'working')
    const running = { ...stored, status: 'uncertain', claimed: Date.now() - 60_000, updated: Date.now() - 60_000, nonce: NONCE }
    for (const [hold, connections, state] of [[{ holdUntil: Date.now() + 60_000 }, [], 'delivered'], [{}, [connectionOf()], 'unsure']]) {
      const messaging = { connections, mailboxes: [], messages: shownMessages({ messages: [{ ...running, ...hold }] }) }
      const page = rowOf(modelOf(world, { s, connections, messages: messaging.messages })).receipt.shown
      assert.equal(page.state, state, `${lang} page`)
      assert.ok(boardText(world.view(s), [], s, { width: 400, isColor: false, messaging }).includes(page.line), `${lang} terminal, ${state}`)
      const doc = boardDocument(world.view(s), [], [], s, join(world.dir, 'nobody'), false, Date.now(), undefined, undefined, messaging)
      const said = [...doc.working, ...doc.waiting, ...doc.stopped, ...doc.needs, ...doc.queued].find(one => one.message !== undefined)?.message
      assert.deepEqual([said?.state, said?.line], [state, page.line], `${lang} --json, ${state}`)
    }
    candidate(world)
  }
  // The #2054 card of a row that did not end keeps its words.
  world.row(THREAD, 'waiting')
  assert.equal(rowOf(modelOf(world, { connections: [connectionOf()] })).lineText, EN.serveLineReopenCodexCli)
}))

test('codex-cli-ended: while the resume runs, the status says that a window reopened before the reply is read-only (#2411)', () => withWorld(async world => {
  const now = Date.now()
  const stored = { id: 'AB-END-S', target: connectionOf().id, turn: 'session', from: 'board', to: `codex:${THREAD}`, text: 'Teal', hash: '0'.repeat(64), origin: 'local', status: 'uncertain', updated: now - 60_000, claimed: now - 60_000, nonce: NONCE, reply: '', error: '', line: 'reopen', surface: SURFACE_IDS.codexCli }
  const held = { holdUntil: now + 60_000 }
  for (const [lang, s] of LANGUAGES) {
    candidate(world)
    // The run's own hooks have the row working meanwhile.
    world.row(THREAD, 'working')
    const surfaces = one => {
      const messaging = { connections: [], mailboxes: [], messages: shownMessages({ messages: [one] }) }
      const model = modelOf(world, { s, connections: [], messages: messaging.messages })
      const doc = boardDocument(world.view(s), [], [], s, join(world.dir, 'nobody'), false, now, undefined, undefined, messaging)
      const json = [...doc.working, ...doc.waiting, ...doc.stopped, ...doc.needs, ...doc.queued].find(item => item.message !== undefined)?.message?.line ?? ''
      return { model, lines: [rowOf(model).receipt?.shown?.line ?? '', boardText(world.view(s), [], s, { width: 400, isColor: false, messaging }), json] }
    }
    const running = surfaces({ ...stored, ...held })
    for (const [at, line] of running.lines.entries()) assert.ok(line.includes(s.statusResumeRunning), `${lang} ${['page', 'terminal', '--json'][at]}: ${line}`)
    const dom = await pageDom(servePage(s, 'synthetic-resume'), running.model, async () => ({ ok: true, json: async () => ({ ok: true }) }))
    assert.ok(dom.text().includes(s.statusResumeRunning), `${lang}: drawn on the page`)
    // Before a run, once its hold is over, and after its reply the words are gone. So they are for the Codex desktop app, which has no such window.
    for (const [name, one] of [['queued', { ...stored, status: 'queued', claimed: 0, updated: now }], ['hold over', stored], ['hold passed', { ...stored, holdUntil: now - 1 }], ['read', { ...stored, status: 'acknowledged', reply: 'Done' }], ['app', { ...stored, ...held, surface: SURFACE_IDS.codexApp }]]) {
      for (const line of surfaces(one).lines) assert.ok(!line.includes(s.statusResumeRunning), `${lang} ${name}: ${line}`)
    }
  }
  // The terminal board cuts a line to its width: at 80 columns the words are still whole.
  candidate(world)
  world.row(THREAD, 'working')
  for (const [lang, s] of LANGUAGES) assert.ok(boardText(world.view(s), [], s, { width: 80, isColor: false, messaging: { connections: [], mailboxes: [], messages: shownMessages({ messages: [{ ...stored, ...held }] }) } }).includes(s.statusResumeRunning), `${lang}: whole at 80 columns`)
}))

test('codex-cli-ended: a row the receiver would skip shows no promise and refuses the send', async () => {
  for (const [what, make] of [
    ['archived', world => { candidate(world); world.archive(THREAD) }],
    ['deleted', world => { candidate(world); world.remove(THREAD) }],
    ['not codex-tui', world => candidate(world, THREAD, { originator: 'codex_exec' })],
    ['desktop app', world => candidate(world, THREAD, { originator: 'Codex Desktop' })],
    ['no file', world => world.row(THREAD, 'ended')],
    ['not the daemon\'s end', world => { candidate(world); world.row(THREAD, 'ended', { mark: false }) }],
  ]) await withWorld(async world => {
    make(world)
    const r = receiver(world)
    await r.app.tick()
    assert.equal(r.client.all.length, 0, what)
    promisesNothing(world)
    r.app.kill()
  })
  // The route record off, or a connection of another surface: the send is refused and nothing is queued.
  await withStore(async f => {
    const t = Date.now()
    candidate(f.world)
    for (const [routes, surface] of [[ENDED_OFF, CLI], [RECEIVER_ROUTES, DAEMON], [RECEIVER_ROUTES, SURFACE_IDS.codexApp], [ROUTES, DAEMON], [ROUTES, SURFACE_IDS.codexApp]]) {
      const conn = connectionOf(THREAD, surface)
      const decision = sendDecision(conn.id, [conn], [], () => 'ended', routes, t)
      assert.deepEqual([decision.canSend, decision.reason], [false, 'NO_RECORD'], surface)
      promisesNothing(f.world, routes, [conn])
    }
    const conn = f.register(DAEMON, t)
    assert.throws(() => f.send(conn, 'AB-END-REFUSED', t), /NO_RECORDED_ROUTE/)
    assert.equal(f.of('AB-END-REFUSED', t), undefined)
  })
})

// The view as the page server's board builds it: each question carries its id in the question ledger.
const observedView = (world, s) => {
  const projects = parseProgress(world.read()), now = Date.now()
  return buildView(projects, [], null, now, 0, {}, s, [], {}, observeQuestions(emptyQuestions(), projects, null, [], now).ledger)
}

test('codex-cli-ended: a second page that answers the same question reads the status line of the first answer (#2489)', async t => {
  // The clock moves only where the test moves it, so a slow computer ends no connection's time.
  let at = Date.now()
  t.mock.method(Date, 'now', () => at)
  // The board runs a turn in a session that is closed in the Codex terminal, and in one that the Codex app has let go of.
  const APP = SURFACE_IDS.codexApp, { idle } = ROUTES[0].routes
  const routes = [{ ...ROUTES[0], routes: { ...ROUTES[0].routes, idle: { ...idle, surfaces: [...idle.surfaces, APP], surfaceLines: { ...idle.surfaceLines, [APP]: 'reopen' } } } }]
  for (const [lang, s] of LANGUAGES) for (const [surface, waits] of [[CLI, s.statusWhenBackground], [APP, s.statusWhenReopen]]) await withWorld(async world => {
    const steps = '- [?] Teal or blue?'
    world.row(THREAD, 'waiting', { steps })
    world.history(THREAD)
    // How many times the board has read its file, and the one read that another program makes fail.
    let reads = 0, failing = 0
    const view = () => {
      if (++reads === failing) throw Object.assign(new Error('EBUSY: progress.md'), { code: 'EBUSY' })
      return observedView(world, s)
    }
    const board = await new Promise((resolve, reject) => {
      startServer({
        port: 0, messagesDirectory: join(world.dir, 'messages'), routes, s, ping: {}, idleMs: 0, view,
        pending: () => [], act: () => '', tidy: () => '', clean: () => '', sweep: () => {}, sweepMs: 60_000, paste: () => ({ isAdded: false, note: '' }), failure: () => null,
        onReady: url => { resolve(new URL(url)); return true }, onStop: () => reject(new Error('stopped before ready')),
      })
    })
    const call = async (path, body) => {
      const headers = { 'x-board-token': board.searchParams.get('t'), 'content-type': 'application/json' }
      const response = await fetch(new URL(path, board.origin), body === undefined ? { headers } : { method: 'POST', headers, body: JSON.stringify(body) })
      return { status: response.status, json: await response.json() }
    }
    try {
      const asReceiver = async (action, body) => {
        const { status, json } = await call(`/api/messages/${action}`, body)
        assert.equal(status, 200, `${action}: ${JSON.stringify(json)}`)
        return json
      }
      const { id: connection, secret } = await asReceiver('register', { agent: 'codex', session: THREAD, surface, turn: 'session', scope: 'session', unclaimed: true, marksStart: true })
      const askOf = async () => (await call('/api/board')).json.model.asks[0]
      const press = async (id, failingRead = 0) => {
        const ask = await askOf()
        reads = 0
        failing = failingRead
        const { status, json } = await call('/api/act', { key: ask.key, type: 'message', id, text: 'Teal', session: ask.session, asked: ask.text, fp: ask.fp, connection: ask.delivery.id, turn: ask.delivery.turn })
        return { status, note: json.note, id: json.receipt?.id }
      }
      // Another answer to the question is refused, with the line that its card shows for the first one.
      const refused = async (id, state) => {
        const { shown } = (await askOf()).receipt
        assert.equal(shown.state, state, `${lang}, ${surface}: ${shown.line}`)
        assert.deepEqual(await press(id), { status: 409, note: s.statusAnswerOpen(shown.line), id: 'AB-END-FIRST' }, `${lang}, ${surface}: ${state}`)
        return shown.line
      }
      const first = await press('AB-END-FIRST')
      assert.equal(first.status, 200)
      const queued = await refused('AB-END-SECOND', 'queued')
      assert.ok(queued.includes(waits), queued)
      const { messages: [{ id, nonce }] } = await asReceiver('poll', { connection, secret, turn: 'session', receive: true })
      await asReceiver('receipt', { connection, secret, id, nonce, status: 'starting' })
      // The resumed turn goes on and its receiver keeps polling: the card says that it runs, and so does the refusal.
      for (let n = 0; n < 3; n++) { at += 10_000; await asReceiver('poll', { connection, secret, turn: 'session', receive: false }) }
      await refused('AB-END-THIRD', 'delivered')
      // The session reports again with the question still in it.
      world.row(THREAD, 'waiting', { steps, updated: at })
      await refused('AB-END-FOURTH', 'answered')
      // The refusal is known before its card is read, the last read of a press. When only that read fails, the page still hears
      // that another answer went first, and which one, with the status line the board has stored for it.
      const last = reads, { status, note, id: went } = await press('AB-END-FIFTH', last)
      assert.equal(reads, last)
      const stored = messageStatus((await call('/api/board')).json.messaging.messages.find(one => one.id === 'AB-END-FIRST'), at, s).line
      assert.deepEqual({ status, note, went }, { status: 409, note: s.statusAnswerOpen(stored), went: 'AB-END-FIRST' }, `${lang}, ${surface}: a card that cannot be read`)
    } finally { await call('/api/close', {}) }
  })
})

test('codex-cli-ended: the CLI and agent send view match the card for an ended row', () => withStore(async f => {
  const t = Date.now()
  candidate(f.world)
  // With the receiver's own connection, the card, the board's send and the targets an agent's send picks from read one decision.
  const r = receiver(f.world)
  await r.app.tick()
  const one = r.client.attached.get(THREAD)
  assert.ok(one, 'the receiver takes the row')
  const conn = f.register(one.options.surface, t)
  const { connections } = f.act('targets', {}, t)
  assert.deepEqual(connections.map(each => [each.session, each.surface]), [[THREAD, CLI]])
  const decision = sendDecision(conn.id, connections, [], (_agent, session) => f.world.stateOf(session), ROUTES, t)
  assert.deepEqual([decision.canSend, decision.line, decision.state], [true, 'reopen', 'ended'])
  const row = rowOf(modelOf(f.world, { connections }))
  assert.deepEqual([row.canSend, row.line], [decision.canSend, decision.line])
  // The send's own receipt, which the page's press note is read from, says the turn runs in the background too.
  const receipt = f.send(conn, 'AB-END-VIEW', t)
  assert.ok(messageStatus(receipt, t, EN).line.includes(EN.statusWhenBackground), messageStatus(receipt, t, EN).line)
  const sent = f.of('AB-END-VIEW', t)
  assert.deepEqual([sent.status, sent.line, sent.isCliResume], ['queued', 'reopen', true])
  // An agent's send reaches the same connection; with none, as for a row that is no candidate, it is refused.
  const peer = { agent: 'codex', session: THREAD, text: 'From another agent', from: 'unverified', folderDigest: '0'.repeat(64), crossProject: true }
  // A live connection the card would not send to (its row is working) refuses an agent's send too, and nothing is queued.
  f.world.row(THREAD, 'working')
  assert.equal(rowOf(modelOf(f.world, { connections: f.act('targets', {}, t).connections })).canSend, false)
  assert.throws(() => f.act('peer-send', { ...peer, id: 'AB-END-PEER-WORKING' }, t), /NO_RECORDED_ROUTE/)
  assert.equal(f.of('AB-END-PEER-WORKING', t), undefined)
  // So does an agent's send made with its own connection, the other way an agent sends.
  const sender = f.register('Synthetic sender', t, 'a'.repeat(36))
  assert.throws(() => f.act('send', { id: 'AB-END-SOURCE-WORKING', target: conn.id, turn: 'session', text: 'From another agent', source: sender.id, secret: sender.secret }, t), /NO_RECORDED_ROUTE/)
  assert.equal(f.of('AB-END-SOURCE-WORKING', t), undefined)
  f.leave(sender, t)
  candidate(f.world)
  f.act('peer-send', { ...peer, id: 'AB-END-PEER' }, t)
  assert.equal(f.of('AB-END-PEER', t).target, conn.id)
  f.leave(conn, t + 1)
  assert.throws(() => f.act('peer-send', { ...peer, id: 'AB-END-PEER-2' }, t + 2))
  assert.equal(f.of('AB-END-PEER-2', t + 2), undefined)
  assert.equal(sendDecision(conn.id, f.act('targets', {}, t + 2).connections, [], () => 'ended', ROUTES, t).reason, 'NO_TARGET')
  // Other agents' ended rows, and Codex's other surfaces, still read none.
  for (const agent of ['claude', 'cursor', 'antigravity', 'grok', 'hermes', 'openclaw', 'opencode']) for (const each of RECEIVER_ROUTES.filter(entry => entry.agent === agent)) assert.equal(each.routes.ended.line, 'none', agent)
  assert.equal(routeLine(ROUTES[0].routes.ended, DAEMON), 'none')
  assert.equal(routeLine(ROUTES[0].routes.ended, SURFACE_IDS.codexApp), 'none')
  r.app.kill()
}))
