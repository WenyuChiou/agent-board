// The OpenClaw terminal receiver (#2039): a board answer to an idle OpenClaw session (`openclaw chat`) runs one turn in that
// session in the background with OpenClaw's own `openclaw agent --session-id <id> --message-file <file>`, and the turn's
// `ACK <code>` line settles the card. Synthetic data only: a stand-in board client and a stand-in `openclaw` program in a
// temporary folder, so no OpenClaw, OpenClaw home, model or board server is touched.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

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
const { SURFACE_IDS, sendDecision } = await import('../hooks/messaging.ts')
const { RECEIVER_ROUTES } = await import('../hooks/receiver-routes.ts')
const { routeText } = await import('../hooks/serve.ts')
const { disallowedPermissionFlag } = await import('../scripts/background-resume.ts')
const { openclawSessionsIn, startOpenclawReceiver } = await import('../scripts/openclaw-receiver.ts')
const { messagingReceiver } = await import('../hooks/receivers/openclaw.ts')

const SESSION = '0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e'
const NONCE = 'C0FFEE'
const message = { id: 'AB-OPENCLAW-1', nonce: NONCE, prompt: `Synthetic board answer: Teal.\nReply with the line ACK ${NONCE} first.` }

// A stand-in `openclaw` program. Each run takes the next step of plan.json beside it (the last one repeats), writes what it
// was asked to calls.jsonl (its arguments, the message file's text, and whether that file was private), then prints the
// step's output and exits with its code, after its wait.
const STAND_IN = `import { appendFileSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const at = args.indexOf('--message-file')
const file = at >= 0 ? args[at + 1] : null
let text = null, mode = null
try { text = readFileSync(file, 'utf8'); mode = statSync(file).mode & 0o777 } catch {}
const calls = join(here, 'calls.jsonl')
let count = 0
try { count = readFileSync(calls, 'utf8').split('\\n').filter(Boolean).length } catch {}
appendFileSync(calls, JSON.stringify({ args, text, mode, cwd: process.cwd(), stateDir: process.env.OPENCLAW_STATE_DIR ?? null, token: process.env.AGENT_BOARD_TOKEN_SYNTHETIC ?? null }) + '\\n')
const plan = JSON.parse(readFileSync(join(here, 'plan.json'), 'utf8'))
const step = plan[Math.min(count, plan.length - 1)]
setTimeout(() => {
  if (step.out) process.stdout.write(step.out)
  if (step.err) process.stderr.write(step.err)
  process.exitCode = step.code ?? 0
}, step.waitMs ?? 0)
`
const ACKED = { out: `ACK ${NONCE}\nTeal it is.\n` }
const NO_ACK = { out: 'Teal it is.\n' }
// OpenClaw's own words when a session's transcript stays locked past its wait (SessionWriteLockTimeoutError, 2026.6.35).
const LOCK_TIMEOUT = { err: 'Error: session file locked (timeout 60000ms): pid=4242 /synthetic/sessions/x.jsonl.lock\n', code: 1 }

// A stand-in board client: attach() keeps what the receiver gave it, so a test can deliver a message the way the board would.
const fakeClient = () => {
  const attached = new Map()
  return {
    attached,
    attach: async options => {
      if (!await options.verify()) throw new Error('HOST_NOT_CONNECTED')
      let isClosed = false
      const one = { options, closed: 0, sending: 0, close: async () => { isClosed = true; one.closed += 1 }, isClosed: () => isClosed, isContested: () => false, isSending: () => one.sending > 0 }
      attached.set(options.session, one)
      return one
    },
  }
}
// The callbacks the board client hands a delivery, each counting its calls.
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
const deliverWith = (one, cb, what = message) => one.options.deliver(what, cb.accept, cb.begin, cb.unsent, cb.starting, cb.held)

