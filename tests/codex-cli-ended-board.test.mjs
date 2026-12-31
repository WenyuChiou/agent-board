// The page server's own wiring of the background-resume receiver for ended Codex terminal rows (#2037): its records, the two
// receivers kept apart, a run counted as busy, a clean stop that keeps a waiting answer, and a connection offered only while its
// session can still be resumed. The rows themselves are in tests/codex-cli-ended.test.mjs.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { CLI, DAEMON, ENDED_OFF, ROUTES, THREAD, candidate, makeWorld, mockDaemon, pause, readCalls, waitFor, withWorld } from './helpers/codex-ended.mjs'

const { EN } = await import('../hooks/strings-en.ts')
const { parseProgress } = await import('../hooks/parse.ts')
const { startServer } = await import('../scripts/board-serve.ts')
const { createMessaging } = await import('../scripts/board-messaging.ts')
const { startCodexAppReceiver } = await import('../scripts/codex-app-receiver.ts')

// The same routes with no record of the resume surface in either state.
const CLI_OFF = [{ ...ENDED_OFF[0], routes: { ...ENDED_OFF[0].routes, idle: { ...ROUTES[0].routes.idle, surfaces: [DAEMON], surfaceLines: { [DAEMON]: 'afterWait' } } } }]

// The page server as the board starts it, with the stand-in daemon and a stand-in `exec resume` as its one Codex program.
test('codex-cli-ended: the board starts the resume side only with its record, keeps the two receivers apart and counts a run', { timeout: 60_000 }, () => withWorld(async world => {
  candidate(world)
  const d = mockDaemon(world.dir, 'board')
  const log = join(world.dir, 'exec.log'), release = join(world.dir, 'release'), stub = join(world.dir, 'exec-stub.json')
  writeFileSync(stub, JSON.stringify({ log, release }))
  const helper = name => JSON.stringify(new URL(`./helpers/${name}`, import.meta.url).href)
  const programFor = daemon => {
    const file = `${daemon.file}.program.mjs`
    writeFileSync(file, `process.env.CODEX_MOCK_CONFIG = ${JSON.stringify(daemon.file)}\nawait import(process.argv[2] === 'exec' ? ${helper('codex-exec-stub.mjs')} : ${helper('codex-daemon-mock.mjs')})\n`)
    return file
  }
  const given = { CODEX_EXEC_STUB: stub, AGENT_BOARD_TEST_PID: String(process.pid) }
  const old = Object.fromEntries(Object.keys(given).map(name => [name, process.env[name]]))
  Object.assign(process.env, given)
  const board = async (routes, at = world, daemon = d) => {
    const lists = at.lists()
    let stopped
    const isStopped = new Promise(done => { stopped = done })
    const messages = mkdtempSync(join(at.dir, 'messages-'))
    // Each reading of the board reads every progress file, so the test counts them (idle CPU).
    let views = 0
    const address = await new Promise((resolve, reject) => startServer({
      port: 0, messagesDirectory: messages, routes, s: EN, ping: {}, addressFile: join(messages, 'address.json'),
      view: () => { views += 1; return at.view() }, pending: () => [], act: () => '', tidy: () => '', clean: () => '', sweep: () => {}, sweepMs: 60_000,
      paste: () => ({ isAdded: false, note: '' }), failure: () => null, idleMs: 0, open: async () => true, journal: () => undefined,
      codex: {
        threads: () => parseProgress(at.read()).flatMap(one => one.tasks).flatMap(one => one.auto !== null && one.auto.state !== 'ended' ? [one.auto.resume] : []),
        executable: programFor(daemon), unloadMs: 400, clients: async () => [], appSessions: () => lists.app(), cliSessions: withEnded => lists.cli(withEnded),
      },
      onReady: url => { resolve(url); return true }, onListenError: reject, onStop: () => { stopped(); reject(new Error('stopped before ready')) },
    }))
    const url = new URL(address)
    const call = async (path, body) => {
      const response = await fetch(new URL(path, url.origin), { method: body === undefined ? 'GET' : 'POST', headers: { 'x-board-token': url.searchParams.get('t'), ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) })
      return { status: response.status, body: await response.json() }
    }
    const targets = async () => (await call('/api/messages/targets', {})).body.connections
    return { call, targets, views: () => views, on: async surface => (await targets()).find(one => one.session === THREAD && one.surface === surface), close: async () => { const { status } = await call('/api/close', {}); if (status === 200) await isStopped; return status } }
  }
  const open = []
  const startBoard = async (...args) => { const one = await board(...args); open.push(one); return one }
  // An ended row alone, and an idle row whose thread the daemon has unloaded (#2054's route has no record either), on boards
  // with no record.
  const idle = makeWorld(), alone = makeWorld()
  candidate(alone)
  const aloneDaemon = mockDaemon(alone.dir, 'alone')
  idle.row(THREAD, 'waiting')
  idle.history(THREAD)
  const idleDaemon = mockDaemon(idle.dir, 'idle')
  try {
    // With no record of the ended route, an ended row keeps no daemon connection and gets none of its own.
    const [idleOff, ...offs] = await Promise.all([startBoard(CLI_OFF, idle, idleDaemon), ...[CLI_OFF, ENDED_OFF].map(routes => startBoard(routes, alone, aloneDaemon))])
    const on = await startBoard(ROUTES)
    const conn = await waitFor(() => on.on(CLI), 20_000, 'the resume connection')
    // With nothing sent to it, the resume side answers its polls, one every two seconds, without reading the board for the
    // session's state: each read reads every progress file, and a board left open kept a core busy doing it (idle CPU).
    // Two polls are counted by the lease each one renews, so a slow runner cannot pass with fewer.
    const quiet = on.views()
    let lease = conn.expires, polls = 0
    for (let tries = 0; tries < 150 && polls < 2; tries += 1) {
      await pause(100)
      // The same connection only: a new one starts its own lease.
      const seen = await on.on(CLI)
      if (seen?.id === conn.id && seen.expires !== lease) { polls += 1; lease = seen.expires }
    }
    assert.equal(polls, 2, 'two polls of the resume side')
    assert.ok(on.views() - quiet <= 1, `board reads while nothing waits: ${on.views() - quiet}`)
    const sent = await on.call('/api/messages/send', { id: 'AB-END-BOARD', target: conn.id, turn: 'session', text: 'Teal.' })
    assert.equal(sent.status, 200, JSON.stringify(sent.body))
    await waitFor(() => existsSync(log), 15_000, 'the run')
    assert.deepEqual(JSON.parse(readFileSync(log, 'utf8').split('\n')[0]).args, ['exec', 'resume', '--skip-git-repo-check', THREAD, '-'])
    // The run counts as busy, and the daemon receiver does not take the thread while it lasts.
    d.open()
    assert.equal((await on.call('/api/ping')).body.sending, 1)
    assert.equal(await on.close(), 409)
    await pause(3200)
    assert.deepEqual((await on.targets()).map(one => one.surface), [CLI])
    writeFileSync(release, '')
    await waitFor(async () => (await on.call('/api/ping')).body.sending === 0, 15_000, 'the receipt')
    // Listed, the thread goes to the daemon receiver, and the resume side leaves it.
    await waitFor(() => on.on(DAEMON), 20_000, 'the daemon connection')
    assert.deepEqual((await on.targets()).map(one => one.surface), [DAEMON])
    assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1)
    assert.ok(readCalls(join(idle.dir, 'idle', 'rpc.log')).some(one => one.method === 'thread/loaded/list'), 'the board with no record listed its threads meanwhile')
    for (const off of [idleOff, ...offs]) assert.deepEqual(await off.targets(), [])
    assert.equal(readCalls(join(alone.dir, 'alone', 'rpc.log')).length, 0, 'no daemon connection for an ended row alone')
    assert.equal(await on.close(), 200)
  } finally {
    writeFileSync(release, '')
    for (const one of open) await one.close().catch(() => undefined)
    idle.close()
    alone.close()
    for (const [name, value] of Object.entries(old)) if (value === undefined) delete process.env[name]; else process.env[name] = value
  }
}))

