// The page's open board request (#359): the board's server from source, the page played by its board
// requests (its etag and x-board-wait), and synthetic boards in a temporary folder. No model, no browser.
// The shipped page's half (it asks again at once while it holds the board) is checked in board.test.mjs,
// where the page script runs; the hook-to-page latency over every host is the L1 journey in
// tests/e2e/l1-first-run.test.mjs.
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { PAGE_EVENT_MS, PAGE_FALLBACK_MS } from './e2e/lib/budget.mjs'
import { pause } from './helpers/wait.mjs'

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
    return next(`${specifier}.ts`, context)
  }
} })
const { startServer, quoteArg } = await import('../scripts/board-serve.ts')
const { boardVersion } = await import('../hooks/board-version.ts')
const { parseProgress } = await import('../hooks/parse.ts')
const { buildView } = await import('../hooks/view.ts')
const { EN } = await import('../hooks/strings-en.ts')
const { SURFACE_IDS } = await import('../hooks/messaging.ts')
const { HOLD_ALIVE_MS, mailboxId } = await import('../hooks/hook-messages.ts')
const { RECEIVER_ROUTES } = await import('../hooks/receiver-routes.ts')

const roots = []
const boards = []
after(async () => {
  for (const board of boards) await board.close()
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

// The project carries the title too: a folded row's title is not in the board's first answer, its project is.
const blockOf = title => `## ${title}\n<!-- auto session=abcd1234 agent=codex state=working updated=2026-11-16T12:00:00Z -->\n### ${title}\n- [~] Check the synthetic routes\n<!-- /auto session=abcd1234 -->\n`

// A board started from source. `fs` stands in for fs.watch; `holdMs` for how long an open request waits.
// `reads` counts how often the server built the board, which is where its file work is.
// `text` is the board's first progress.md, `routes` the receiver routes it sends by.
// `keepSettleMs` is the keep timer's follow-up wait, `keepPollMs` how long it stands down after a page's poll; `shape` may
// change or refuse each read's view.
const startBoard = async ({ fs, addressFile, isOwn, holdMs, keepMs, keepSettleMs, keepPollMs, shape = view => view, idleMs = 0, name = 'progress.md', text = blockOf('First synthetic task'), routes = [] } = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'serve-watch-'))
  roots.push(root)
  const claude = join(root, '.claude')
  mkdirSync(claude)
  const progress = join(claude, name)
  const inbox = join(claude, 'progress-inbox')
  writeFileSync(progress, text)
  const messages = join(root, 'messages')
  mkdirSync(messages)
  let reads = 0
  // Whether each read of the board was the page's poll, which may use what the idle poll kept (#254).
  const looks = []
  let stopped
  const isStopped = new Promise(done => { stopped = done })
  const address = await new Promise((resolve, reject) => {
    startServer({
      port: 0, messagesDirectory: messages, routes, s: EN, ping: {},
      view: isPoll => { reads += 1; looks.push(isPoll === true); return shape(buildView(parseProgress(readFileSync(progress, 'utf8')), [], null, Date.now(), 0, {}, EN)) },
      pending: () => [], act: () => '', tidy: () => '', clean: () => '', sweep: () => {}, sweepMs: 60_000,
      paste: () => ({ isAdded: false, note: '' }), failure: () => null, idleMs,
      ...(addressFile === undefined ? {} : { addressFile: addressFile(root) }),
      watch: { progress, inbox, ...(fs === undefined ? {} : { fs }), ...(isOwn === undefined ? {} : { isOwn }) },
      ...(holdMs === undefined && keepMs === undefined && keepSettleMs === undefined && keepPollMs === undefined ? {} : { boardTimes: { ...(holdMs === undefined ? {} : { holdMs }), ...(keepMs === undefined ? {} : { keepMs }), ...(keepSettleMs === undefined ? {} : { keepSettleMs }), ...(keepPollMs === undefined ? {} : { keepPollMs }) } }),
      onReady: url => { resolve(url); return true },
      onStop: () => { stopped(); reject(new Error('stopped before ready')) },
    })
  })
  const url = new URL(address)
  const origin = `http://127.0.0.1:${url.port}`
  const token = url.searchParams.get('t')
  // The page's board request: with the etag of the board it holds, it waits for a change.
  const ask = async (etag, { headers = {}, page = 'p-watch', signal } = {}) => {
    const response = await fetch(new URL('/api/board', origin), { headers: { 'x-board-token': token, 'x-board-page': page, 'x-board-visible': '1', ...(etag === undefined ? {} : { 'if-none-match': etag, 'x-board-wait': '1' }), ...headers }, ...(signal === undefined ? {} : { signal }) })
    const text = await response.text()
    return { status: response.status, etag: response.headers.get('etag'), text, at: performance.now() }
  }
  const ping = (headers = {}) => fetch(new URL('/api/ping', origin), { headers: { 'x-board-token': token, ...headers } }).then(response => response.json())
  const post = (path, body, headers = {}) => fetch(new URL(path, origin), { method: 'POST', headers: { 'x-board-token': token, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }).then(async response => ({ status: response.status, text: await response.text() }))
  let isClosed = false
  const board = {
    root, claude, progress, inbox, ask, post, ping, isStopped, looks, origin, token, get reads() { return reads },
    // A board written the way the board itself and the hooks write it: a new file renamed over the old one.
    replace: title => {
      const temporary = `${progress}.${process.pid}.tmp`
      writeFileSync(temporary, blockOf(title))
      renameSync(temporary, progress)
    },
    close: async () => {
      if (isClosed) return
      isClosed = true
      await fetch(new URL('/api/close', origin), { method: 'POST', headers: { 'x-board-token': token, 'content-type': 'application/json' }, body: '{}' }).catch(() => undefined)
      await isStopped
    },
  }
  boards.push(board)
  return board
}

// The board's clock counts minutes (its etag floors `now` to the minute, hooks and the page compare at that precision),
// so a wake just after a minute turns answers with a changed board. A part of a test that checks a request stays open,
// or which board answers it, starts clear of the next minute by at least its own length: the server shares this clock.
const clearOfMinute = async ms => {
  const left = 60_000 - (Date.now() % 60_000)
  if (left < ms) await pause(left + 100)
}

// Whether a request is still open after the server had time to answer it: the answer, or undefined.
const settledWithin = (promise, ms) => Promise.race([promise, pause(ms).then(() => undefined)])

test('serve: scratch and own writes stay quiet while foreign and progress changes wake a held request', async () => {
  let folderChange
  const fs = (_path, listener) => {
    const watcher = new EventEmitter()
    watcher.close = () => {}
    if (folderChange === undefined) folderChange = listener
    return watcher
  }
  const own = new Set(['progress-seen.json', 'progress.md', 'progress-inbox'])
  const board = await startBoard({ fs, isOwn: name => own.has(name), holdMs: 60_000 })
  try {
    await clearOfMinute(5000)
    const first = await board.ask()
    const before = board.reads
    const waiting = board.ask(first.etag)
    for (let n = 0; n < 40 && board.reads === before; n += 1) await pause(25)
    assert.ok(board.reads > before, 'the request reached the server')
    const heldReads = board.reads
    writeFileSync(board.progress, blockOf('Foreign companion change'))
    for (const name of ['progress.md.123.board-tmp', 'progress-seen.json.tmp', 'progress.md.tmp-abc-def-3', 'progress.md.agent-board-lock', 'progress.md.agent-board-lock.stale', 'progress.md.last-good', 'progress-questions.json.agent-board-lock.4242.0a1b2c3d.board-tmp', 'progress-seen.json']) folderChange('change', name)
    assert.equal(await settledWithin(waiting, 250), undefined, 'scratch and own writes must not answer the request')
    assert.equal(board.reads, heldReads, 'scratch and own writes must not rebuild the board')

    own.delete('progress-seen.json')
    writeFileSync(join(board.claude, 'progress-seen.json'), '{}')
    folderChange('change', 'progress-seen.json')
    const foreign = await settledWithin(waiting, 2000)
    assert.ok(foreign, 'a foreign write to the same companion wakes the request')
    assert.match(foreign.text, /Foreign companion change/)

    const nextReads = board.reads
    const next = board.ask(foreign.etag)
    for (let n = 0; n < 40 && board.reads === nextReads; n += 1) await pause(25)
    assert.ok(board.reads > nextReads, 'the next request reached the server')
    writeFileSync(board.progress, blockOf('Progress file change'))
    folderChange('change', 'progress.md')
    const progress = await settledWithin(next, 2000)
    assert.ok(progress, 'progress.md wakes even when the predicate claims it')
    assert.match(progress.text, /Progress file change/)

    const inboxReads = board.reads
    const inbox = board.ask(progress.etag)
    for (let n = 0; n < 40 && board.reads === inboxReads; n += 1) await pause(25)
    assert.ok(board.reads > inboxReads, 'the inbox request reached the server')
    writeFileSync(board.progress, blockOf('Inbox folder change'))
    folderChange('change', 'progress-inbox')
    const inboxChanged = await settledWithin(inbox, 2000)
    assert.ok(inboxChanged, 'the inbox wakes even when the predicate claims it')
    assert.match(inboxChanged.text, /Inbox folder change/)

    const nullReads = board.reads
    const noName = board.ask(inboxChanged.etag)
    for (let n = 0; n < 40 && board.reads === nullReads; n += 1) await pause(25)
    assert.ok(board.reads > nullReads, 'the last request reached the server')
    writeFileSync(board.progress, blockOf('Unknown Windows name'))
    folderChange('change', null)
    const unknown = await settledWithin(noName, 2000)
    assert.ok(unknown, 'an unnamed Windows event wakes the request')
    assert.match(unknown.text, /Unknown Windows name/)
  } finally { await board.close() }
})

test('serve: the page redraws from one open request, not a 3 s poll', async () => {
  const board = await startBoard({ holdMs: 60_000 })
  await clearOfMinute(10000)
  const first = await board.ask()
  assert.equal(first.status, 200)
  assert.match(first.text, /First synthetic task/)
  assert.ok(first.etag, 'the board comes with its etag')

  // Nothing changes: the request stays open, and once it has looked at the board on arrival the server
  // reads no file while it waits.
  const waiting = board.ask(first.etag)
  await pause(200)
  const readsBefore = board.reads
  // Longer than main's 2 s poll and the timer's 2 s.
  assert.equal(await settledWithin(waiting, 2500), undefined, 'an unchanged board must not be answered on a timer')
  assert.equal(board.reads, readsBefore, 'the server built the board while nothing changed')

  // A write in place answers it with the new board.
  const writtenAt = performance.now()
  writeFileSync(board.progress, blockOf('Second synthetic task'))
  const second = await waiting
  assert.equal(second.status, 200)
  assert.match(second.text, /Second synthetic task/)
  assert.ok(second.at - writtenAt <= PAGE_EVENT_MS, `the change took ${Math.round(second.at - writtenAt)} ms to answer the open request`)
  assert.notEqual(second.etag, first.etag)

  // So does a new file renamed over progress.md, which a watch on the file itself would miss.
  const renamed = board.ask(second.etag)
  await pause(100)
  const renamedAt = performance.now()
  board.replace('Third synthetic task')
  const third = await renamed
  assert.equal(third.status, 200)
  assert.match(third.text, /Third synthetic task/)
  assert.ok(third.at - renamedAt <= PAGE_EVENT_MS, `the renamed file took ${Math.round(third.at - renamedAt)} ms to answer the open request`)

  // The inbox folder does not exist at the start: the first hook file makes it, and the server looks again.
  const quiet = board.ask(third.etag)
  await pause(100)
  const readsAtInbox = board.reads
  mkdirSync(board.inbox)
  writeFileSync(join(board.inbox, 'codex-turn-1.json'), '{}')
  for (let tries = 0; tries < 40 && board.reads === readsAtInbox; tries += 1) await pause(50)
  assert.ok(board.reads > readsAtInbox, 'a new inbox file did not wake the open request')
  // The board itself is unchanged by that file (this board's inbox stand-in shows nothing), so the request still waits.
  assert.equal(await settledWithin(quiet, 300), undefined, 'an unchanged board was answered after an inbox wake')
  const readsAtSecondFile = board.reads
  writeFileSync(join(board.inbox, 'codex-turn-2.json'), '{}')
  for (let tries = 0; tries < 40 && board.reads === readsAtSecondFile; tries += 1) await pause(50)
  assert.ok(board.reads > readsAtSecondFile, 'the inbox folder made after the start is not watched')
  // After all those real changes the watch is still trusted: nothing is built while nothing changes, longer than the
  // probe's interval (1.5 s) and the timer's (a watch judged deaf would build every 2 s).
  await pause(300)
  const readsQuiet = board.reads
  await pause(2500)
  assert.equal(board.reads, readsQuiet, 'the watch was judged deaf after real changes, and the timer took over')
  await board.close()
  await quiet.catch(() => undefined)
})

test('serve: an open board request with no change is answered "no change" after its wait, and a request without an etag at once', async () => {
  const board = await startBoard({ holdMs: 300 })
  await clearOfMinute(3000)
  const first = await board.ask()
  const plain = await board.ask()
  assert.equal(plain.status, 200, 'a request that holds no board is answered at once')
  const held = await board.ask(first.etag)
  assert.equal(held.status, 304)
  assert.equal(held.etag, first.etag)
  await board.close()
})

test('serve: a connected session that only renews its lease leaves the board unchanged, and a change of the connection does not (#2679)', async () => {
  const board = await startBoard({ holdMs: 300 })
  await clearOfMinute(5000)
  const registered = JSON.parse((await board.post('/api/messages/register', { agent: 'codex', session: 'synthetic-lease', turn: 'turn1', surface: SURFACE_IDS.cli })).text)
  const poll = reason => board.post('/api/messages/poll', { connection: registered.id, secret: registered.secret, turn: 'turn1', receive: false, reason })
  assert.equal((await poll('busy')).status, 200)
  const first = await board.ask()
  const leaseOf = answer => JSON.parse(answer.text).messaging.connections[0].expires
  await pause(20)
  assert.equal((await poll('busy')).status, 200)
  const again = await board.ask()
  assert.ok(leaseOf(again) > leaseOf(first), 'the poll renewed the lease')
  assert.equal((await board.ask(first.etag)).status, 304, 'a renewed lease sent the whole board again')
  assert.equal((await poll('watching')).status, 200)
  const reasoned = await board.ask(first.etag)
  assert.equal(reasoned.status, 200, 'a new reason for not receiving is a change')
  assert.equal((await board.post('/api/messages/disconnect', { connection: registered.id, secret: registered.secret, turn: 'turn1' })).status, 200)
  const gone = await board.ask(reasoned.etag)
  assert.equal(gone.status, 200, 'a connection that ended is a change')
  assert.deepEqual(JSON.parse(gone.text).messaging.connections, [])
  await board.close()
})

test('serve: a press wakes the open board request, and a connector poll that hands out nothing does not', async () => {
  const board = await startBoard({ holdMs: 60_000 })
  await clearOfMinute(4000)
  const first = await board.ask()
  const waiting = board.ask(first.etag)
  await pause(200)
  // A connector polls every 2 s; one that gets no message leaves the board as it was, so it builds nothing.
  const atPoll = board.reads
  const polled = await board.post('/api/messages/poll', { connection: 'synthetic-connection', secret: 'synthetic-secret', turn: 'synthetic-turn' })
  assert.notEqual(polled.status, 200, 'the synthetic connection is unknown')
  await pause(300)
  assert.equal(board.reads, atPoll, 'a connector poll with no message woke the open request')
  // A press may change the board: the open request looks again (and, the board being the same, keeps waiting).
  const atPress = board.reads
  await board.post('/api/tidy', {})
  for (let tries = 0; tries < 40 && board.reads === atPress; tries += 1) await pause(50)
  assert.ok(board.reads > atPress, 'a press did not wake the open request')
  assert.equal(await settledWithin(waiting, 200), undefined, 'an unchanged board was answered after a press')
  await board.close()
  await waiting.catch(() => undefined)
})

test('serve: an agy hold whose looks stop wakes the open board request even when its timer fires before the clock reads the hold gone (#2121)', async () => {
  const conversation = 'synthetic-hold-early-timer'
  const hold = mailboxId('antigravity', conversation)
  const realNow = Date.now
  let board
  try {
    // Shift Date.now forward to 1 s into the next minute before building the fixture and starting the board
    // so updated stays <= now and no clearOfMinute stall is needed (#2168).
    const minuteBase = Math.ceil(realNow.call(Date) / 60_000) * 60_000 + 1_000
    const shift = minuteBase - realNow.call(Date)
    Date.now = () => realNow.call(Date) + shift
    const text = `## Synthetic hold
<!-- auto session=cdef3457 agent=antigravity resume=${conversation} state=waiting updated=${new Date(Date.now()).toISOString()} -->
### Hold early timer fixture
- [?] Blue or green?
<!-- /auto session=cdef3457 -->
`
    board = await startBoard({ holdMs: 60_000, text, routes: RECEIVER_ROUTES })
    assert.equal((await board.post('/api/messages/mailbox-turn', { agent: 'antigravity', session: conversation, surface: SURFACE_IDS.antigravityTui })).status, 200)
    const holdsOf = answer => JSON.parse(answer.text).messaging.holds
    const lineOf = answer => JSON.parse(answer.text).model.asks.find(one => one.session === conversation)?.line
    const first = await board.ask()
    assert.equal(lineOf(first), 'nextTurn')
    const waiting = board.ask(first.etag)
    await pause(200)
    const lastLook = performance.now()
    await board.ping({ 'x-board-hold': hold })
    // Node's timers run on the loop's own time, which can be ahead of Date.now(): when the hold's timer
    // fires, Date.now() can still read the hold alive. A clock 50 ms behind, after the hold's only look, is that case.
    Date.now = () => realNow.call(Date) + shift - 50
    const started = await settledWithin(waiting, 3000)
    assert.ok(started !== undefined, 'a hold that started left the open request waiting')
    assert.equal(lineOf(started), 'now')
    const stopped = await settledWithin(board.ask(started.etag), HOLD_ALIVE_MS + 3000)
    assert.ok(stopped !== undefined, 'a hold whose timer fired early left the open request waiting')
    assert.ok(stopped.at - lastLook >= HOLD_ALIVE_MS - 50, 'the request was woken before the hold had stopped')
    assert.deepEqual(holdsOf(stopped), [])
    assert.equal(lineOf(stopped), 'nextTurn')
  } finally {
    Date.now = realNow
    await board?.close()
  }
})

test('serve: a board request without the token is refused at once, never held', async () => {
  const board = await startBoard({ holdMs: 60_000 })
  const first = await board.ask()
  // The page's waiting request with a wrong token, and with none: the same check as every request answers it.
  for (const token of ['synthetic-wrong-token', '']) {
    const answer = await settledWithin(board.ask(first.etag, { headers: { 'x-board-token': token } }), 2000)
    assert.ok(answer !== undefined, `a request with ${token ? 'a wrong' : 'no'} token was held`)
    assert.ok(answer.status === 401 || answer.status === 403, `a request with ${token ? 'a wrong' : 'no'} token got ${answer.status}`)
    assert.doesNotMatch(answer.text, /First synthetic task/)
  }
  await board.close()
})

test('serve: with a progress file of another name, the inbox folder made later is still watched', async () => {
  const board = await startBoard({ holdMs: 60_000, name: 'tasks.md' })
  await clearOfMinute(5000)
  const first = await board.ask()
  const waiting = board.ask(first.etag)
  await pause(200)
  const before = board.reads
  mkdirSync(board.inbox)
  writeFileSync(join(board.inbox, 'codex-turn-1.json'), '{}')
  for (let tries = 0; tries < 40 && board.reads === before; tries += 1) await pause(50)
  const afterFolder = board.reads
  assert.ok(afterFolder > before, 'the new inbox folder did not wake the open request')
  writeFileSync(join(board.inbox, 'codex-turn-2.json'), '{}')
  for (let tries = 0; tries < 40 && board.reads === afterFolder; tries += 1) await pause(50)
  assert.ok(board.reads > afterFolder, 'a file in the inbox folder made after the start did not wake the open request')
  await board.close()
  await waiting.catch(() => undefined)
})

// A watch that never reports a change, as one that stopped would, and can be made to fail.
const deafWatch = () => {
  const made = []
  const fs = () => {
    const one = new EventEmitter()
    one.close = () => {}
    made.push(one)
    return one
  }
  return { fs, made }
}

describe('serve: independent wait-bound checks run side by side (#2168)', { concurrency: 6 }, () => {
  test('serve: a waiting page is answered when a message passes its 20 s, with no store change, and two waiting pages get the same line (#1843)', async () => {
    const thread = '11111111-2222-4333-8444-555555555555'
    const route = { line: 'now', record: 'docs/validation/synthetic.md', surfaces: [SURFACE_IDS.cli] }
    // A synthetic recorded route that goes in now, for a Codex receiver joined by turn or by session.
    const routes = ['live', 'turn'].map(kind => ({ agent: 'codex', kind, routes: { idle: route, working: route, ended: { line: 'none', record: null, surfaces: [] } } }))
    const text = `## Synthetic watch\n<!-- auto session=abcd1234 agent=codex resume=${thread} state=waiting updated=${new Date().toISOString()} -->\n### Clock fixture\n- [?] Blue or green?\n<!-- /auto session=abcd1234 -->\n`
    const board = await startBoard({ holdMs: 60_000, text, routes })
    try {
      // No wait for the minute: a minute turning only answers a page early with a board that is not yet Unsure, and it asks again.
      assert.equal((await board.post('/api/messages/register', { agent: 'codex', session: thread, turn: 'turn1', surface: SURFACE_IDS.cli, unclaimed: true })).status, 200)
      const ask = JSON.parse((await board.ask()).text).model.asks.find(one => one.session === thread)
      const pressed = await board.post('/api/act', { key: ask.key, type: 'message', id: 'AB-CLOCK-1', text: 'Blue', session: ask.session, asked: ask.text, fp: ask.fp, connection: ask.delivery.id, turn: ask.delivery.turn })
      assert.equal(pressed.status, 200, pressed.text)
      const pressedAt = performance.now()
      const store = join(board.root, 'messages', 'messages.json')
      // What the clock reads: the receipt and when it last changed. (The idle receiver's lease ends meanwhile, and the store
      // notes that it left; that is its own event, not the clock's.)
      const receiptOf = () => JSON.parse(readFileSync(store, 'utf8')).messages.map(({ id, status, updated, claimed, error, reply }) => ({ id, status, updated, claimed, error, reply }))
      const stored = receiptOf()
      const unsure = EN.statusUnsure(EN.statusWhyNoAnswer)
      // Each page holds the board it has and asks again whenever it is answered, until its card reads Unsure.
      const watch = async page => {
        let held = await board.ask(undefined, { page })
        assert.ok(!held.text.includes(unsure), 'the message read Unsure as soon as it was sent')
        while (performance.now() - pressedAt < 26_000) {
          const next = await settledWithin(board.ask(held.etag, { page }), 26_000 - (performance.now() - pressedAt))
          if (next === undefined) break
          assert.equal(next.status, 200, next.text)
          held = next
          if (held.text.includes(unsure)) return held
        }
        return undefined
      }
      // A page in sight, and a second one on the same board (#1843, B4: only now-route messages have this clock).
      const [first, second] = await Promise.all([watch('p-watch'), watch('')])
      assert.ok(first !== undefined, 'the waiting page was not answered when the message passed its 20 s')
      assert.ok(second !== undefined, 'the second waiting page was not answered when the message passed its 20 s')
      const after = first.at - pressedAt
      assert.ok(after >= 19_000 && after <= 25_000, `the page was answered ${Math.round(after)} ms after the press`)
      // One wake answers both: the second page gets the Unsure line at the same time, not at a later check.
      assert.ok(Math.abs(second.at - first.at) < 2_000, `the second page was answered ${Math.round(second.at - first.at)} ms after the first`)
      // Reading the clock is no write: the store holds what the press stored, and a later read still says Unsure.
      assert.deepEqual(receiptOf(), stored)
      assert.ok((await board.ask()).text.includes(unsure))
    } finally { await board.close() }
  })

  test('serve: an agy hold that starts, ends, or stops looking wakes the open board request, and a look that changes nothing does not (#2045)', async () => {
    const conversation = 'synthetic-hold-wake'
    const hold = mailboxId('antigravity', conversation)
    // An agy TUI turn that ended on a question, with the routes the board ships: its card reads `nextTurn` until a hold looks.
    const text = `## Synthetic hold
<!-- auto session=cdef3456 agent=antigravity resume=${conversation} state=waiting updated=${new Date().toISOString()} -->
### Hold wake fixture
- [?] Blue or green?
<!-- /auto session=cdef3456 -->
`
    const board = await startBoard({ holdMs: 60_000, text, routes: RECEIVER_ROUTES })
    try {
      await clearOfMinute(HOLD_ALIVE_MS + 12_000)
      assert.equal((await board.post('/api/messages/mailbox-turn', { agent: 'antigravity', session: conversation, surface: SURFACE_IDS.antigravityTui })).status, 200)
      const holdsOf = answer => JSON.parse(answer.text).messaging.holds
      // What the waiting page draws: the card's line for this session.
      const lineOf = answer => JSON.parse(answer.text).model.asks.find(one => one.session === conversation)?.line
      // The hold lives in memory only: no file changes, so only its look can wake the page that waits.
      const first = await board.ask()
      assert.deepEqual(holdsOf(first), [])
      assert.equal(lineOf(first), 'nextTurn')
      const waiting = board.ask(first.etag)
      await pause(200)
      await board.ping({ 'x-board-hold': hold })
      const started = await settledWithin(waiting, 3000)
      assert.ok(started !== undefined, 'a hold that started left the open request waiting')
      assert.deepEqual(holdsOf(started), [hold])
      assert.equal(lineOf(started), 'now')
      // A look that keeps the hold alive changes nothing: it builds nothing.
      const kept = board.ask(started.etag)
      await pause(200)
      const atKeep = board.reads
      await board.ping({ 'x-board-hold': hold })
      await pause(300)
      assert.equal(board.reads, atKeep, 'a look that kept the hold alive woke the open request')
      // The hold's last word wakes it, and the board it gets reads no hold.
      await board.ping({ 'x-board-hold': hold, 'x-board-hold-end': '1' })
      const ended = await settledWithin(kept, 3000)
      assert.ok(ended !== undefined, 'a hold that ended left the open request waiting')
      assert.deepEqual(holdsOf(ended), [])
      assert.equal(lineOf(ended), 'nextTurn')
      // A hold whose looks stop: the open request is woken once HOLD_ALIVE_MS has passed since its last look.
      const restarted = board.ask(ended.etag)
      await pause(200)
      const lastLook = performance.now()
      await board.ping({ 'x-board-hold': hold })
      const again = await settledWithin(restarted, 3000)
      assert.ok(again !== undefined, 'a hold that started again left the open request waiting')
      assert.equal(lineOf(again), 'now')
      const stopped = await settledWithin(board.ask(again.etag), HOLD_ALIVE_MS + 3000)
      assert.ok(stopped !== undefined, 'a hold whose looks stopped left the open request waiting')
      assert.ok(stopped.at - lastLook >= HOLD_ALIVE_MS - 50, 'the request was woken before the hold had stopped')
      assert.deepEqual(holdsOf(stopped), [])
      assert.equal(lineOf(stopped), 'nextTurn')
    } finally { await board.close() }
  })

  test('serve: an agy hold that changes kind wakes the open board request, so the card stops saying typing ends the wait once only the 30 s hold looks (#2045)', async () => {
    const conversation = 'synthetic-hold-kind'
    const hold = mailboxId('antigravity', conversation)
    const text = `## Synthetic hold
<!-- auto session=cdef3458 agent=antigravity resume=${conversation} state=waiting updated=${new Date().toISOString()} -->
### Hold kind fixture
- [?] Blue or green?
<!-- /auto session=cdef3458 -->
`
    const board = await startBoard({ holdMs: 60_000, text, routes: RECEIVER_ROUTES })
    try {
      await clearOfMinute(12_000)
      assert.equal((await board.post('/api/messages/mailbox-turn', { agent: 'antigravity', session: conversation, surface: SURFACE_IDS.antigravityTui })).status, 200)
      const longOf = answer => JSON.parse(answer.text).messaging.longHolds
      const lineOf = answer => JSON.parse(answer.text).model.asks.find(one => one.session === conversation)?.line
      const first = await board.ask()
      // A 30 s hold looks; then, for a moment, a long hold of the same session looks too, and ends.
      const waiting = board.ask(first.etag)
      await pause(200)
      await board.ping({ 'x-board-hold': hold, 'x-board-hold-run': 'b2b2b2b2' })
      const short = await settledWithin(waiting, 3000)
      assert.ok(short !== undefined, 'the 30 s hold that started left the open request waiting')
      assert.deepEqual(longOf(short), [])
      const toLong = board.ask(short.etag)
      await pause(200)
      await board.ping({ 'x-board-hold': hold, 'x-board-hold-run': 'a1a1a1a1', 'x-board-hold-long': '1' })
      const long = await settledWithin(toLong, 3000)
      assert.ok(long !== undefined, 'a long hold looking beside the 30 s hold left the open request waiting')
      assert.deepEqual(longOf(long), [hold])
      assert.equal(lineOf(long), 'now')
      const toShort = board.ask(long.etag)
      await pause(200)
      await board.ping({ 'x-board-hold': hold, 'x-board-hold-run': 'a1a1a1a1', 'x-board-hold-end': '1' })
      const back = await settledWithin(toShort, 3000)
      assert.ok(back !== undefined, 'the long hold that ended beside a live 30 s hold left the open request waiting')
      assert.deepEqual(longOf(back), [])
      assert.equal(lineOf(back), 'now')
    } finally { await board.close() }
  })

  test('serve: a tab left open does not keep an idle server alive', async () => {
    // The idle exit after 1.5 s; the page asks again at once each time its waiting request runs out.
    const keepAsking = async (board, visible, ms) => {
      let etag = (await board.ask()).etag
      const began = performance.now()
      while (performance.now() - began < ms) {
        try {
          const answer = await board.ask(etag, { headers: { 'x-board-visible': visible } })
          if (answer.status === 200) etag = answer.etag
        } catch { return }
        if (await settledWithin(board.isStopped.then(() => true), 0)) return
      }
    }
    // A tab in sight keeps it up while it waits, so the server does not go while someone reads the board, even when
    // one wait lasts longer than the idle time.
    const watched = await startBoard({ holdMs: 2500, idleMs: 1500 })
    await keepAsking(watched, '1', 4000)
    assert.equal(await settledWithin(watched.isStopped.then(() => true), 0), undefined, 'the server went while a tab in sight was waiting')
    await watched.close()
    // A hidden tab does not: the server goes after its idle time.
    const hidden = await startBoard({ holdMs: 300, idleMs: 1500 })
    await keepAsking(hidden, '0', 15_000)
    assert.ok(await settledWithin(hidden.isStopped.then(() => true), 1000), 'the server stayed up while only a hidden tab was waiting')
  })

  test('serve: what a hidden tab loads on its own as the board changes does not keep an idle server alive (#2468)', async () => {
    // The page's own loads: a folded shelf's rows and the notes a search needs, asked again and again with nothing pressed.
    const keepLoading = async (board, visible, ms) => {
      const began = performance.now()
      while (performance.now() - began < ms) {
        for (const what of ['shelf=stopped', 'notes=cut']) {
          try {
            await fetch(new URL(`/api/item?${what}`, board.origin), { headers: { 'x-board-token': board.token, 'x-board-page': 'p-watch', 'x-board-visible': visible } }).then(response => response.text())
          } catch { return }
        }
        if (await settledWithin(board.isStopped.then(() => true), 300)) return
      }
    }
    // A tab in sight that loads them keeps the server up past its idle time.
    const watched = await startBoard({ idleMs: 1500 })
    await keepLoading(watched, '1', 4000)
    assert.equal(await settledWithin(watched.isStopped.then(() => true), 0), undefined, 'the server went while a tab in sight was loading')
    await watched.close()
    // A hidden tab that loads them does not: the server goes after its idle time.
    const hidden = await startBoard({ idleMs: 1500 })
    await keepLoading(hidden, '0', 15_000)
    assert.ok(await settledWithin(hidden.isStopped.then(() => true), 1000), 'the server stayed up while only a hidden tab was loading')
  })

  test('serve: when the file watch fails, the page still updates within 3 s from a timer check', async () => {
    // The watch cannot be set up at all.
    {
      const board = await startBoard({ holdMs: 60_000, fs: () => { throw Object.assign(new Error('synthetic: no watches left'), { code: 'ENOSPC' }) } })
      await clearOfMinute(5000)
      const first = await board.ask()
      const waiting = board.ask(first.etag)
      await pause(200)
      const writtenAt = performance.now()
      writeFileSync(board.progress, blockOf('Seen without a watch'))
      const answer = await waiting
      assert.equal(answer.status, 200)
      assert.match(answer.text, /Seen without a watch/)
      assert.ok(answer.at - writtenAt <= PAGE_FALLBACK_MS, `without a watch the change took ${Math.round(answer.at - writtenAt)} ms`)
      await board.close()
    }
    // The watch was set up and then stopped with an error (its folder went away on Windows, say).
    {
      const watch = deafWatch()
      const board = await startBoard({ holdMs: 60_000, fs: watch.fs })
      assert.ok(watch.made.length >= 1, 'the server set up a watch')
      await clearOfMinute(5000)
      const first = await board.ask()
      const waiting = board.ask(first.etag)
      await pause(200)
      watch.made[0].emit('error', Object.assign(new Error('synthetic: watch stopped'), { code: 'EPERM' }))
      const failedAt = performance.now()
      writeFileSync(board.progress, blockOf('Missed by the stopped watch'))
      const answer = await waiting
      assert.equal(answer.status, 200)
      assert.match(answer.text, /Missed by the stopped watch/)
      assert.ok(answer.at - failedAt <= PAGE_FALLBACK_MS, `after the watch stopped the change took ${Math.round(answer.at - failedAt)} ms`)
      await board.close()
    }
    // The watch set up fine and never reports anything, and never fails (WSL's /mnt/c, some network mounts).
    {
      const watch = deafWatch()
      const board = await startBoard({ holdMs: 60_000, fs: watch.fs })
      await clearOfMinute(8000)
      const first = await board.ask()
      const waiting = board.ask(first.etag)
      await pause(200)
      const writtenAt = performance.now()
      writeFileSync(board.progress, blockOf('Missed by the deaf watch'))
      const answer = await waiting
      assert.equal(answer.status, 200)
      assert.match(answer.text, /Missed by the deaf watch/)
      assert.ok(answer.at - writtenAt <= PAGE_FALLBACK_MS, `with a deaf watch the change took ${Math.round(answer.at - writtenAt)} ms`)
      // Later changes come from the timer check.
      const next = board.ask(answer.etag)
      await pause(200)
      const laterAt = performance.now()
      writeFileSync(board.progress, blockOf('Seen from the timer'))
      const later = await next
      assert.match(later.text, /Seen from the timer/)
      assert.ok(later.at - laterAt <= PAGE_FALLBACK_MS, `from the timer the change took ${Math.round(later.at - laterAt)} ms`)
      await board.close()
    }
  })

  test('serve: a page waiting on the board counts as open just now, and one replaced while it waits is told at once', async () => {
    const board = await startBoard({ holdMs: 60_000 })
    await clearOfMinute(5000)
    const first = await board.ask()
    const waiting = board.ask(first.etag)
    // Longer than a page's last request alone would keep it "just now": the board command's open-window check reads this.
    await pause(1500)
    const { pageAgo } = await board.ping()
    assert.ok(pageAgo !== null && pageAgo < 500, `a page in sight waiting on the board was last seen ${pageAgo} ms ago`)
    // A newer page asks: the older one's waiting request is answered that the board moved (#265), not after its wait.
    await board.ask(undefined, { page: 'p-newer' })
    const moved = await settledWithin(waiting, 2000)
    assert.ok(moved !== undefined, 'the replaced page was still waiting')
    // Superseded by a newer page, not by a newer server: the page closes itself on this (#2141).
    assert.deepEqual(JSON.parse(moved.text), { moved: true, superseded: true })
    await board.close()
  })

  test('serve: a poll that changes its connection\'s hold reason wakes the open board request, and one that says the same reason again does not (#1511)', async () => {
    const thread = '22222222-3333-4444-8555-666666666666'
    const route = { line: 'now', record: 'docs/validation/synthetic.md', surfaces: [SURFACE_IDS.cli] }
    const routes = ['live', 'turn'].map(kind => ({ agent: 'codex', kind, routes: { idle: route, working: route, ended: { line: 'none', record: null, surfaces: [] } } }))
    const text = `## Synthetic hold\n<!-- auto session=bcde2345 agent=codex resume=${thread} state=waiting updated=${new Date().toISOString()} -->\n### Hold fixture\n- [?] Blue or green?\n<!-- /auto session=bcde2345 -->\n`
    const board = await startBoard({ holdMs: 60_000, text, routes })
    try {
      await clearOfMinute(8000)
      const registered = JSON.parse((await board.post('/api/messages/register', { agent: 'codex', session: thread, turn: 'turn1', surface: SURFACE_IDS.cli })).text)
      const credentials = { connection: registered.id, secret: registered.secret, turn: 'turn1' }
      const first = await board.ask()
      // The reason lives in memory only: no file changes, so only the poll itself can wake the page that waits.
      const waiting = board.ask(first.etag)
      await pause(200)
      const polledAt = performance.now()
      assert.equal((await board.post('/api/messages/poll', { ...credentials, receive: false, reason: 'busy' })).status, 200)
      const woken = await settledWithin(waiting, 3000)
      assert.ok(woken !== undefined, 'a poll that changed the hold reason left the open request waiting')
      assert.ok(woken.at - polledAt < 3000)
      assert.equal(JSON.parse(woken.text).model.asks.find(one => one.session === thread).lineText, EN.serveHoldBusy)
      // The same reason again changes no words: it builds nothing.
      const again = board.ask(woken.etag)
      await pause(200)
      const atSame = board.reads
      assert.equal((await board.post('/api/messages/poll', { ...credentials, receive: false, reason: 'busy' })).status, 200)
      await pause(300)
      assert.equal(board.reads, atSame, 'a poll with the same hold reason woke the open request')
      await board.close()
      await again.catch(() => undefined)
    } finally { await board.close() }
  })
})

test('serve: a custom folder is quoted literally, so $ and backticks reach the shell unchanged (#1304)', () => {
  // Bare folders stay bare; anything else is single-quoted, the way setup quotes its own
  // commands, so a `$` or backtick in the folder never expands in the shell.
  assert.equal(quoteArg('/home/person/custom-data'), '/home/person/custom-data')
  assert.equal(quoteArg('/home/person/my data'), "'/home/person/my data'")
  assert.equal(quoteArg('/home/person/data$cache'), "'/home/person/data$cache'")
  assert.equal(quoteArg('/home/person/data`x`'), "'/home/person/data`x`'")
  assert.equal(quoteArg('/home/person/board"private"/sensitive-project'), "'/home/person/board\"private\"/sensitive-project'")
  assert.equal(quoteArg("/home/person/it's"), process.platform === 'win32' ? "'/home/person/it''s'" : "'/home/person/it'\\''s'")
})

test('serve: a later launcher that reuses the server refreshes its package version (#1304)', async () => {
  const board = await startBoard()
  // Started with no package version: the board says nothing about an update.
  const before = await board.ask()
  assert.equal(before.status, 200, before.text)
  const beforeModel = JSON.parse(before.text).model
  assert.equal(beforeModel.view.versions.package, null)
  assert.equal(beforeModel.health, undefined)
  // A later launcher reusing this server reports its package: the board now names it and
  // the update advice. The server runs in this process with no plugin prelude, so the
  // advice is the plugin one.
  const refreshed = await board.post('/api/package', { version: '9.9.9' })
  assert.equal(refreshed.status, 200, refreshed.text)
  assert.deepEqual(JSON.parse(refreshed.text), { package: '9.9.9' })
  const after = await board.ask()
  assert.equal(after.status, 200, after.text)
  const afterModel = JSON.parse(after.text).model
  assert.equal(afterModel.view.versions.package, '9.9.9')
  assert.deepEqual(afterModel.health, [EN.serveOlderScriptPlugin(boardVersion, '9.9.9')])
  // An older launcher must not take the notice away, and a version that is not three
  // numbers is not a package at all.
  const stale = await board.post('/api/package', { version: '0.0.1' })
  assert.equal(stale.status, 200, stale.text)
  assert.deepEqual(JSON.parse(stale.text), { package: '9.9.9' })
  const bad = await board.post('/api/package', { version: 'next' })
  assert.equal(bad.status, 400, bad.text)
  const kept = await board.ask()
  assert.equal(JSON.parse(kept.text).model.view.versions.package, '9.9.9')
})

test('serve: the update command quotes a $ folder literally, and the phone gets it without the folder (#1304)', async t => {
  const board = await startBoard()
  try {
    const folder = join(board.root, 'data$cache`x')
    mkdirSync(folder)
    writeFileSync(join(folder, 'install-codex.json'), '{}\n')
    const before = globalThis.AGENT_BOARD
    globalThis.AGENT_BOARD = { codexRoot: folder }
    try {
      const refreshed = await board.post('/api/package', { version: '9.9.10' })
      assert.equal(refreshed.status, 200, refreshed.text)
      assert.deepEqual(JSON.parse(refreshed.text), { package: '9.9.10' })
      const after = await board.ask()
      assert.equal(after.status, 200, after.text)
      const afterModel = JSON.parse(after.text).model
      assert.equal(afterModel.view.versions.package, '9.9.10')
      // The folder holds a `$` and backticks: the command quotes it singly, so the shell
      // passes it literally, and the local page shows the whole command.
      const command = 'npx @wenyuchiou/agent-board@9.9.10 setup --agent codex --data-dir \'' + folder + '\''
      assert.deepEqual(afterModel.health, [EN.serveOlderScriptSetup(boardVersion, '9.9.10', command)])
      // The phone's page gets the same advice without the folder, built beside the full
      // command, so no path can leak through it whatever the folder holds.
      const opened = await board.post('/api/lan', {})
      if (opened.status !== 200) {
        t.diagnostic(`No private network address: LAN advice untested; local command still checked. (${opened.text})`)
      } else {
        const lan = new URL(JSON.parse(opened.text).url)
        const response = await fetch(new URL('/api/board', lan), { headers: { 'x-board-token': lan.searchParams.get('t'), 'x-board-page': 'p-watch', 'x-board-visible': '1' } })
        const text = await response.text()
        assert.equal(response.status, 200, text)
        const lanModel = JSON.parse(text).model
        assert.deepEqual(lanModel.health, [EN.serveOlderScriptSetup(boardVersion, '9.9.10', 'npx @wenyuchiou/agent-board@9.9.10 setup --agent codex')])
        assert.equal(lanModel.health[0].includes('data$cache'), false, lanModel.health[0])
      }
    } finally {
      if (before === undefined) delete globalThis.AGENT_BOARD
      else globalThis.AGENT_BOARD = before
    }
  } finally { await board.close() }
})

test('serve: the update command leaves a retired agent out, even with its record kept (#1304)', async () => {
  const board = await startBoard()
  try {
    const folder = join(board.root, 'data')
    mkdirSync(folder)
    writeFileSync(join(folder, 'install-codex.json'), '{}\n')
    // A record from an earlier Gemini CLI setup, kept in the data folder: setup refuses
    // gemini in any selection that is not a removal (#1327), so the advice must not
    // name it.
    writeFileSync(join(folder, 'install-gemini.json'), '{}\n')
    const before = globalThis.AGENT_BOARD
    globalThis.AGENT_BOARD = { codexRoot: folder }
    try {
      const refreshed = await board.post('/api/package', { version: '9.9.11' })
      assert.equal(refreshed.status, 200, refreshed.text)
      assert.deepEqual(JSON.parse(refreshed.text), { package: '9.9.11' })
      const after = await board.ask()
      assert.equal(after.status, 200, after.text)
      const afterModel = JSON.parse(after.text).model
      assert.equal(afterModel.view.versions.package, '9.9.11')
      const command = 'npx @wenyuchiou/agent-board@9.9.11 setup --agent codex --data-dir ' + quoteArg(folder)
      assert.deepEqual(afterModel.health, [EN.serveOlderScriptSetup(boardVersion, '9.9.11', command)])
    } finally {
      if (before === undefined) delete globalThis.AGENT_BOARD
      else globalThis.AGENT_BOARD = before
    }
  } finally { await board.close() }
})

test('serve: only the page\'s board request may read the kept idle-poll view; a press reads the board fresh (#254)', async () => {
  const board = await startBoard()
  const first = await board.ask()
  assert.equal(first.status, 200)
  assert.ok(board.looks.length > 0 && board.looks.every(Boolean), `the board request read ${JSON.stringify(board.looks)}`)
  board.looks.length = 0
  // A reply to a question another pane hid in place, before any watch event: the press must not
  // decide it from the poll's kept copy.
  await board.post('/api/act', { key: 'ask:codex:abcd1234', type: 'send', text: 'yes', session: 'abcd1234' })
  assert.ok(board.looks.length > 0, 'the press never read the board')
  assert.ok(board.looks.every(isPoll => !isPoll), `a press read the kept view: ${JSON.stringify(board.looks)}`)
})

test('serve: with no page open, a changed board is read once, so its finished tasks reach the journal before a newer report replaces them, and an unchanged board is not read (#2529)', async () => {
  // The board's own reading journals a finished task and keeps a question's words (scripts/board-cli.ts); the receivers'
  // polls used to read it every 2 s, and with nothing waiting they no longer do.
  const board = await startBoard({ keepMs: 100 })
  try {
    await pause(300)
    const quiet = board.reads
    await pause(1000)
    assert.equal(board.reads, quiet, 'an unchanged board is not read while no page is open')
    board.replace('Finished synthetic task')
    const changed = board.reads
    for (let n = 0; n < 60 && board.reads === changed; n += 1) await pause(50)
    assert.ok(board.reads > changed, 'a changed board is read with no page open')
    await pause(300)
    const once = board.reads
    await pause(1000)
    assert.equal(board.reads, once, 'read once for a change, not again while the board stays the same')
    // The inbox the hooks write is watched the same way.
    mkdirSync(board.inbox, { recursive: true })
    writeFileSync(join(board.inbox, 'synthetic-report.json'), '{}')
    const inboxed = board.reads
    for (let n = 0; n < 60 && board.reads === inboxed; n += 1) await pause(50)
    assert.ok(board.reads > inboxed, 'a new inbox file is read with no page open')
  } finally { await board.close() }
})

test('serve: while a page polls, the keep timer reads nothing, and it reads a changed board once the polls stop (#2529)', async () => {
  // A page that asks every few seconds without waiting (#254's poll) reads the board itself: a read of the keep timer
  // between its polls would cost what an idle poll must not, and race the page's own reads.
  // Polls 150 ms apart against a 1 s stand-down: a runner that stalls for most of a second still keeps them inside it.
  const board = await startBoard({ keepMs: 50, keepSettleMs: 400, keepPollMs: 1000 })
  try {
    for (let n = 0; n < 40 && board.reads === 0; n += 1) await pause(25)
    board.looks.length = 0
    for (let n = 0; n < 6; n += 1) {
      assert.equal((await board.ask()).status, 200)
      board.replace(`Polled synthetic task ${n}`)
      await pause(150)
    }
    assert.ok(board.looks.length > 0 && board.looks.every(Boolean), `the keep timer read while the page polled: ${JSON.stringify(board.looks)}`)
    board.looks.length = 0
    for (let n = 0; n < 120 && board.looks.length === 0; n += 1) await pause(25)
    assert.deepEqual(board.looks, [false], 'the board changed after the last poll and was not read once the polls stopped')
  } finally { await board.close() }
})

test('serve: a page that stops polling leaves the keep timer to look within one poll\'s gap, so a task finished after the last poll is read before a newer report replaces it (#2529)', async () => {
  // The stand-down after a poll is about the page's own gap between polls, not the settling wait: a report finished after
  // the page closed and replaced a few seconds later must still be read in between.
  const finished = []
  const board = await startBoard({ keepMs: 50, keepSettleMs: 8000, keepPollMs: 600, shape: view => { finished.push(JSON.stringify(view).includes('Finished synthetic task')); return view } })
  try {
    assert.equal((await board.ask()).status, 200)
    board.looks.length = 0
    finished.length = 0
    await pause(100)
    board.replace('Finished synthetic task')
    await pause(1000)
    const atReplace = board.looks.map((isPoll, at) => !isPoll && finished[at])
    board.replace('Newer synthetic task')
    assert.ok(atReplace.includes(true), `the task finished after the last poll was not read before the newer report: ${JSON.stringify(board.looks)}`)
  } finally { await board.close() }
})

test('serve: a slow answer to a page\'s poll does not cut the keep timer\'s stand-down short before the next poll (#2529)', async () => {
  // #254's page asks again a set time after each answer; counting the stand-down from the request, a slow answer would
  // leave a gap before the next poll in which the timer reads a board the page is about to read.
  // A read of 1.5 s and the page's 0.6 s wait after it: counted from the request the gap is 2.1 s, past the 1.5 s
  // stand-down; counted from the answer it is 0.6 s, which leaves 0.9 s for a stalled runner.
  const board = await startBoard({ keepMs: 50, keepSettleMs: 400, keepPollMs: 1500, shape: view => {
    const until = Date.now() + 1500
    while (Date.now() < until) { /* a slow read */ }
    return view
  } })
  try {
    for (let n = 0; n < 160 && board.reads === 0; n += 1) await pause(25)
    board.looks.length = 0
    for (let n = 0; n < 3; n += 1) {
      assert.equal((await board.ask()).status, 200)
      board.replace(`Slowly polled synthetic task ${n}`)
      await pause(600)
    }
    assert.ok(board.looks.length > 0 && board.looks.every(Boolean), `the keep timer read between slow polls: ${JSON.stringify(board.looks)}`)
  } finally { await board.close() }
})

test('serve: an open request the page drops does not hold the keep timer back, so a task finished after the page closed is read (#2529)', async () => {
  // A closed tab drops its open board request without an answer: the stand-down counts from answers sent, so the timer
  // looks again at once rather than wait a poll's gap after the drop.
  // A 3 s stand-down: a drop that started one would hide the next 3 s, far past the 0.9 s this test watches.
  await clearOfMinute(7000)
  const finished = []
  const board = await startBoard({ holdMs: 20_000, keepMs: 50, keepSettleMs: 8000, keepPollMs: 3000, shape: view => { finished.push(JSON.stringify(view).includes('Finished synthetic task')); return view } })
  try {
    const { etag } = await board.ask()
    const dropped = new AbortController()
    const open = board.ask(etag, { signal: dropped.signal }).catch(() => undefined)
    // Past the stand-down counted from that request, so only the drop itself could start a new one.
    await pause(3500)
    board.looks.length = 0
    finished.length = 0
    dropped.abort()
    await open
    await pause(100)
    board.replace('Finished synthetic task')
    await pause(800)
    const read = board.looks.map((isPoll, at) => !isPoll && finished[at])
    board.replace('Newer synthetic task')
    assert.ok(read.includes(true), `the task finished after the page dropped its request was not read before the newer report: ${JSON.stringify(board.looks)}`)
  } finally { await board.close() }
})

test('serve: a page that leaves while its request waits does not hold the keep timer back, so a task finished after it left is read (#2529)', async () => {
  // A closing tab says it left (/api/page-gone) while its board request still waits: that request is told the page
  // moved, with no board, so its answer starts no stand-down and the timer looks again at once.
  await clearOfMinute(7000)
  const finished = []
  const board = await startBoard({ holdMs: 20_000, keepMs: 50, keepSettleMs: 8000, keepPollMs: 3000, shape: view => { finished.push(JSON.stringify(view).includes('Finished synthetic task')); return view } })
  try {
    const { etag } = await board.ask()
    const open = board.ask(etag)
    // Past the stand-down counted from that request, so only the answer the page's leaving brings could start a new one.
    await pause(3500)
    board.looks.length = 0
    finished.length = 0
    assert.equal((await board.post('/api/page-gone', {}, { 'x-board-page': 'p-watch' })).status, 200)
    assert.equal(JSON.parse((await open).text).superseded, true, 'the waiting request was not told the page left')
    await pause(100)
    board.replace('Finished synthetic task')
    await pause(800)
    const read = board.looks.map((isPoll, at) => !isPoll && finished[at])
    board.replace('Newer synthetic task')
    assert.ok(read.includes(true), `the task finished after the page left was not read before the newer report: ${JSON.stringify(board.looks)}`)
  } finally { await board.close() }
})

test('serve: an answer still being written when its page closes does not hold the keep timer back, so a task finished after the page closed is read (#2529)', async () => {
  // A board answer handed to a slow socket reaches the page only when its write ends; a tab that closes first got no
  // board, so the stand-down counts from an answer delivered, not one queued. The write is held here as a busy machine
  // or a slow network would hold it: the board's answers to /api/board are ended 1.5 s late, while this test runs.
  await clearOfMinute(9000)
  const finished = []
  const board = await startBoard({ holdMs: 20_000, keepMs: 50, keepSettleMs: 8000, keepPollMs: 3000, shape: view => { finished.push(JSON.stringify(view).includes('Finished synthetic task')); return view } })
  const realEnd = ServerResponse.prototype.end
  let held = null
  try {
    const { etag } = await board.ask()
    const dropped = new AbortController()
    const open = board.ask(etag, { signal: dropped.signal }).catch(() => undefined)
    // Past the stand-down counted from that request, so only the answer the change below brings could start a new one.
    await pause(3500)
    const isQueued = new Promise(done => {
      ServerResponse.prototype.end = function (...args) {
        if (this.req?.url?.startsWith('/api/board')) {
          held = setTimeout(() => realEnd.apply(this, args), 1500)
          done()
          return this
        }
        return realEnd.apply(this, args)
      }
    })
    board.replace('Waking synthetic task')
    assert.ok(await Promise.race([isQueued.then(() => true), pause(3000).then(() => false)]), 'no board answer was held')
    dropped.abort()
    await open
    board.looks.length = 0
    finished.length = 0
    await pause(100)
    board.replace('Finished synthetic task')
    await pause(800)
    const read = board.looks.map((isPoll, at) => !isPoll && finished[at])
    board.replace('Newer synthetic task')
    assert.ok(read.includes(true), `the task finished after the page closed during its answer was not read before the newer report: ${JSON.stringify(board.looks)}`)
  } finally {
    ServerResponse.prototype.end = realEnd
    if (held !== null) clearTimeout(held)
    await board.close()
  }
})

test('serve: a board answer delivered after its page said it left does not hold the keep timer back, so a task finished after it left is read (#2529)', async () => {
  // A closing tab says it left (/api/page-gone) while its last board answer is still being written; the write ends after,
  // to a page already gone, so it starts no stand-down. The write is held 1.5 s as in the test above.
  await clearOfMinute(9000)
  const finished = []
  const board = await startBoard({ holdMs: 20_000, keepMs: 50, keepSettleMs: 8000, keepPollMs: 3000, shape: view => { finished.push(JSON.stringify(view).includes('Finished synthetic task')); return view } })
  const realEnd = ServerResponse.prototype.end
  let held = null
  try {
    const { etag } = await board.ask()
    const open = board.ask(etag)
    // Past the stand-down counted from that request, so only the late answer could start a new one.
    await pause(3500)
    const isQueued = new Promise(done => {
      ServerResponse.prototype.end = function (...args) {
        if (this.req?.url?.startsWith('/api/board')) {
          held = setTimeout(() => realEnd.apply(this, args), 1500)
          done()
          return this
        }
        return realEnd.apply(this, args)
      }
    })
    board.replace('Waking synthetic task')
    assert.ok(await Promise.race([isQueued.then(() => true), pause(3000).then(() => false)]), 'no board answer was held')
    ServerResponse.prototype.end = realEnd
    assert.equal((await board.post('/api/page-gone', {}, { 'x-board-page': 'p-watch' })).status, 200)
    // The held answer reaches the page after it left.
    assert.equal((await open).status, 200)
    board.looks.length = 0
    finished.length = 0
    await pause(100)
    board.replace('Finished synthetic task')
    await pause(800)
    const read = board.looks.map((isPoll, at) => !isPoll && finished[at])
    board.replace('Newer synthetic task')
    assert.ok(read.includes(true), `the task finished after the page left was not read before the newer report: ${JSON.stringify(board.looks)}`)
  } finally {
    ServerResponse.prototype.end = realEnd
    if (held !== null) clearTimeout(held)
    await board.close()
  }
})

test('serve: with no page open, the board on disk at the start is read after the settling wait, not at once, once more after a change settles, and again after a read that failed or could not save (#2529)', async () => {
  // A finished task already on disk when the server starts is kept too, but not at once: a cold read of a large home
  // takes seconds and would hold up the command's request for its link. A report still being written is kept only once
  // it settles, and a read that throws or reports it could not save (a warning, a shared lock) leaves the task unkept.
  let refusal = null
  const board = await startBoard({ keepMs: 50, keepSettleMs: 400, shape: view => {
    if (refusal === 'throw') throw new Error('synthetic read failure')
    if (refusal === 'told') return { ...view, warning: 'synthetic damage', isWarningTold: true }
    return refusal === 'warning' ? { ...view, warning: 'synthetic journal failure' } : view
  } })
  try {
    await pause(200)
    assert.equal(board.reads, 0, 'the board was read as the server started, before its settling wait')
    for (let n = 0; n < 40 && board.reads === 0; n += 1) await pause(25)
    assert.equal(board.reads, 1, 'the board on disk at the start is read once the settling wait has passed')
    await pause(900)
    assert.equal(board.reads, 1, 'then not again while nothing changes')
    for (const kind of ['throw', 'warning']) {
      refusal = kind
      board.replace(`Finished synthetic task (${kind})`)
      const before = board.reads
      await pause(1300)
      assert.ok(board.reads >= before + 3, `a read that ${kind === 'throw' ? 'failed' : 'could not save'} is tried again: ${board.reads - before} reads`)
      refusal = null
      await pause(900)
      const settled = board.reads
      await pause(900)
      assert.equal(board.reads, settled, `after a good read the ${kind} retries stop`)
    }
    // A line that only says what happened to the file asks for no other read (#2771).
    refusal = 'told'
    board.replace('Finished synthetic task (told)')
    await pause(1300)
    const told = board.reads
    await pause(900)
    assert.equal(board.reads, told, 'a board that says it was damaged is not read again and again')
  } finally { await board.close() }
})

test('serve: the watch on the address file folder is closed on its next event once that folder is removed (#2675)', async () => {
  // An event names no file, or the address file, removed with its folder.
  for (const name of [null, 'board.json']) {
    const watchers = []
    const fs = (path, listener) => {
      const watcher = Object.assign(new EventEmitter(), { path, listener, isClosed: false, close() { this.isClosed = true } })
      watchers.push(watcher)
      return watcher
    }
    let folder = ''
    const board = await startBoard({ fs, holdMs: 60_000, addressFile: root => { folder = join(root, 'address'); mkdirSync(folder); return join(folder, 'board.json') } })
    try {
      const watcher = watchers.find(one => one.path === folder)
      assert.ok(watcher, 'the address file folder is watched')
      rmSync(folder, { recursive: true, force: true })
      watcher.listener('rename', name)
      assert.equal(watcher.isClosed, true, `after an event naming ${name}`)
    } finally {
      await board.close()
    }
  }
})

test('serve: an address file folder that was removed and made again at once is watched anew on the next event (#2694)', async () => {
  for (const name of [null, 'board.json']) {
    const watchers = []
    const fs = (path, listener) => {
      const watcher = Object.assign(new EventEmitter(), { path, listener, isClosed: false, close() { this.isClosed = true } })
      watchers.push(watcher)
      return watcher
    }
    let folder = ''
    const board = await startBoard({ fs, holdMs: 60_000, addressFile: root => { folder = join(root, 'address'); mkdirSync(folder); return join(folder, 'board.json') } })
    const opened = () => watchers.filter(one => one.path === folder && !one.isClosed)
    try {
      const [watcher] = opened()
      watcher.listener('rename', name)
      assert.deepEqual(opened(), [watcher], 'an event of the folder that is still the same one leaves its watch open')
      renameSync(folder, `${folder}-old`)
      mkdirSync(folder)
      watcher.listener('rename', name)
      assert.equal(watcher.isClosed, true, `after an event naming ${name}`)
      assert.equal(opened().length, 1, 'the new folder is watched')
      opened()[0].listener('rename', name)
      assert.equal(opened().length, 1)
    } finally {
      await board.close()
    }
    assert.deepEqual(opened(), [], 'the server closes the new watch as it ends')
  }
})