const world = (plan = [ACKED]) => {
  const root = mkdtempSync(join(tmpdir(), 'ab-openclaw-'))
  const bin = join(root, 'bin'), home = join(root, 'openclaw-home'), dir = join(root, 'workspace'), temp = join(root, 'temp')
  for (const one of [bin, join(home, 'agents', 'main', 'sessions'), dir, temp]) mkdirSync(one, { recursive: true })
  writeFileSync(join(bin, 'openclaw.mjs'), STAND_IN)
  writeFileSync(join(bin, 'plan.json'), JSON.stringify(plan))
  const calls = () => { try { return readFileSync(join(bin, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) } catch { return [] } }
  const lock = join(home, 'agents', 'main', 'sessions', `${SESSION}.jsonl.lock`)
  return {
    root, bin, home, dir, temp, calls, lock,
    // What the receiver left in its temporary folder: nothing, once a delivery is over.
    left: () => readdirSync(temp),
    hold: (pid = process.pid) => writeFileSync(lock, JSON.stringify({ pid, createdAt: new Date().toISOString(), maxHoldMs: 60_000 })),
    free: () => rmSync(lock, { force: true }),
    done: () => rmSync(root, { recursive: true, force: true }),
  }
}

const receiver = (w, over = {}) => {
  const client = fakeClient()
  let clock = 0
  const state = new Map([[SESSION, 'idle']])
  let listed = over.sessions ?? [{ id: SESSION, dir: w.dir }]
  let reads = 0
  const app = startOpenclawReceiver({
    boardUrl: 'http://127.0.0.1:9/?t=synthetic', client, executable: over.executable ?? join(w.bin, 'openclaw.mjs'), openclawHome: w.home,
    tickMs: 60_000, retryMs: 30_000, maxWaitMs: over.maxWaitMs ?? 30_000, killWaitMs: 2_000, tempDir: over.tempDir ?? w.temp, giveBackWaitMs: 0,
    sessions: () => listed,
    // Each reading of a session reads the whole board (idle CPU), so the harness counts them.
    stateOf: id => { reads += 1; return state.get(id) },
    ...(over.hasWaiting === undefined ? {} : { hasWaiting: over.hasWaiting }),
    now: () => clock,
    onError: over.onError,
    env: { ...process.env, AGENT_BOARD_TOKEN_SYNTHETIC: 'x' },
  })
  return { app, client, state, reads: () => reads, advance: ms => { clock += ms }, list: next => { listed = next } }
}
// As the board client does it: the delivery counts as in flight until its receipt has been sent, after the run is over.
const processWith = async (one, cb, what = message) => {
  one.sending += 1
  try { return await deliverWith(one, cb, what) } finally { one.sending -= 1 }
}
const later = ms => new Promise(done => setTimeout(done, ms))
// Waits until the stand-in program has written its call, so a test acts while that run is in flight.
const runStarted = async w => { for (let at = 0; at < 400 && w.calls().length === 0; at += 1) await later(25); assert.equal(w.calls().length, 1, 'the run started') }

test('an answer to an idle OpenClaw session runs one openclaw agent turn in that session, and its ACK settles the card (#2039)', async () => {
  const w = world([ACKED])
  const { app, client } = receiver(w)
  try {
    await app.tick()
    const one = client.attached.get(SESSION)
    assert.ok(one, 'attached')
    assert.equal(one.options.agent, 'openclaw')
    assert.equal(one.options.surface, SURFACE_IDS.cli)
    assert.equal(one.options.scope, 'session')
    assert.equal(one.options.unclaimed, true)
    assert.equal(one.options.marksStart, true)
    assert.equal(await one.options.canReceive(), true)
    const cb = callbacks()
    assert.equal(await deliverWith(one, cb), `ACK ${NONCE} Teal it is.`)
    assert.deepEqual(cb.said, ['starting', 'begin'])
    const calls = w.calls()
    assert.equal(calls.length, 1, 'one turn')
    const [call] = calls
    assert.deepEqual(call.args.slice(0, 4), ['agent', '--session-id', SESSION, '--message-file'])
    assert.equal(call.args.length, 5)
    // No --local (OpenClaw picks the Gateway or its own runtime) and no --json (its 20 KB is more than a run keeps).
    assert.ok(!call.args.includes('--local') && !call.args.includes('--json'))
    assert.equal(disallowedPermissionFlag(call.args), null)
    assert.equal(call.text, message.prompt)
    if (process.platform !== 'win32') assert.equal(call.mode, 0o600, 'the message file is private')
    assert.equal(call.token, null, 'the board\'s own settings stay out of the run')
    assert.deepEqual(w.left(), [], 'the message file is gone')
  } finally { app.kill(); w.done() }
})

test('while a chat turn holds the transcript lock, nothing is run: the answer goes back unsent and waits the retry time, each time the lock is found (#2039)', async () => {
  const w = world([ACKED])
  const { app, client, advance } = receiver(w)
  try {
    await app.tick()
    const one = client.attached.get(SESSION)
    w.hold()
    for (const time of ['first', 'second', 'third']) {
      assert.equal(await one.options.canReceive(), true, time)
      const cb = callbacks()
      assert.equal(await deliverWith(one, cb), undefined, time)
      assert.deepEqual(cb.said, ['unsent'], `given back unsent, never started (${time})`)
      assert.equal(await one.options.canReceive(), false, time)
      advance(29_999)
      assert.equal(await one.options.canReceive(), false, time)
      advance(1)
    }
    assert.equal(w.calls().length, 0, 'nothing ran while the lock was held')
    assert.deepEqual(w.left(), [])
  } finally { app.kill(); w.done() }
})

test('an answer that waited for the transcript lock runs once after the lock is free, never twice (#2039)', async () => {
  const w = world([ACKED])
  const { app, client, advance } = receiver(w)
  try {
    await app.tick()
    const one = client.attached.get(SESSION)
    w.hold()
    assert.deepEqual((await (async () => { const cb = callbacks(); await deliverWith(one, cb); return cb })()).said, ['unsent'])
    w.free()
    advance(30_000)
    assert.equal(await one.options.canReceive(), true)
    const cb = callbacks()
    assert.equal(await processWith(one, cb), `ACK ${NONCE} Teal it is.`)
    assert.deepEqual(cb.said, ['starting', 'begin'])
    assert.equal(w.calls().length, 1, 'the answer ran once over the wait and the retry')
  } finally { app.kill(); w.done() }
})

test('a lock file whose process is gone or whose content cannot be read does not hold the answer back (#2039)', async () => {
  for (const [name, write] of [['gone', w => w.hold(999_999_999)], ['unreadable', w => writeFileSync(w.lock, 'not a lock')]]) {
    const w = world([ACKED])
    const { app, client } = receiver(w)
    try {
      await app.tick()
      write(w)
      const cb = callbacks()
      assert.equal(await deliverWith(client.attached.get(SESSION), cb), `ACK ${NONCE} Teal it is.`, name)
      assert.deepEqual(cb.said, ['starting', 'begin'], name)
      assert.equal(w.calls().length, 1, name)
      assert.ok(existsSync(w.lock), `the lock is left to OpenClaw (${name})`)
    } finally { app.kill(); w.done() }
  }
})

test('one answer at a time per OpenClaw session: a second answer waits until the first run\'s receipt is in (#2039)', async () => {
  const w = world([{ ...ACKED, waitMs: 800 }, ACKED])
  const { app, client } = receiver(w)
  try {
    await app.tick()
    const one = client.attached.get(SESSION)
    const first = processWith(one, callbacks())
    await runStarted(w)
    assert.equal(await one.options.canReceive(), false, 'nothing more while a run is in flight')
    const second = callbacks()
    assert.equal(await deliverWith(one, second, { ...message, id: 'AB-OPENCLAW-2' }), undefined)
    assert.deepEqual(second.said, ['unsent'])
    assert.equal(await first, `ACK ${NONCE} Teal it is.`)
    assert.equal(w.calls().length, 1, 'the second answer ran nothing meanwhile')
    assert.equal(await one.options.canReceive(), true, 'free once the receipt is in')
    const again = callbacks()
    assert.equal(await processWith(one, again, { ...message, id: 'AB-OPENCLAW-2' }), `ACK ${NONCE} Teal it is.`)
    assert.equal(w.calls().length, 2)
  } finally { app.kill(); w.done() }
})

test('a session that turns working or leaves the list after the starting receipt runs nothing and gives the answer back (#2039)', async () => {
  for (const name of ['working', 'gone']) {
    const w = world([ACKED])
    const { app, client, state, list } = receiver(w)
    try {
      await app.tick()
      const cb = callbacks()
      cb.starting = async () => { cb.said.push('starting'); if (name === 'working') state.set(SESSION, 'working'); else { list([]); await app.tick() } }
      assert.equal(await deliverWith(client.attached.get(SESSION), cb), undefined, name)
      assert.deepEqual(cb.said, ['starting', 'unsent'], name)
      assert.equal(w.calls().length, 0, name)
      assert.deepEqual(w.left(), [], name)
    } finally { app.kill(); w.done() }
  }
})

test('a starting receipt the board does not take runs no OpenClaw turn and gives the claim back (#2039)', async () => {
  const w = world([ACKED])
  const errors = []
  const { app, client } = receiver(w, { onError: error => errors.push(error) })
  try {
    await app.tick()
    const cb = callbacks()
    cb.starting = async () => { cb.said.push('starting'); throw new Error('SYNTHETIC_RECEIPT_REFUSED') }
    assert.equal(await deliverWith(client.attached.get(SESSION), cb), undefined)
    assert.deepEqual(cb.said, ['starting', 'unsent'])
    assert.equal(w.calls().length, 0)
    assert.deepEqual(w.left(), [])
    assert.equal(errors.length, 1)
  } finally { app.kill(); w.done() }
})

test('an OpenClaw session that ends, leaves the list or turns working during its run keeps its connection until the receipt is in (#2039)', async () => {
  const w = world([{ ...ACKED, waitMs: 800 }])
  const { app, client, state, list } = receiver(w)
  try {
    await app.tick()
    const one = client.attached.get(SESSION)
    const cb = callbacks()
    const run = processWith(one, cb)
    await runStarted(w)
    state.set(SESSION, 'working')
    list([])
    await app.tick()
    assert.equal(one.closed, 0, 'kept while its run lasts')
    assert.equal(await run, `ACK ${NONCE} Teal it is.`)
    assert.deepEqual(cb.said, ['starting', 'begin'])
    await app.tick()
    assert.equal(one.closed, 1, 'let go once the receipt is in')
    assert.equal(w.calls().length, 1)
  } finally { app.kill(); w.done() }
})

test('a connection made again during an OpenClaw run takes nothing until that run is over (#2039)', async () => {
  const w = world([{ ...ACKED, waitMs: 800 }, ACKED])
  const { app, client } = receiver(w)
  try {
    await app.tick()
    const one = client.attached.get(SESSION)
    const run = processWith(one, callbacks())
    await runStarted(w)
    // The board lost this connection; the next tick attaches again.
    await one.close()
    await app.tick()
    const again = client.attached.get(SESSION)
    assert.notEqual(again, one, 'attached again')
    assert.equal(await again.options.canReceive(), false, 'the new connection waits for the run')
    const cb = callbacks()
    assert.equal(await deliverWith(again, cb), undefined)
    assert.deepEqual(cb.said, ['unsent'])
    assert.equal(await run, `ACK ${NONCE} Teal it is.`)
    assert.equal(w.calls().length, 1, 'the answer ran once')
    assert.equal(await again.options.canReceive(), true)
  } finally { app.kill(); w.done() }
})

test('a board that stops during an OpenClaw run lets go of its idle connections and leaves the turn to finish (#2039)', async () => {
  const OTHER = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'
  const v = world([{ ...ACKED, waitMs: 800 }])
  const r = receiver(v, { sessions: [{ id: SESSION, dir: v.dir }, { id: OTHER, dir: v.dir }] })
  try {
    r.state.set(OTHER, 'idle')
    await r.app.tick()
    const one = r.client.attached.get(SESSION), idle = r.client.attached.get(OTHER)
    assert.ok(one && idle)
    const run = processWith(one, callbacks())
    await runStarted(v)
    r.app.kill()
    assert.equal(idle.closed, 1, 'the idle connection is let go')
    assert.equal(r.app.sending(), 1, 'the turn still counts as sending')
    assert.equal(await run, `ACK ${NONCE} Teal it is.`)
    assert.equal(r.app.sending(), 0)
    assert.equal(v.calls().length, 1, 'nothing ran again')
  } finally { r.app.kill(); v.done() }
})

test('an OpenClaw run that times out settles uncertain and is never run again (#2039)', async () => {
  const w = world([{ ...ACKED, waitMs: 20_000 }])
  const { app, client } = receiver(w, { maxWaitMs: 300 })
  try {
    await app.tick()
    const cb = callbacks()
    await assert.rejects(deliverWith(client.attached.get(SESSION), cb), /EXIT_TIMEOUT/)
    assert.deepEqual(cb.said, ['starting', 'begin'], 'begun: it may have reached the model')
    assert.equal(w.calls().length, 1)
    assert.deepEqual(w.left(), [])
  } finally { app.kill(); w.done() }
})

test('an OpenClaw run that exits with an error, its own lock timeout included, settles uncertain and is never given back or run again (#2039)', async () => {
  for (const [name, step] of [['lock timeout', LOCK_TIMEOUT], ['other error', { err: 'Error: synthetic model failure\n', code: 1 }]]) {
    const w = world([step])
    const { app, client } = receiver(w)
    try {
      await app.tick()
      const cb = callbacks()
      await assert.rejects(deliverWith(client.attached.get(SESSION), cb), /EXIT_FAILED/, name)
      assert.deepEqual(cb.said, ['starting', 'begin'], `never read as held or unsent (${name})`)
      assert.equal(w.calls().length, 1, name)
    } finally { app.kill(); w.done() }
  }
})

test('an OpenClaw run that ends without the ACK line settles uncertain and is never run again (#2039)', async () => {
  const w = world([NO_ACK])
  const { app, client } = receiver(w)
  try {
    await app.tick()
    const cb = callbacks()
    await assert.rejects(deliverWith(client.attached.get(SESSION), cb), /ACK_REQUIRED/)
    assert.deepEqual(cb.said, ['starting', 'begin'])
    assert.equal(w.calls().length, 1)
  } finally { app.kill(); w.done() }
})

test('an openclaw program that is missing or cannot start is refused before anything began (#2039)', async () => {
  const w = world([ACKED])
  const { app, client } = receiver(w, { executable: join(w.bin, 'missing-openclaw') })
  try {
    await app.tick()
    const cb = callbacks()
    await assert.rejects(deliverWith(client.attached.get(SESSION), cb), /COMMAND_MISSING|SPAWN_FAILED/)
    assert.deepEqual(cb.said, ['starting'], 'begin is never reported')
    assert.deepEqual(w.left(), [])
  } finally { app.kill(); w.done() }
})

// The board client's own error for a busy store (scripts/message-client.mjs): a 503 MESSAGE_STORE_BUSY saved nothing.
const busyError = () => Object.assign(new Error('MESSAGE_STORE_BUSY'), { isRetryable: true, isRefused: true, isBusy: true })

test('a give-back the board\'s busy store refuses is asked again, so the answer of a locked session is never dropped (#2039)', async () => {
  const w = world([ACKED])
  const errors = []
  const { app, client } = receiver(w, { onError: error => errors.push(error.message) })
  try {
    await app.tick()
    w.hold()
    const cb = callbacks()
    let asks = 0
    cb.unsent = async () => { asks += 1; cb.said.push('unsent'); if (asks <= 2) throw busyError() }
    // Given back, not refused: the delivery ends without an error, so the board keeps the answer queued with its text.
    assert.equal(await deliverWith(client.attached.get(SESSION), cb), undefined)
    assert.deepEqual(cb.said, ['unsent', 'unsent', 'unsent'], 'asked again while the store was busy')
    assert.deepEqual(errors, ['MESSAGE_STORE_BUSY'], 'a busy store is reported once')
    // Another failure is reported and not asked again; the delivery still ends without a refusal.
    const other = callbacks()
    other.unsent = async () => { other.said.push('unsent'); throw new Error('BOARD_UNAVAILABLE') }
    assert.equal(await deliverWith(client.attached.get(SESSION), other), undefined)
    assert.deepEqual(other.said, ['unsent'])
    assert.equal(w.calls().length, 0, 'nothing reached OpenClaw')
  } finally { app.kill(); w.done() }
})

test('a temporary folder that cannot be made leaves the OpenClaw session free for the next answer (#2039)', async () => {
  const w = world([ACKED])
  const { app, client } = receiver(w, { tempDir: join(w.root, 'no-such-folder') })
  try {
    await app.tick()
    const attached = client.attached.get(SESSION)
    const cb = callbacks()
    await assert.rejects(deliverWith(attached, cb), /ENOENT/)
    assert.deepEqual(cb.said, [], 'refused before anything began')
    assert.equal(w.calls().length, 0)
    assert.equal(await attached.options.canReceive(), true, 'not left busy')
    assert.equal(app.sending(), 0)
  } finally { app.kill(); w.done() }
})

test('a reply longer than the output a run keeps still settles by the ACK line it put first (#2039)', async () => {
  const long = 'Teal it is. ' + 'x'.repeat(20_000) + '\n'
  const w = world([{ out: `ACK ${NONCE}\n${long}` }])
  const { app, client } = receiver(w)
  try {
    await app.tick()
    const cb = callbacks()
    const reply = await deliverWith(client.attached.get(SESSION), cb)
    assert.ok(reply.startsWith(`ACK ${NONCE} Teal it is.`), reply.slice(0, 80))
    assert.ok(reply.length <= 200, 'the receipt stays within its limit')
    assert.deepEqual(cb.said, ['starting', 'begin'])
  } finally { app.kill(); w.done() }
})

// Edge rows (wording and the record): the card offers Send on the idle route only, and says where the turn shows.
test('an OpenClaw session card offers Send when idle, never while working or ended, and says the turn shows in the chat once it is opened again (#2039)', () => {
  assert.equal(messagingReceiver.agent, 'openclaw')
  assert.deepEqual(messagingReceiver.surfaces.map(one => one.id), [SURFACE_IDS.cli])
  assert.equal(messagingReceiver.routes.idle.line, 'reopen')
  const connection = { id: 'c-openclaw', agent: 'openclaw', session: SESSION, surface: SURFACE_IDS.cli, turn: 'session', scope: 'session', expires: Date.now() + 60_000 }
  const idle = sendDecision(connection.id, [connection], [], () => 'idle', RECEIVER_ROUTES, Date.now())
  assert.equal(idle.canSend, true)
  assert.equal(idle.line, 'reopen')
  for (const state of ['working', 'ended']) assert.equal(sendDecision(connection.id, [connection], [], () => state, RECEIVER_ROUTES, Date.now()).canSend, false, state)
  for (const s of [EN, ZH_TW, ZH_CN]) {
    const text = routeText('reopen', true, 'openclaw', s, 'idle', undefined, SURFACE_IDS.cli)
    assert.equal(text, s.serveLineReopenOpenClaw)
    assert.notEqual(text, s.serveLineReopen)
    // The owner asked for fewer words and no AI names in these sentences (PR #2042).
    assert.ok(!text.includes('OpenClaw'), text)
  }
  assert.match(EN.serveLineReopenOpenClaw, /background/)
  assert.match(EN.serveLineReopenOpenClaw, /open/)
})

// Live run 2026-11-29 (owner, PR #2042): a first OpenClaw turn took about 85 s. While the receiver it said `starting` to
// still holds the session's connection, that turn is running, so the card reads Delivered past the 20-second clock, not
// Unsure. A claim it never said `starting` for, a connection that lapsed, or a message on another route keeps the clock.
test('while the OpenClaw receiver runs a turn past the 20-second clock, the card reads Delivered, not Unsure, until it lets go (#2039)', async () => {
  const { rowReceipt } = await import('../hooks/serve.ts')
  const { shownMessages } = await import('../hooks/queued-store.ts')
  for (const s of [EN, ZH_TW, ZH_CN]) {
    const now = Date.now()
    const claimed = now - 25_000
    const taken = (over = {}) => [{ id: 'AB-OPENCLAW-9', target: 'c-openclaw', turn: 'session', from: 'board', to: `openclaw:${SESSION}`, text: 'Teal', hash: '0'.repeat(64), origin: 'local', status: 'uncertain', updated: claimed, reply: '', error: '', hops: 1, claimed, line: 'reopen', surface: SURFACE_IDS.cli, ...over }]
    const shown = (messages, expires = now + 60_000) => {
      const held = messages.map(one => ({ ...one, ...('holdUntil' in one ? {} : { holdUntil: expires }) }))
      return rowReceipt('openclaw', SESSION, shownMessages({ messages: held, mailboxes: [] }), now, s).receipt?.shown
    }
    assert.equal(shown(taken())?.state, 'delivered')
    for (const over of [{ awaitsStart: true }, { line: 'now' }, { holdUntil: undefined }]) assert.equal(shown(taken(over))?.state, 'unsure', JSON.stringify(over))
    assert.equal(shown(taken(), now - 1)?.state, 'unsure', 'a lapsed connection')
  }
})

// Live run 2026-11-29: the queued line said the Codex app's words ("once the app quits") for an OpenClaw session, which has
// no app to quit. It says the turn runs in the background; a Codex app message keeps its own words.
test('a queued answer to an OpenClaw session says it runs in the background, and a Codex app one keeps "once the app quits", in every language (#2039)', async () => {
  const { messageStatus } = await import('../hooks/message-status.ts')
  for (const s of [EN, ZH_TW, ZH_CN]) {
    const now = Date.now()
    const queued = to => messageStatus({ id: 'AB-Q-1', to, target: 'c-1', status: 'queued', updated: now, claimed: 0, reply: '', error: '', line: 'reopen' }, now, s)
    const openclaw = queued(`openclaw:${SESSION}`)
    assert.equal(openclaw?.state, 'queued')
    assert.ok(openclaw.line.includes(s.statusWhenBackground), openclaw.line)
    assert.ok(!openclaw.line.includes(s.statusWhenReopen), openclaw.line)
    const codex = queued('codex:11111111-2222-4333-8444-555555555555')
    assert.ok(codex?.line.includes(s.statusWhenReopen), codex?.line)
    assert.notEqual(s.statusWhenBackground, s.statusWhenReopen)
  }
  assert.match(EN.statusWhenBackground, /background/)
})

// Codex review (PR #2042): the installed OpenClaw plugin reports through runCodexLocal, whose block writer
// (putCodexBlock in hooks/codex.ts) records no workspace folder. The board lists the session from that block as it is
// written, and the run takes the OpenClaw state folder as its working folder, since OpenClaw runs a turn in its own
// configured workspace.
test('an OpenClaw session reported through the plugin\'s block writer is listed and answered, though its block names no folder (#2039)', async () => {
  const { putCodexBlock } = await import('../hooks/codex.ts')
  const owner = 'a'.repeat(64)
  const report = (session, state) => ({ agent: 'openclaw', session, turn: null, state, title: 'Synthetic', project: 'Synthetic', steps: ['Pick a colour'], updated: '2026-11-29T00:00:00.000Z' })
  const OTHER = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
  const text = putCodexBlock(putCodexBlock('', report(SESSION, 'waiting'), owner), report(OTHER, 'ended'), 'b'.repeat(64))
  assert.ok(!/ dir=/.test(text), 'the reporter writes no folder')
  assert.deepEqual(openclawSessionsIn(text).map(one => one.id), [SESSION], 'listed, and an ended session is not')
  const w = world([ACKED])
  const { app, client } = receiver(w, { sessions: openclawSessionsIn(text) })
  try {
    await app.tick()
    const one = client.attached.get(SESSION)
    assert.ok(one, 'attached, so the card can offer Send')
    const cb = callbacks()
    assert.equal(await deliverWith(one, cb), `ACK ${NONCE} Teal it is.`)
    const [call] = w.calls()
    assert.equal(call.cwd, w.home, 'run in the OpenClaw state folder')
  } finally { app.kill(); w.done() }
})

// Greptile review (PR #2042): a card imported from another machine (scripts/remote-reporter/merge.py strips `resume=` and
// `dir=`) names no session OpenClaw on this machine knows. It is never listed, so Send never runs a turn here for it; only a
// row carrying the host's own session id (`resume=`, as the plugin's reports do) is.
test('an OpenClaw card imported from another machine, with no resume id, is not listed, so nothing runs here for it (#2039)', () => {
  const imported = `## Synthetic\n<!-- auto session=abcdef01 agent=openclaw source=openclaw-remote owner=${'c'.repeat(64)} state=waiting updated=2026-11-29T00:00:00.000Z -->\n### Remote\n- [?] Orange or teal?\n<!-- /auto session=abcdef01 -->\n`
  assert.deepEqual(openclawSessionsIn(imported), [])
  const local = imported.replace('state=waiting', `state=waiting resume=${SESSION}`)
  assert.deepEqual(openclawSessionsIn(local).map(one => one.id), [SESSION], 'the same row with its host id is listed')
})

test('an OpenClaw session with nothing waiting for it answers the poll without reading the board; one with a message waiting reads it as before (idle CPU)', async () => {
  const w = world([ACKED])
  let isWaiting = false
  const asked = []
  const { app, client, reads } = receiver(w, { hasWaiting: id => { asked.push(id); return isWaiting } })
  try {
    await app.tick()
    const one = client.attached.get(SESSION)
    assert.ok(one, 'attached')
    const before = reads()
    for (let poll = 0; poll < 5; poll++) assert.equal(await one.options.canReceive(), false, 'nothing waits')
    assert.equal(reads(), before, 'no board read while nothing waits')
    assert.deepEqual([...new Set(asked)], [SESSION], 'asked for its own session')
    isWaiting = true
    assert.equal(await one.options.canReceive(), true, 'a message waits')
    assert.ok(reads() > before, 'a waiting message still reads the board\'s state')
    assert.equal(w.calls().length, 0, 'no run without a delivery')
  } finally { app.kill(); w.done() }
})