// A clean stop of the board while an answer waits on the resume side (row 27): the resume receiver's goodbye is saved before
// the store closes, so the next board keeps the answer with its text and takes it over once.
test('codex-cli-ended: a clean board stop keeps an answer waiting on the resume side for the next board', { timeout: 60_000 }, () => withWorld(async world => {
  // The receiver's stop resolves only once every connection has said goodbye, which the board's stop waits for.
  let release
  const gate = new Promise(done => { release = done })
  const closing = { closed: false }
  const fake = { attach: async options => { await options.verify(); return { close: async () => { await gate; closing.closed = true }, isClosed: () => false, isSending: () => false } } }
  const lists = world.lists()
  candidate(world)
  const r = startCodexAppReceiver({ boardUrl: 'http://127.0.0.1:9/?t=synthetic', client: fake, executable: process.execPath, surface: CLI, tickMs: 60_000, sessions: () => lists.cli(true), stateOf: id => world.stateOf(id) })
  await r.tick()
  assert.deepEqual(r.attached(), [THREAD])
  const stopped = r.kill()
  assert.equal(typeof stopped?.then, 'function', 'the stop can be waited for')
  let isDone = false
  void stopped.then(() => { isDone = true })
  await pause(50)
  assert.equal(isDone, false, 'not done before the goodbye')
  release()
  await stopped
  assert.equal(closing.closed, true)
  // The board's own stop, then a second board on the same store.
  const d = mockDaemon(world.dir, 'stop')
  const log = join(world.dir, 'exec.log'), done = join(world.dir, 'release'), stub = join(world.dir, 'exec-stub.json')
  writeFileSync(stub, JSON.stringify({ log, release: done, refuse: true }))
  const file = `${d.file}.program.mjs`
  const helper = name => JSON.stringify(new URL(`./helpers/${name}`, import.meta.url).href)
  writeFileSync(file, `process.env.CODEX_MOCK_CONFIG = ${JSON.stringify(d.file)}\nawait import(process.argv[2] === 'exec' ? ${helper('codex-exec-stub.mjs')} : ${helper('codex-daemon-mock.mjs')})\n`)
  const given = { CODEX_EXEC_STUB: stub, AGENT_BOARD_TEST_PID: String(process.pid) }
  const old = Object.fromEntries(Object.keys(given).map(name => [name, process.env[name]]))
  Object.assign(process.env, given)
  const messages = mkdtempSync(join(world.dir, 'messages-'))
  const serve = async () => {
    let stopped
    const isStopped = new Promise(ok => { stopped = ok })
    const address = await new Promise((resolve, reject) => startServer({
      port: 0, messagesDirectory: messages, routes: ROUTES, s: EN, ping: {}, addressFile: join(messages, 'address.json'),
      view: () => world.view(), pending: () => [], act: () => '', tidy: () => '', clean: () => '', sweep: () => {}, sweepMs: 60_000,
      paste: () => ({ isAdded: false, note: '' }), failure: () => null, idleMs: 0, open: async () => true, journal: () => undefined,
      codex: { threads: () => [], executable: file, unloadMs: 400, resumeTickMs: 200, clients: async () => [], appSessions: () => [], cliSessions: withEnded => lists.cli(withEnded) },
      onReady: url => { resolve(url); return true }, onListenError: reject, onStop: () => stopped(),
    }))
    const url = new URL(address)
    const call = async (path, body) => {
      const response = await fetch(new URL(path, url.origin), { method: body === undefined ? 'GET' : 'POST', headers: { 'x-board-token': url.searchParams.get('t'), ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) })
      return { status: response.status, body: await response.json() }
    }
    const targets = async () => (await call('/api/messages/targets', {})).body.connections
    return { call, targets, isStopped }
  }
  const first = await serve()
  let second = null
  try {
    const conn = await waitFor(async () => (await first.targets()).find(one => one.session === THREAD && one.surface === CLI), 20_000, 'the resume connection')
    const sent = await first.call('/api/messages/send', { id: 'AB-END-STOP', target: conn.id, turn: 'session', text: 'Kept across a stop.' })
    assert.equal(sent.status, 200, JSON.stringify(sent.body))
    // Codex refuses a second writer: the answer goes back queued and waits for the retry.
    await waitFor(() => existsSync(log), 15_000, 'the refused run')
    await waitFor(async () => (await first.call('/api/ping')).body.sending === 0, 15_000, 'the refusal settled')
    assert.equal((await first.call('/api/close', {})).status, 200)
    await first.isStopped
    // The next board: the answer is queued with its text, and runs once.
    writeFileSync(stub, JSON.stringify({ log, release: done }))
    writeFileSync(done, '')
    const store = createMessaging(messages, false, { routes: ROUTES, stateOfSession: (_agent, session) => world.stateOf(session) })
    const kept = store.snapshot(Date.now()).messages.find(one => one.id === 'AB-END-STOP')
    store.close()
    assert.deepEqual([kept?.status, kept?.text], ['queued', 'Kept across a stop.'])
    second = await serve()
    await waitFor(() => readFileSync(log, 'utf8').trim().split('\n').length === 2, 20_000, 'the answer run by the next board')
    await waitFor(async () => (await second.call('/api/ping')).body.sending === 0, 15_000, 'the receipt')
    await pause(400)
    assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 2, 'the refused run and one that answered')
    assert.equal((await second.call('/api/close', {})).status, 200)
    await second.isStopped
    second = null
    const after = createMessaging(messages, false, { routes: ROUTES, stateOfSession: (_agent, session) => world.stateOf(session) })
    assert.equal(after.snapshot(Date.now()).messages.find(one => one.id === 'AB-END-STOP')?.status, 'acknowledged')
    after.close()
  } finally {
    writeFileSync(done, '')
    for (const one of [first, second]) if (one !== null) { const { status } = await one.call('/api/close', {}).catch(() => ({ status: 0 })); if (status === 200) await one.isStopped }
    for (const [name, value] of Object.entries(old)) if (value === undefined) delete process.env[name]; else process.env[name] = value
  }
}))

