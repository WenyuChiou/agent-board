// The page server's own wiring of the background-resume receiver for ended Codex terminal rows (#2037): its records, the two
// receivers kept apart, and a run counted as busy. The rows themselves are in tests/codex-cli-ended.test.mjs.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { CLI, DAEMON, ENDED_OFF, ROUTES, THREAD, candidate, makeWorld, mockDaemon, pause, readCalls, waitFor, withWorld } from './helpers/codex-ended.mjs'

const { EN } = await import('../hooks/strings-en.ts')
const { parseProgress } = await import('../hooks/parse.ts')
const { startServer } = await import('../scripts/board-serve.ts')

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
    const address = await new Promise((resolve, reject) => startServer({
      port: 0, messagesDirectory: messages, routes, s: EN, ping: {}, addressFile: join(messages, 'address.json'),
      view: () => at.view(), pending: () => [], act: () => '', tidy: () => '', clean: () => '', sweep: () => {}, sweepMs: 60_000,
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
    return { call, targets, on: async surface => (await targets()).find(one => one.session === THREAD && one.surface === surface), close: async () => { const { status } = await call('/api/close', {}); if (status === 200) await isStopped; return status } }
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