// Archived or deleted after the resume connection registered, before the receiver's next look (row 39): the card offers no box
// and a send is refused, never queued, though the connection is still there until that look.
test('codex-cli-ended: a thread archived or deleted after its connection registered is offered nothing before the next tick', { timeout: 60_000 }, () => withWorld(async world => {
  candidate(world)
  const d = mockDaemon(world.dir, 'gone')
  const file = `${d.file}.program.mjs`
  const helper = name => JSON.stringify(new URL(`./helpers/${name}`, import.meta.url).href)
  writeFileSync(file, `process.env.CODEX_MOCK_CONFIG = ${JSON.stringify(d.file)}\nawait import(process.argv[2] === 'exec' ? ${helper('codex-exec-stub.mjs')} : ${helper('codex-daemon-mock.mjs')})\n`)
  const lists = world.lists()
  const messages = mkdtempSync(join(world.dir, 'messages-'))
  let stopped
  const isStopped = new Promise(ok => { stopped = ok })
  const address = await new Promise((resolve, reject) => startServer({
    port: 0, messagesDirectory: messages, routes: ROUTES, s: EN, ping: {}, addressFile: join(messages, 'address.json'),
    view: () => world.view(), pending: () => [], act: () => '', tidy: () => '', clean: () => '', sweep: () => {}, sweepMs: 60_000,
    paste: () => ({ isAdded: false, note: '' }), failure: () => null, idleMs: 0, open: async () => true, journal: () => undefined,
    codex: { threads: () => [], executable: file, unloadMs: 400, clients: async () => [], appSessions: () => [], cliSessions: withEnded => lists.cli(withEnded) },
    onReady: url => { resolve(url); return true }, onListenError: reject, onStop: () => stopped(),
  }))
  const url = new URL(address)
  const call = async (path, body) => {
    const response = await fetch(new URL(path, url.origin), { method: body === undefined ? 'GET' : 'POST', headers: { 'x-board-token': url.searchParams.get('t'), ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: response.status, body: await response.json() }
  }
  const registered = async () => (await call('/api/messages/targets', {})).body.connections
  // The ended thread's row sits on a folded shelf, whose rows the first answer leaves out since #2291: read the whole board.
  const rowOf = async () => {
    const { model } = (await call('/api/board?shelves=all')).body
    return [...model.stopped, ...model.idle, ...model.groups.flatMap(one => one.rows)].find(one => one.title === `Task ${THREAD.slice(0, 4)}`)
  }
  try {
    for (const [what, gone, back] of [['archived', () => world.archive(THREAD), () => world.unarchive(THREAD)], ['deleted', () => world.remove(THREAD), () => world.history(THREAD)]]) {
      const conn = await waitFor(async () => (await registered()).find(one => one.session === THREAD && one.surface === CLI), 20_000, `the resume connection (${what})`)
      assert.equal((await rowOf()).canSend, true, what)
      gone()
      // Right away, before the receiver looks again.
      const row = await rowOf()
      assert.deepEqual([row.canSend, row.lineText], [false, EN.serveCodexResumePrompt], what)
      const sent = await call('/api/messages/send', { id: `AB-END-GONE-${what}`, target: conn.id, turn: 'session', text: 'Never queued.' })
      assert.notEqual(sent.status, 200, what)
      const store = (await call('/api/messages/targets', {})).body
      assert.equal(store.connections.some(one => one.session === THREAD && one.surface === CLI), false, `${what}: the send view lists no connection`)
      back()
      world.advance(60_000)
    }
    const after = (await call('/api/board')).body.messaging
    assert.equal(after.messages.some(one => one.id.startsWith('AB-END-GONE')), false, 'nothing queued')
  } finally {
    const { status } = await call('/api/close', {}).catch(() => ({ status: 0 }))
    if (status === 200) await isStopped
  }
}))

// One snapshot, one listing (#2626): each connection used to ask the listing again, which reads the progress file and the
// session files, so a board holding its limit of resume connections did that work once per connection at every request.
const MANY = Array.from({ length: 100 }, (_, n) => `00000000-0000-4000-8000-${String(n + 1).padStart(12, '0')}`)
const manyBoard = async world => {
  for (const id of MANY) { world.row(id, 'idle', { mark: false }); world.history(id) }
  const d = mockDaemon(world.dir, 'many')
  const file = `${d.file}.program.mjs`
  const helper = name => JSON.stringify(new URL(`./helpers/${name}`, import.meta.url).href)
  writeFileSync(file, `process.env.CODEX_MOCK_CONFIG = ${JSON.stringify(d.file)}\nawait import(process.argv[2] === 'exec' ? ${helper('codex-exec-stub.mjs')} : ${helper('codex-daemon-mock.mjs')})\n`)
  const lists = world.lists()
  const messages = mkdtempSync(join(world.dir, 'messages-'))
  let stopped, counted = 0, isListed = false
  const isStopped = new Promise(ok => { stopped = ok })
  const address = await new Promise((resolve, reject) => startServer({
    port: 0, messagesDirectory: messages, routes: ROUTES, s: EN, ping: {}, addressFile: join(messages, 'address.json'),
    view: () => world.view(), pending: () => [], act: () => '', tidy: () => '', clean: () => '', sweep: () => {}, sweepMs: 60_000,
    paste: () => ({ isAdded: false, note: '' }), failure: () => null, idleMs: 0, open: async () => true, journal: () => undefined,
    // The receiver's own look every few seconds reads nothing until the test lets it.
    codex: { threads: () => [], executable: file, unloadMs: 400, clients: async () => [], appSessions: () => [], cliSessions: withEnded => { counted += 1; return isListed ? lists.cli(withEnded) : [] } },
    onReady: url => { resolve(url); return true }, onListenError: reject, onStop: () => stopped(),
  }))
  const url = new URL(address)
  const call = async (path, body) => {
    const response = await fetch(new URL(path, url.origin), { method: body === undefined ? 'GET' : 'POST', headers: { 'x-board-token': url.searchParams.get('t'), ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: response.status, body: await response.json() }
  }
  const close = async () => { const { status } = await call('/api/close', {}).catch(() => ({ status: 0 })); if (status === 200) await isStopped }
  return { call, close, lists: () => counted, list: on => { isListed = on } }
}
const register = (call, session) => call('/api/messages/register', { agent: 'codex', session, surface: CLI, turn: 'session', scope: 'session' })

test('codex-cli-ended: the board lists the resumable sessions once for a snapshot of 100 resume connections (#2626)', { timeout: 60_000 }, () => withWorld(async world => {
  const board = await manyBoard(world)
  try {
    for (const id of MANY) assert.equal((await register(board.call, id)).status, 200, id)
    board.list(true)
    // The receiver's own look can fall inside one request, so the smallest of three requests is the one that counts.
    const targets = [], snapshots = []
    for (let n = 0; n < 3; n += 1) {
      const before = board.lists()
      const { body } = await board.call('/api/messages/targets', {})
      targets.push(board.lists() - before)
      assert.equal(body.connections.length, 100, 'every connection is still offered')
    }
    for (let n = 0; n < 3; n += 1) {
      const before = board.lists()
      const { body } = await board.call('/api/board')
      snapshots.push(board.lists() - before)
      assert.equal(body.messaging.connections.length, 100, 'the snapshot offers every connection')
    }
    assert.equal(Math.min(...targets), 1, `the send view's listings per request: ${targets}`)
    assert.equal(Math.min(...snapshots), 1, `the board snapshot's listings per request: ${snapshots}`)
  } finally { await board.close() }
}))

// What a person saw when the page was drawn does not decide the send: the send looks at the listing again (#2626).
test('codex-cli-ended: a session archived after the page showed its connection is refused by the send (#2626)', { timeout: 60_000 }, () => withWorld(async world => {
  const board = await manyBoard(world)
  try {
    const [first] = MANY
    const { body: conn } = await register(board.call, first)
    board.list(true)
    const shown = (await board.call('/api/messages/targets', {})).body.connections
    assert.equal(shown.some(one => one.id === conn.id), true, 'shown before the archive')
    world.archive(first)
    const sent = await board.call('/api/messages/send', { id: 'AB-2626-GONE', target: conn.id, turn: 'session', text: 'Never queued.' })
    assert.notEqual(sent.status, 200)
    assert.equal((await board.call('/api/messages/targets', {})).body.connections.some(one => one.id === conn.id), false, 'no longer offered')
    assert.equal((await board.call('/api/board')).body.messaging.messages.some(one => one.id === 'AB-2626-GONE'), false, 'nothing queued')
  } finally { await board.close() }
}))
