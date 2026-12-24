import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { renameSync, writeFileSync } from 'node:fs'
import { ServerResponse, createServer as createHttpServer, request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { pause as delay } from './helpers/wait.mjs'
import { openParts, redeem } from './helpers/open-code.mjs'
import {
  EN, OPEN_LINK_RE, runCli, runServedPageInOrigin, sealLink, startDirectBoard, waitUntil, withCliFixture,
  writeAddressFile,
} from './helpers/one-use-open-kit.mjs'

const { SURFACE_IDS } = await import('../hooks/messaging.ts')
const { RECEIVER_ROUTES } = await import('../hooks/receiver-routes.ts')
const { createMessaging } = await import('../scripts/board-messaging.ts')

// A moved board answers this at once. One that ended in the meantime refuses it, and the test fails.
const isStillThere = async board => { for (let asks = 0; asks < 3; asks += 1) await board.call('/api/ping') }

// A closing board waits for its receivers' goodbye: here until `letGo()`. `isAwaited()`: the board does wait for it.
const holdGoodbye = t => {
  let letGo
  const goodbye = new Promise(done => { letGo = done })
  const realRace = Promise.race
  const race = t.mock.method(Promise, 'race', all => /board-serve\.ts/.test(String(new Error().stack)) ? goodbye : realRace.call(Promise, all))
  return { letGo, isAwaited: () => race.mock.calls.some(call => call.result === goodbye) }
}

const HANDOFF_LINK_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}\/open\/[A-Za-z0-9_-]{16,}$/
const syntheticHandoff = 'http://127.0.0.1:12345/open/synthetic-next-page'

test('a moved server hands the new link to only the first waiting page (#2146)', async () => {
  const board = await startDirectBoard()
  const page = id => ({ 'x-board-page': id })
  try {
    await board.call('/api/board', undefined, page('retired'))
    await board.call('/api/page-gone', {}, page('retired'))
    await board.call('/api/board', undefined, page('waiting-other'))
    await board.call('/api/board', undefined, page('waiting-first'))
    const closed = await board.call('/api/close', { moved: true })
    const moved = await board.moveTo(syntheticHandoff)
    assert.equal(closed.status, 200)
    assert.equal(closed.body.waiting, 2)
    assert.equal(moved.status, 200)
    const retired = await board.call('/api/board', undefined, page('retired'))
    assert.deepEqual(retired.body, { moved: true, superseded: true })
    assert.deepEqual((await board.call('/api/board', undefined, page('waiting-first'))).body, { moved: true, next: syntheticHandoff })
    assert.deepEqual((await board.call('/api/board', undefined, page('waiting-other'))).body, { moved: true })
  } finally { await board.close() }
})

test('the moved-to route rejects invalid links, browser callers and LAN (#2146)', async t => {
  const board = await startDirectBoard()
  try {
    const localPage = { 'x-board-page': 'waiting' }
    await board.call('/api/board', undefined, localPage)
    // A board that is not moving has no tab to hand a link to.
    assert.equal((await board.moveTo(syntheticHandoff)).status, 409)
    const lanMovedTo = address => fetch(new URL('/api/moved-to', address), {
      method: 'POST',
      headers: { 'x-board-token': address.searchParams.get('t'), 'content-type': 'application/json' },
      body: JSON.stringify({ sealed: sealLink(board.linkKey, syntheticHandoff), endsAt: Date.now() + 600_000 }),
    })
    const lan = await board.call('/api/lan', {})
    await t.test('the LAN listener rejects moved-to (#2146)', async t => {
      if (lan.status === 409) return t.skip('no private IPv4 listener available')
      assert.equal(lan.status, 200)
      assert.equal((await lanMovedTo(new URL(lan.body.url))).status, 403)
    })
    assert.equal((await board.call('/api/close', { moved: true })).body.waiting, 1)
    // Moving closes the LAN listener: from there, nothing answers at all.
    if (lan.status === 200) assert.equal(await lanMovedTo(new URL(lan.body.url)).then(res => res.status, () => 'closed'), 'closed')
    for (const url of ['http://localhost:12345/open/synthetic-next-page', `${syntheticHandoff}?other=1`, `${syntheticHandoff}\n`, 123]) {
      assert.equal((await board.moveTo(String(url))).status, 400)
    }
    // A link in the open, one sealed for another board, and no seal at all.
    for (const body of [{ url: syntheticHandoff }, { sealed: sealLink(randomBytes(32).toString('base64url'), syntheticHandoff) }, { sealed: syntheticHandoff }, { sealed: '' }, { sealed: 123 }, {}]) {
      assert.equal((await board.call('/api/moved-to', { ...body, endsAt: Date.now() + 600_000 })).status, 400, JSON.stringify(Object.keys(body)))
    }
    // A good link with no end: the board could not tell when to stop giving it.
    for (const endsAt of [null, 'soon']) assert.equal((await board.moveTo(syntheticHandoff, {}, endsAt)).status, 400, `ends ${endsAt}`)
    assert.equal((await board.call('/api/moved-to', { sealed: sealLink(board.linkKey, syntheticHandoff) })).status, 400, 'no end named')
    assert.equal((await board.moveTo(syntheticHandoff, { origin: board.origin })).status, 403)
    assert.equal((await board.moveTo(syntheticHandoff, { 'x-board-token': 'wrong' })).status, 403)
    // No refused link was kept: the board still takes one, and the waiting tab gets exactly that one.
    assert.equal((await board.moveTo(syntheticHandoff)).status, 200)
    assert.deepEqual((await board.call('/api/board', undefined, localPage)).body, { moved: true, next: syntheticHandoff })
  } finally { await board.close() }
})

test('a handoff link carries no pair key, opens no window, and is dropped when no tab redeems it (#2146)', async () => {
  const board = await startDirectBoard()
  try {
    const handoff = await board.call('/api/open', { handoff: true })
    assert.equal(board.opened.length, 0)
    assert.equal(handoff.status, 200)
    assert.ok(HANDOFF_LINK_RE.test(handoff.body.url), 'the board mints a loopback one-use link')
    const url = new URL(handoff.body.url)
    const code = url.pathname.split('/').at(-1)
    assert.equal(url.hash, '', 'the token holder gets no pair key, even when approvals can be paired')
    const waited = await board.call('/api/open', { waitHandoff: code })
    assert.equal(waited.status, 200)
    assert.equal(waited.body.isRedeemed, false)
    assert.equal((await fetch(url)).status, 403)
  } finally { await board.close() }
})

test('a waiting tab gets a late link, and the old board ends at the same deadline (#2146)', { timeout: 30_000 }, async t => {
  const graceMs = 600_000
  const board = await startDirectBoard({ movedGraceMs: graceMs })
  const page = id => ({ 'x-board-page': id })
  // A hook, since it runs after a timeout too.
  t.after(() => board.close())
  await board.call('/api/board', undefined, page('first'))
  await board.call('/api/board', undefined, page('other'))
  // The test moves the board's clock, and reads each deadline from the timer the board sets: no wait is measured.
  const closedAt = performance.now()
  let now = closedAt
  t.mock.method(performance, 'now', () => now)
  const realSetTimeout = globalThis.setTimeout
  const deadlines = []
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...rest) => {
    const timer = realSetTimeout(run, ms, ...rest)
    if (ms > graceMs / 2) deadlines.push({ endsAfter: now + ms - closedAt, run })
    return timer
  })
  assert.equal((await board.call('/api/close', { moved: true, handoff: true })).body.waiting, 2)
  const held = board.call('/api/board', undefined, page('first'))
  // The new board starts slowly: its link comes well after the close, inside the deadline.
  now += 240_000
  assert.equal((await board.moveTo(syntheticHandoff)).status, 200)
  assert.deepEqual((await held).body, { moved: true, next: syntheticHandoff })
  // The link does not start a new wait: the old board ends at the deadline it took the link by.
  assert.deepEqual(deadlines.map(one => Math.round(one.endsAfter)), [graceMs, graceMs])
  // The other tab never asks again, and at the deadline the old board is gone.
  deadlines.at(-1).run()
  await board.isStopped
  assert.equal(await board.call('/api/board', undefined, page('probe')).then(() => 'answers', () => 'gone'), 'gone')
})

test('a hidden tab that asks after the link has ended gets the moved notice, not the ended link (#2146)', { timeout: 30_000 }, async t => {
  // The link ends 5 s after the new board made it, however long it took to reach this one, and the tab needs a moment to load it.
  for (const [tookMs, waitedMs, status, answer] of [
    [0, 4_000, 200, { moved: true, next: syntheticHandoff }],
    [0, 4_499, 200, { moved: true, next: syntheticHandoff }],
    [0, 4_500, 200, { moved: true }],
    [0, 5_000, 200, { moved: true }],
    [1_000, 3_000, 200, { moved: true, next: syntheticHandoff }],
    [1_000, 4_100, 200, { moved: true }],
    [5_000, 0, 409, { moved: true }],
  ]) {
    const what = `a link that took ${tookMs} ms to come, asked for ${waitedMs} ms later`
    const board = await startDirectBoard({ movedGraceMs: 600_000 })
    t.after(() => board.close())
    const page = { 'x-board-page': 'hidden' }
    await board.call('/api/board', undefined, page)
    // Both clocks stand still but for the steps below: no wait is measured.
    let passed = 0
    const [steadyAt, wallAt] = [performance.now(), Date.now()]
    const clocks = [t.mock.method(performance, 'now', () => steadyAt + passed), t.mock.method(Date, 'now', () => wallAt + passed)]
    assert.equal((await board.call('/api/close', { moved: true, handoff: true })).body.waiting, 1)
    passed += tookMs
    assert.equal((await board.moveTo(syntheticHandoff, {}, wallAt + 5_000)).status, status, what)
    passed += waitedMs
    assert.deepEqual((await board.call('/api/board', undefined, page)).body, answer, what)
    for (const clock of clocks) clock.mock.restore()
  }
})

test('the new board knows that a tab loaded its link for as long as the launcher may ask (#2146)', { timeout: 30_000 }, async t => {
  // The launcher's last wait ends within 2 s of the link; 250 ms later it asks once more, for up to 1.5 s.
  const linkMs = 5_000
  const lastAskMs = linkMs + 2_000 + 250 + 1_500
  const board = await startDirectBoard({ openRedeemMs: linkMs })
  t.after(() => board.close())
  // From before the link is made, a timer the board sets runs only when this test says its time has come, and one it clears
  // never does. The test's own calls set some too: those run as usual.
  const [realSet, realClear] = [globalThis.setTimeout, globalThis.clearTimeout]
  const held = new Map()
  const clocks = [
    t.mock.method(globalThis, 'setTimeout', (run, ms, ...rest) => {
      if (!/\/(?:scripts|hooks)\/[^/]+\.ts/.test(String(new Error().stack))) return realSet(run, ms, ...rest)
      const timer = realSet(() => {}, 2 ** 30).unref()
      held.set(timer, { run, ms })
      return timer
    }),
    t.mock.method(globalThis, 'clearTimeout', timer => { held.delete(timer); realClear(timer) }),
  ]
  const handoff = await board.call('/api/open', { handoff: true })
  assert.ok([...held.values()].some(one => one.ms === linkMs), 'the board set the time the link ends')
  const code = new URL(handoff.body.url).pathname.split('/').at(-1)
  assert.equal((await fetch(handoff.body.url)).status, 200, 'the tab loads the link')
  for (const clock of clocks) clock.mock.restore()
  assert.ok(held.size > 0, 'the board set the time it remembers the link for')
  // The tab can load the link the moment it is made, so each time left counts from there.
  for (const one of held.values()) if (one.ms <= lastAskMs) one.run()
  assert.deepEqual((await board.call('/api/open', { waitHandoff: code })).body, { isRedeemed: true })
  assert.deepEqual((await board.call('/api/open', { dropHandoff: code })).body, { isRedeemed: true }, 'a loaded link is not dropped')
})

test('a moved board whose launcher hands off no link answers a waiting tab at once (#2146)', { timeout: 30_000 }, async t => {
  // --no-open, a remote terminal, or an older launcher: no link is coming, so holding the tab would only delay the moved notice.
  // A tab that was held would wait out the grace, which is longer than this test may run.
  const board = await startDirectBoard({ movedGraceMs: 600_000 })
  const page = { 'x-board-page': 'open-tab' }
  // A hook, since it runs after a timeout too.
  t.after(() => board.close())
  await board.call('/api/board', undefined, page)
  assert.equal((await board.call('/api/close', { moved: true })).body.waiting, 1)
  assert.deepEqual((await board.call('/api/board', undefined, page)).body, { moved: true })
})

// A request whose headers are in and whose body is not: the server says 100 Continue as it hands it to the board, so from here
// on it is past the board's look at whether it is moving, and a read of the board is waiting. `finish` sends the rest.
const startRequest = async (board, path, body, headers = {}) => {
  const text = body === undefined ? '' : JSON.stringify(body)
  let request
  const answer = new Promise((done, fail) => {
    request = httpRequest(new URL(path, board.origin), {
      method: body === undefined ? 'GET' : 'POST', agent: false,
      headers: { 'x-board-token': board.token, ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }), expect: '100-continue', ...headers },
    }, async res => {
      let said = ''
      for await (const chunk of res) said += chunk
      done({ status: res.statusCode, body: JSON.parse(said) })
    })
    request.on('error', fail)
  })
  await Promise.race([new Promise(done => request.once('continue', done)), answer])
  if (text !== '') request.write(text.slice(0, 1))
  return { finish: () => { request.end(text.slice(1)); return answer } }
}

test('a moved board ends only once the answers it gave have gone out, and waits a second past its deadline at most (#2146)', { timeout: 30_000 }, async t => {
  const page = id => ({ 'x-board-page': id })
  const graceMs = 600_000
  const [realEnd, realSet] = [ServerResponse.prototype.end, globalThis.setTimeout]
  const asksAgain = async (board, late) => assert.deepEqual((await board.call('/api/board', undefined, page('retired'))).body, { moved: true, superseded: true })
  const closesAgain = async (board, late) => assert.deepEqual(await late.finish(), { status: 200, body: { waiting: 0 } })
  // Each: the answer that is slow to go out, the close still arriving as the board moves, what happens meanwhile, whether the
  // deadline passes, and how late the board hears of it.
  for (const [what, slow, meanwhile, lateClose = { moved: true }, end = 'sent', lateMs = 0] of [
    ['a tab taken over earlier asks', syntheticHandoff, asksAgain],
    ['a late close moves the board again', syntheticHandoff, closesAgain],
    ['a late close moves the board again, and announces a link', syntheticHandoff, closesAgain, { moved: true, handoff: true }],
    ['the launcher still reads the answer to its close', '"waiting":1', asksAgain],
    ['the deadline passes, and the answer goes out in the second after it', syntheticHandoff, asksAgain, undefined, 'sent late'],
    ['the deadline passes, and the answer never goes out', syntheticHandoff, asksAgain, undefined, 'cut off'],
    ['the board hears of the deadline 400 ms late, and the answer never goes out', syntheticHandoff, asksAgain, undefined, 'cut off', 400],
    ['the board hears of the deadline after its last second, and the answer never goes out', syntheticHandoff, asksAgain, undefined, 'cut off', 1600],
  ]) {
    const board = await startDirectBoard({ movedGraceMs: graceMs })
    t.after(() => board.close())
    // The slow answer goes out when this test says so, and so do the board's deadline and its last second.
    let give
    const given = new Promise(done => { give = done })
    const timers = []
    let clock = 1_000_000, isPast = false
    const mocks = [
      t.mock.method(performance, 'now', () => clock),
      t.mock.method(ServerResponse.prototype, 'end', function (...args) {
        if (!String(args[0]).includes(slow)) return realEnd.apply(this, args)
        give(() => realEnd.apply(this, args))
        return this
      }),
      t.mock.method(globalThis, 'setTimeout', (run, ms, ...rest) => {
        if (!/board-serve\.ts/.test(String(new Error().stack)) || !isPast && ms < graceMs / 2) return realSet(run, ms, ...rest)
        timers.push({ run, ms })
        return realSet(() => {}, 2 ** 30).unref()
      }),
    ]
    await board.call('/api/board', undefined, page('retired'))
    await board.call('/api/page-gone', {}, page('retired'))
    await board.call('/api/board', undefined, page('live'))
    const late = await startRequest(board, '/api/close', lateClose)
    const said = request => request.then(one => one.body, () => 'cut off')
    const closing = said(board.call('/api/close', { moved: true, handoff: true }))
    const letOut = slow === syntheticHandoff ? (assert.deepEqual(await closing, { waiting: 1 }), undefined) : await given
    const asked = said(board.call('/api/board', undefined, page('live')))
    assert.equal((await board.moveTo(syntheticHandoff)).status, 200, what)
    const goOut = letOut ?? await given
    await meanwhile(board, late)
    await isStillThere(board)
    if (end !== 'sent') {
      clock += graceMs + lateMs
      isPast = true
      timers.at(-1).run()
      assert.equal(timers.at(-1).ms, Math.max(0, 1000 - lateMs), `${what}: until one second past the deadline`)
    }
    if (end === 'cut off') timers.at(-1).run()
    else goOut()
    assert.deepEqual(await asked, end === 'cut off' ? 'cut off' : { moved: true, next: syntheticHandoff }, what)
    assert.deepEqual(await closing, { waiting: 1 }, what)
    await board.isStopped
    for (const mock of mocks) mock.mock.restore()
  }
})

test('a tab that leaves as the board moves does not use up the link another tab waits for (#2146)', { timeout: 30_000 }, async t => {
  const page = id => ({ 'x-board-page': id })
  // The tab that leaves has a read of the board waiting, has none, or is the last one the board waits for.
  for (const how of ['asking', 'silent', 'last']) {
    const board = await startDirectBoard({ movedGraceMs: 600_000 })
    t.after(() => board.close())
    await board.call('/api/board', undefined, page('leaves'))
    await board.call('/api/board', undefined, page('stays'))
    // The tab says it goes, and the board moves before that has arrived whole.
    const leaves = await startRequest(board, '/api/page-gone', {}, page('leaves'))
    assert.equal((await board.call('/api/close', { moved: true, handoff: true })).body.waiting, 2)
    const asked = how === 'asking' ? await startRequest(board, '/api/board', undefined, page('leaves')) : undefined
    if (how !== 'last') assert.equal((await leaves.finish()).status, 200)
    assert.equal((await board.moveTo(syntheticHandoff)).status, 200)
    if (asked !== undefined) assert.deepEqual((await asked.finish()).body, { moved: true })
    assert.deepEqual((await board.call('/api/board', undefined, page('stays'))).body, { moved: true, next: syntheticHandoff }, how)
    if (how === 'last') assert.equal((await leaves.finish()).status, 200)
    // No tab is left to wait for, long before the deadline.
    await board.isStopped
  }
})

test('a close still arriving when another launcher announced a link does not cancel the hand-off (#2146)', { timeout: 30_000 }, async t => {
  const page = { 'x-board-page': 'open-tab' }
  const plain = { moved: true }, announces = { moved: true, handoff: true }
  // Each: the close that moves the board, the other launcher's close, and whether that one had begun before the board moved.
  for (const [first, second, hasBegun] of [[announces, plain, true], [announces, plain, false], [plain, announces, true], [plain, announces, false]]) {
    const what = JSON.stringify([first, second, hasBegun])
    const board = await startDirectBoard({ movedGraceMs: 600_000 })
    t.after(() => board.close())
    await board.call('/api/board', undefined, page)
    const begun = hasBegun ? await startRequest(board, '/api/close', second) : undefined
    assert.deepEqual((await board.call('/api/close', first)).body, { waiting: 1 }, what)
    assert.deepEqual(await (begun ?? await startRequest(board, '/api/close', second)).finish(), { status: 200, body: { waiting: 1 } }, what)
    // The board has this read in hand before the link comes: it would have answered it at once if no link were coming.
    const held = await startRequest(board, '/api/board', undefined, page)
    assert.equal((await board.moveTo(syntheticHandoff)).status, 200, what)
    assert.deepEqual((await held.finish()).body, { moved: true, next: syntheticHandoff }, what)
    await board.isStopped
  }
})

test('a board no tab waits on ends only once its answer to the launcher has gone out, and takes no tab after it (#2146)', { timeout: 30_000 }, async t => {
  const board = await startDirectBoard({ movedGraceMs: 600_000 })
  t.after(() => board.close())
  // On their way as the board moves: another launcher's close, and a send.
  const lateClose = await startRequest(board, '/api/close', { moved: true, handoff: true })
  const lateSend = await startRequest(board, '/api/act', { type: 'send' })
  // The next answer to each of these goes out when the test says so.
  const realEnd = ServerResponse.prototype.end
  const told = new Map()
  const whenGiven = path => new Promise(done => told.set(path, done))
  t.mock.method(ServerResponse.prototype, 'end', function (...args) {
    const tell = told.get(this.req.url)
    if (tell === undefined) return realEnd.apply(this, args)
    told.delete(this.req.url)
    tell(() => realEnd.apply(this, args))
    return this
  })
  const closeGiven = whenGiven('/api/close')
  const closing = board.call('/api/close', { moved: true }).then(one => one.body, () => 'cut off')
  const letClose = await closeGiven
  // A tab that opens now gets the moved notice, and no launcher is told that one waits.
  assert.deepEqual((await board.call('/api/board', undefined, { 'x-board-page': 'late-tab' })).body, { moved: true })
  assert.deepEqual((await lateClose.finish()).body, { waiting: 0 })
  const sendGiven = whenGiven('/api/act')
  const refused = lateSend.finish().catch(() => 'cut off')
  const letRefusal = await sendGiven
  await isStillThere(board)
  letClose()
  assert.deepEqual(await closing, { waiting: 0 })
  await isStillThere(board)
  letRefusal()
  assert.deepEqual(await refused, { status: 410, body: { moved: true } })
  await board.isStopped
})

test('a board already closing for good tells a launcher of no tab to hand over (#2146)', { timeout: 30_000 }, async t => {
  // With a Codex receiver, the board waits for its goodbye before it ends: here until the test lets it.
  const board = await startDirectBoard({ codex: { executable: process.execPath, threads: () => [] } })
  const goodbye = holdGoodbye(t)
  t.after(() => { goodbye.letGo(); return board.close() })
  await board.call('/api/board', undefined, { 'x-board-page': 'open-tab' })
  assert.deepEqual((await board.call('/api/close', {})).body, {})
  assert.deepEqual((await board.call('/api/close', { moved: true, handoff: true })).body, {})
  assert.ok(goodbye.isAwaited(), 'the board waits for the goodbye')
  goodbye.letGo()
  await board.isStopped
})

test('a board told to close for good ends, also when that close was still arriving as a launcher announced a link (#2146)', async () => {
  const board = await startDirectBoard({ movedGraceMs: 120_000 })
  const page = { 'x-board-page': 'open-tab' }
  try {
    await board.call('/api/board', undefined, page)
    const late = await startRequest(board, '/api/close', {})
    assert.equal((await board.call('/api/close', { moved: true, handoff: true })).body.waiting, 1)
    assert.equal((await late.finish()).status, 200)
    // Each of these is answered at once: a board that ends is gone within a few.
    let asks = 0
    while (asks < 50 && await board.call('/api/ping').then(() => true, () => false)) asks += 1
    assert.ok(asks < 50, 'the board ends long before its tab would stop waiting for the link')
  } finally { await board.close() }
})

test('while a handoff link waits, a command that asks opens no second window, and once the link is dropped it opens one (#2146)', async () => {
  const board = await startDirectBoard({ ...KEPT_LINK, open: loadAsPage })
  try {
    const handoff = await board.call('/api/open', { handoff: true })
    const code = new URL(handoff.body.url).pathname.split('/').at(-1)
    const asked = await board.call('/api/open', { asApp: true, skipIfLaunching: true })
    assert.deepEqual(asked.body, { isOpen: true, hasTried: true, isRedeemed: false })
    assert.equal(board.opened.length, 0, 'the tab waiting for the link is the window: no second one')
    // The old board refused the link (the launcher's fallback): the link goes, and so does the launch it held.
    assert.equal((await board.call('/api/open', { dropHandoff: code })).status, 200)
    assert.equal((await fetch(handoff.body.url)).status, 403, 'a dropped link opens nothing')
    assert.equal((await board.call('/api/open', { asApp: true, skipIfLaunching: true })).status, 200)
    assert.equal(board.opened.length, 1, 'the window opened instead is not taken for a second one')
  } finally { await board.close() }
})

test('after an update the open tab reloads in place and never shows the moved text (#2146)', async () => {
  const board = await startDirectBoard()
  try {
    for (const [answer, isReloaded] of [
      [{ moved: true, next: syntheticHandoff }, true],
      [{ moved: true, next: 'https://example.invalid/open/synthetic-next-page' }, false],
      [{ moved: true, next: syntheticHandoff, superseded: true }, false],
    ]) {
      const link = (await board.call('/api/open-link', {})).body.url
      const html = await (await fetch(link)).text()
      const page = await runServedPageInOrigin(html, link, new Map(), { boardAnswer: answer })
      await page.firstBoardPoll
      await waitUntil(() => page.replacements().length > 0 || page.mainText().includes(EN.serveMoved), 'the page handles the moved reply')
      assert.deepEqual(page.replacements(), isReloaded ? [syntheticHandoff] : [])
      assert.equal(page.mainText().includes(EN.serveMoved), !isReloaded)
    }
  } finally { await board.close() }
})

// Run from source and stand in only for starting the detached server. Its HTTP routes still run in the test process.
const handoffLauncher = progress => `
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
const clock = process.env.AB_TEST_CLOCK, realNow = performance.now.bind(performance)
performance.now = () => realNow() + (existsSync(clock) ? Number(readFileSync(clock, 'utf8')) : 0)
// The boards answer from the test's process. When that stands still for a while, they are slow, not gone.
const realTimeout = AbortSignal.timeout, realFetch = globalThis.fetch, startedAt = Date.now() - realNow()
AbortSignal.timeout = ms => realTimeout.call(AbortSignal, ms + 600_000)
// Each call has its own connection, for the same reason, and says what time it is for the launcher.
globalThis.fetch = (address, init = {}) => realFetch(address, { ...init, headers: { ...init.headers, connection: 'close', 'x-launcher-clock': String(startedAt + performance.now()) } })
const root = ${JSON.stringify(new URL('../', import.meta.url).href)}
const cli = new URL('scripts/board-cli.ts', root).href
globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, lang: 'en' })}
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(root) && /^\\.\\.?\\//.test(specifier) && !/\\.[a-z]+$/i.test(specifier)) return next(specifier + '.ts', context)
  return next(specifier, context)
}, load(url, context, next) {
  if (!url.startsWith(root) || !url.endsWith('.ts')) return next(url, context)
  let source = readFileSync(new URL(url), 'utf8')
  if (url === cli) {
    const start = /^(  const startPage = .*?=> \\{)$/m
    if (!start.test(source)) throw new Error('Missing detached server starter')
    source = source.replace(start, '$1\\n    return { url: process.env.AB_TEST_READY, stderr: "", readyBy: performance.now() }\\n')
  }
  return { format: 'module', source: stripTypeScriptTypes(source, { mode: 'transform' }), shortCircuit: true }
} })
await import(cli)
`

// The new board's window, as a browser loads it: the code after the # is traded as the page does (#2273).
const loadAsPage = async target => {
  const { origin, code } = openParts(target)
  const loaded = code === '' ? await fetch(target) : await redeem(origin, code)
  await loaded.text()
  return loaded.ok
}

// A server in front of a board: every call passes through, except one that `stand` answers itself (true: it has).
// `lose` names the calls whose answer is cut off after the board has handled them; it is given that answer too.
const inFrontOf = async (origin, { stand, lose = () => false } = {}) => {
  const front = createHttpServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    if (stand?.(req, res, body) === true) return
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => name !== 'host' && name !== 'content-length' && name !== 'connection'))
    const answer = await fetch(new URL(req.url, origin), { method: req.method, headers, body: chunks.length ? body : undefined }).catch(() => null)
    if (answer === null) { res.writeHead(502); res.end(); return }
    const bytes = Buffer.from(await answer.arrayBuffer())
    if (lose(req, body, bytes.toString())) { res.destroy(); return }
    res.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'application/json' })
    res.end(bytes)
  })
  await new Promise(done => front.listen(0, '127.0.0.1', done))
  return { port: front.address().port, close: () => new Promise(done => { front.close(done); front.closeAllConnections() }) }
}

// An older board and the new one that replaces it, with the launcher run from source. The address file names the old board
// at `port`, with the key it wrote there; `record` changes that file, `toUpdated` where the launcher finds the new board.
// `skipAhead(ms)` moves the clock the launcher counts its waits on, and no other.
const withReplacedBoard = async ({ openRedeemMs, movedGraceMs } = {}, runTest) => {
  await withCliFixture({}, async ({ root, run, env, progress, script }) => {
    writeFileSync(script, handoffLauncher(progress))
    const clock = join(root, 'launcher-clock')
    const skipAhead = ms => { writeFileSync(`${clock}.new`, String(ms)); renameSync(`${clock}.new`, clock) }
    const old = await startDirectBoard({ isOlder: true, boardPath: progress, movedGraceMs })
    const updated = await startDirectBoard({ open: loadAsPage, openRedeemMs })
    const launch = ({ port = Number(new URL(old.origin).port), record = {}, toUpdated = updated.origin } = {}) => {
      writeAddressFile(run, progress, JSON.stringify({ pid: process.pid, port, url: `http://127.0.0.1:${port}/?t=${old.token}`, path: progress, built: '0', linkKey: old.linkKey, ...record }))
      return runCli(script, ['--serve'], { ...env, AB_TEST_CLOCK: clock, AB_TEST_READY: `${toUpdated}/?t=${updated.token}` })
    }
    try {
      await runTest({ old, updated, launch, skipAhead })
    } finally {
      await old.close()
      await updated.close()
    }
  })
}

// The old board's open tab: it has asked once, and now waits on its next poll, whose answer is `answer`.
const waitingTab = async old => {
  const page = { 'x-board-page': 'open-before-update' }
  await old.call('/api/board', undefined, page)
  // A poll with nothing new ends after 10 s, and the tab asks again, as the page does: the launcher may take longer to start.
  const ask = async () => {
    for (;;) {
      const res = await old.call('/api/board', undefined, { ...page, 'x-board-wait': '1', 'if-none-match': '*' })
      if (res.status !== 304) return res.body
    }
  }
  // Caught here, so a failed assertion is what the test reports, not the cut poll of a board closed early.
  return { answer: ask().catch(error => ({ error: String(error) })) }
}

const assertPageOpened = result => {
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  assert.ok(result.stdout.trim().endsWith(EN.boardPageWindowOpened), `the launcher reports the page opened: ${result.stdout}`)
  assert.equal(OPEN_LINK_RE.test(result.stdout), false, 'opening the page prints no link')
}

// A link a tab does load is kept far longer than the test runs; one no tab loads goes after 200 ms.
const KEPT_LINK = { openRedeemMs: 120_000 }

const loadLink = async link => {
  assert.match(String(link), HANDOFF_LINK_RE)
  const loaded = await fetch(link)
  await loaded.text()
  return loaded.status
}

test('replacing an older board gives its waiting tab the link and opens no new window (#2146)', { timeout: 60_000 }, () => withReplacedBoard(KEPT_LINK, async ({ old, updated, launch }) => {
  const tab = await waitingTab(old)
  const launched = launch()
  const moved = await tab.answer
  assert.equal(moved.moved, true)
  assert.equal(await loadLink(moved.next), 200, 'the old tab received and redeemed the new link')
  assertPageOpened(await launched)
  assert.equal(updated.opened.length, 0)
}))

test('replacing an older board with no waiting tab opens a window as before (#2146)', { timeout: 60_000 }, () => withReplacedBoard({}, async ({ updated, launch }) => {
  assertPageOpened(await launch())
  assert.equal(updated.opened.length, 1)
}))

test('only a board that has this change hands its tab the link: an older one shows the moved notice at once, and one window opens (#2146)', { timeout: 90_000 }, async () => {
  await withReplacedBoard(KEPT_LINK, async ({ old, updated, launch }) => {
    const tab = await waitingTab(old)
    const launched = launch()
    assert.equal(await loadLink((await tab.answer).next), 200, 'a board that has it')
    assertPageOpened(await launched)
    assert.equal(updated.opened.length, 0)
  })
  await withReplacedBoard({ movedGraceMs: 600_000 }, async ({ old, updated, launch }) => {
    const tab = await waitingTab(old)
    // An older board's address file has no key to seal a link with. A tab held for a link would still wait when the launcher is done.
    const launched = launch({ record: { linkKey: undefined } })
    assert.deepEqual(await Promise.race([tab.answer, launched.then(() => 'held')]), { moved: true })
    assertPageOpened(await launched)
    assert.equal(updated.opened.length, 1)
  })
})

test('when the old board has a waiting tab but refuses the new link, the launcher drops the link and opens one window (#2146)', { timeout: 60_000 }, () => withReplacedBoard({ ...KEPT_LINK, movedGraceMs: 1500 }, async ({ old, updated, launch }) => {
  // It refuses the new board's link, as a board past its moment would.
  const refused = []
  const front = await inFrontOf(old.origin, {
    stand: (req, res) => {
      if (req.url !== '/api/moved-to') return false
      refused.push(req.method)
      res.writeHead(409, { 'content-type': 'application/json' })
      res.end('{}')
      return true
    },
  })
  try {
    const tab = await waitingTab(old)
    assertPageOpened(await launch({ port: front.port }))
    assert.deepEqual(refused, ['POST'], 'the launcher offered the link to the old board once')
    assert.equal(updated.opened.length, 1, 'the refused handoff did not hold back the window')
    const moved = await tab.answer
    assert.equal(moved.moved, true)
    assert.equal(moved.next, undefined, 'the old tab never got a link the old board refused')
  } finally { await front.close() }
}))

test('the new board\'s link goes only to the board that was asked, and otherwise one window opens (#2146)', { timeout: 60_000 }, () => withReplacedBoard(KEPT_LINK, async ({ old, updated, launch }) => {
  // Another server stands at the old board's address.
  const offered = []
  const elsewhere = []
  const second = createHttpServer((req, res) => { elsewhere.push(req.url); req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}') })
  await new Promise(done => second.listen(0, '127.0.0.1', done))
  const front = await inFrontOf(old.origin, {
    stand: (req, res, body) => {
      if (req.url === '/api/close') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"waiting":1}'); return true }
      if (req.url !== '/api/moved-to') return false
      offered.push(body)
      res.writeHead(307, { location: `http://127.0.0.1:${second.address().port}/api/moved-to` })
      res.end()
      return true
    },
  })
  try {
    assertPageOpened(await launch({ port: front.port }))
    assert.equal(offered.length, 1)
    assert.deepEqual(Object.keys(JSON.parse(offered[0])), ['sealed', 'endsAt'])
    // Only the key in the address file reads it, and the board that wrote that file takes it.
    await old.call('/api/board', undefined, { 'x-board-page': 'open-tab' })
    assert.equal((await old.call('/api/close', { moved: true, handoff: true })).body.waiting, 1)
    assert.equal((await old.call('/api/moved-to', JSON.parse(offered[0]))).status, 200)
    const { next } = (await old.call('/api/board', undefined, { 'x-board-page': 'open-tab' })).body
    assert.match(next, HANDOFF_LINK_RE)
    // The whole link, its address and its code: a few letters alone can turn up in any sealed text.
    const sent = offered[0] + Buffer.from(JSON.parse(offered[0]).sealed, 'base64url').toString('latin1')
    for (const part of [next, new URL(next).host, new URL(next).pathname.split('/').at(-1)]) assert.equal(sent.includes(part), false, 'what is sent shows no link')
    assert.deepEqual(elsewhere, [], 'a redirect is not followed')
    assert.equal(updated.opened.length, 1)
  } finally {
    await front.close()
    await new Promise(done => { second.close(done); second.closeAllConnections() })
  }
}))

test('when the answer that the tab loaded the link is lost, the launcher asks again and opens no second window (#2146)', { timeout: 60_000 }, () => withReplacedBoard(KEPT_LINK, async ({ old, updated, launch }) => {
  let lost = 0
  const front = await inFrontOf(updated.origin, { lose: (req, body) => req.url === '/api/open' && body.includes('waitHandoff') && ++lost === 1 })
  try {
    const tab = await waitingTab(old)
    const launched = launch({ toUpdated: `http://127.0.0.1:${front.port}` })
    assert.equal(await loadLink((await tab.answer).next), 200)
    assertPageOpened(await launched)
    assert.equal(lost, 2, 'asked once more')
    assert.equal(updated.opened.length, 0, 'the tab is the one window')
  } finally { await front.close() }
}))

test('when no answer says whether the tab loaded the link, the new board settles it: the tab is the window, or one opens (#2146)', { timeout: 120_000 }, async () => {
  for (const tabDoes of ['loads the link', 'never loads it', 'asks for it once the launcher has asked twice']) {
    const isHidden = tabDoes.startsWith('asks')
    await withReplacedBoard(KEPT_LINK, async ({ old, updated, launch, skipAhead }) => {
      let asks = 0
      let endsAt = 0
      const drops = []
      let isHeard = false
      let loaded = Promise.resolve()
      const front = await inFrontOf(updated.origin, {
        // Each ask is cut off: at once, or once the tab has loaded the link. The hidden tab's launcher hears the answer in the end.
        stand: (req, res, body) => {
          if (req.url !== '/api/open') return false
          if (body.includes('dropHandoff')) drops.push(Number(req.headers['x-launcher-clock']))
          if (!body.includes('waitHandoff') || isHeard) return false
          asks += 1
          void loaded.then(() => res.destroy())
          return true
        },
        lose: (req, body, answer) => {
          if (req.url === '/api/open' && body.includes('"handoff"')) endsAt = JSON.parse(answer).endsAt
          return false
        },
      })
      try {
        const page = { 'x-board-page': 'open-before-update' }
        if (isHidden) await old.call('/api/board', undefined, page)
        const tab = isHidden ? null : await waitingTab(old)
        if (tabDoes === 'loads the link') loaded = tab.answer.then(answer => loadLink(answer.next))
        const launched = launch({ toUpdated: `http://127.0.0.1:${front.port}` })
        await waitUntil(() => asks >= 2, 'the launcher asks again when an answer is lost', 60_000)
        if (isHidden) {
          assert.equal(await loadLink((await old.call('/api/board', undefined, page)).body.next), 200, 'the link still works while the old board gives it')
          isHeard = true
          assertPageOpened(await launched)
          assert.deepEqual(drops, [], 'the launcher heard that the tab loaded the link')
        } else {
          // The link lasts longer than the test runs. Only the launcher's clock goes on, to 2 s before the link ends. The old
          // board gives the link to a tab until 500 ms before that end, so the launcher lets go of it no sooner.
          skipAhead(endsAt - Date.now() - 2000)
          assertPageOpened(await launched)
          assert.equal(drops.length > 0 && drops[0] >= endsAt - 500, true, `the tab ${tabDoes}: the launcher let go ${drops.map(at => Math.round(endsAt - at))} ms before the end of the link`)
          if (tabDoes === 'loads the link') assert.equal(await loaded, 200)
          else assert.equal((await fetch((await tab.answer).next)).status, 403, 'the link the tab never loaded is gone')
        }
        assert.equal(updated.opened.length, tabDoes === 'never loads it' ? 1 : 0, `the tab ${tabDoes}`)
      } finally { await front.close() }
    })
  }
})

test('when the answer with the new link is lost, the link is dropped and one window opens (#2146)', { timeout: 60_000 }, () => withReplacedBoard({ ...KEPT_LINK, movedGraceMs: 1500 }, async ({ old, updated, launch }) => {
  let lost = 0
  const front = await inFrontOf(updated.origin, { lose: (req, body) => req.url === '/api/open' && body.includes('"handoff"') && ++lost === 1 })
  try {
    const tab = await waitingTab(old)
    assertPageOpened(await launch({ toUpdated: `http://127.0.0.1:${front.port}` }))
    assert.equal(lost, 1)
    assert.equal(updated.opened.length, 1, 'the lost link holds back no window')
    assert.deepEqual(await tab.answer, { moved: true })
  } finally { await front.close() }
}))

const QUESTION = [
  '## Demo',
  `<!-- auto session=abcdef01 agent=codex state=waiting updated=${new Date().toISOString()} -->`,
  '### Synthetic task',
  '- [?] Check the routes?',
  '<!-- /auto session=abcdef01 -->',
].join('\n') + '\n'

test('a tab with words typed and not sent keeps them under the moved notice, and the launcher opens one window (#2146)', { timeout: 60_000 }, t => withReplacedBoard(KEPT_LINK, async ({ old, updated, launch }) => {
  writeFileSync(old.progress, QUESTION)
  const link = (await old.call('/api/open-link', {})).body.url
  const page = await runServedPageInOrigin(await (await fetch(link)).text(), link, new Map())
  assert.equal((await page.firstBoardPoll).status, 200)
  await waitUntil(() => page.replyBoxes().length === 1, 'the board draws the question')
  // Typed after the page last drew, while its next poll is under way.
  page.replyBoxes()[0].value = '  Take the second route\n'
  // The link ends when this test says so: after the tab was told of it.
  const linkEnds = []
  const realSet = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...rest) => {
    if (ms !== KEPT_LINK.openRedeemMs) return realSet(run, ms, ...rest)
    linkEnds.push(run)
    return realSet(() => {}, 2 ** 30).unref()
  })
  const launched = launch()
  await waitUntil(() => { page.runTimers(); return page.replacements().length > 0 || page.mainText().includes(EN.serveMoved) }, 'the tab hears that the board moved', 30_000)
  assert.match(String(page.answers().at(-1).next), HANDOFF_LINK_RE, 'the board gave the tab its link')
  assert.deepEqual(page.replacements(), [], 'the tab does not load the new board')
  linkEnds[0]()
  assertPageOpened(await launched)
  assert.ok(page.mainText().includes(EN.serveMovedUnsent), page.mainText())
  assert.deepEqual(page.mainBoxes(), ['  Take the second route\n'], 'the words stay readable, as they were typed')
  assert.equal(updated.opened.length, 1, 'the window opens once')
}))

test('a tab a newer page took over stays open while it holds words not yet sent, and closes when it holds none (#2146)', { timeout: 60_000 }, async () => {
  const board = await startDirectBoard()
  try {
    writeFileSync(board.progress, QUESTION)
    const shown = (await board.call('/api/board')).body
    for (const typed of ['Take the second route', '']) {
      let answerBoard = shown
      const link = (await board.call('/api/open-link', {})).body.url
      const page = await runServedPageInOrigin(await (await fetch(link)).text(), link, new Map(), { boardAnswer: () => answerBoard })
      await waitUntil(() => page.replyBoxes().length === 1, 'the board draws the question')
      page.replyBoxes()[0].value = typed
      answerBoard = { moved: true, superseded: true }
      await waitUntil(() => { page.runTimers(); return page.mainText().includes(EN.serveMoved) }, 'the tab shows the moved notice')
      assert.equal(page.closeCount(), typed === '' ? 1 : 0, `typed: ${JSON.stringify(typed)}`)
      assert.deepEqual(page.mainBoxes(), typed === '' ? [] : [typed])
    }
  } finally { await board.close() }
})

// The board as it answers the page: one question of a connected session and the messages its store holds, the last on the card.
const askedBoard = (shown, messages, { answers = ['North', 'South'], hasCard = true, turn = 1 } = {}) => ({
  ...shown,
  now: Date.now(),
  messaging: { ...shown.messaging, messages },
  model: { ...shown.model, asks: !hasCard ? [] : [{ ...shown.model.asks[0], send: 'connected', line: 'now', ...(answers.length === 0 ? {} : { answers }), delivery: { id: 'synthetic-connection', turn, agent: 'codex' }, ...(messages.length === 0 ? {} : { receipt: messages.at(-1) }) }] },
})
// The last answer of a board that moved, or whose newer page took over: how each message stands, as the board says it.
const movedBoard = (messages, more = { next: syntheticHandoff }) => ({ moved: true, ...more, ...(messages.length === 0 ? {} : { messaging: { messages: messages.map(({ id, status }) => ({ id, status })) } }) })
const messageAs = (status, more = {}) => id => ({ id, status, to: 'codex:abcdef01', shown: { line: status, tone: more.isFailed === true ? 'alert' : 'wait' }, ...more })
const queued = messageAs('queued'), handed = messageAs('uncertain'), accepted = messageAs('accepted'), read = messageAs('acknowledged')
const rejected = messageAs('rejected', { isFailed: true }), ended = messageAs('uncertain', { error: 'TURN_ABORTED', isFailed: true })
const expired = messageAs('uncertain', { error: 'EXPIRED', hasAccepted: true })

test('a tab keeps the words of a send unless the board last said that its agent took them (#2146)', { timeout: 60_000 }, async () => {
  const board = await startDirectBoard()
  try {
    writeFileSync(board.progress, QUESTION)
    const shown = (await board.call('/api/board')).body
    assert.equal(shown.model.asks[0].text, 'Check the routes?')
    const ok = message => Response.json({ ok: true, receipt: message })
    const refused = () => Response.json({ moved: true }, { status: 410 })
    // Each: how the send is answered, what the board's next read says of it, what its last answer says, and whether the words
    // stay. A picked answer is in no reply box, so only the tab has its words.
    for (const [what, answerSend, later, last, isKept, isSuperseded = false] of [
      ['under way', undefined, undefined, undefined, true],
      ['refused by the moving board', refused, undefined, undefined, true],
      ['stored, and then rejected', id => ok(queued(id)), rejected, rejected, true],
      ['stored, and read', id => ok(queued(id)), undefined, read, false],
      ['under way, and the board has it as read', undefined, undefined, read, false],
      // A live receiver says accepted before it hands the words over, a hook once it has printed them, and a turn that failed
      // reads the same after half an hour: only an answer says that the agent has the words.
      ['stored, and accepted', id => ok(queued(id)), undefined, accepted, true],
      ['stored, accepted, and expired', id => ok(queued(id)), undefined, expired, true],
      // In doubt the tab stays: the next board may still refuse these two, and their words would go with them.
      ['stored, and still waiting', id => ok(queued(id)), undefined, queued, true],
      ['stored, and handed over with no word since', id => ok(queued(id)), undefined, handed, true],
      // A send asked again: the board had stored the first one, and its receiver has gone since.
      ['stored already, and rejected', id => ok(rejected(id)), undefined, rejected, true],
      ['stored already, and ended with its turn', id => ok(ended(id)), undefined, ended, true],
      ['stored already, and rejected, in a tab a newer page took over', id => ok(rejected(id)), undefined, rejected, true, true],
      ['read, in a tab a newer page took over', id => ok(queued(id)), undefined, read, false, true],
    ]) {
      let answerBoard = askedBoard(shown, [])
      let sentId = ''
      const link = (await board.call('/api/open-link', {})).body.url
      const page = await runServedPageInOrigin(await (await fetch(link)).text(), link, new Map(), {
        boardAnswer: () => answerBoard,
        answer: (path, init) => {
          if (path !== '/api/act') return undefined
          sentId = JSON.parse(init.body).id
          // With nothing to show in between, the first read after the send's answer is the last one.
          if (later === undefined) answerBoard = moved()
          return answerSend === undefined ? new Promise(() => {}) : Promise.resolve(answerSend(sentId))
        },
      })
      const moved = () => movedBoard(last === undefined ? [] : [last(sentId)], isSuperseded ? { superseded: true } : undefined)
      await page.firstBoardPoll
      await waitUntil(() => page.findByClass('choice').length >= 2, `${what}: the board draws the answers`)
      page.click(page.findByClass('choice').find(node => node.textContent === 'South'))
      page.click(page.findByClass('answer-send')[0])
      await waitUntil(() => sentId !== '', `${what}: the answer is sent`)
      if (later !== undefined) {
        await waitUntil(() => { page.runTimers(); return page.mainText().includes(queued(sentId).shown.line) || page.pollCount() > 2 }, `${what}: the page has its answer`)
        answerBoard = askedBoard(shown, [later(sentId)])
        await waitUntil(() => { page.runTimers(); return page.findByClass('t-alert').length > 0 }, `${what}: the card says so`)
        answerBoard = moved()
      }
      await waitUntil(() => { page.runTimers(); return page.replacements().length > 0 || page.mainText().includes(EN.serveMoved) }, `${what}: the page handles the last answer`)
      assert.deepEqual(page.replacements(), isKept || isSuperseded ? [] : [syntheticHandoff], what)
      assert.deepEqual(page.mainBoxes(), isKept ? ['South'] : [], `${what}: the words stay readable`)
      assert.equal(page.mainText().includes(EN.serveMovedUnsent), isKept, what)
      assert.equal(page.closeCount(), isSuperseded && !isKept ? 1 : 0, what)
    }
  } finally { await board.close() }
})

const buttonIn = (node, label) => {
  for (const one of node.childNodes) {
    const found = one.tag === 'button' && one.textContent === label ? one : buttonIn(one, label)
    if (found !== undefined) return found
  }
  return undefined
}

test('the answers to a tab\'s sends, in whatever order they come, never make it leave with words the board has not called taken (#2146)', { timeout: 120_000 }, async () => {
  const board = await startDirectBoard()
  try {
    writeFileSync(board.progress, QUESTION)
    const shown = (await board.call('/api/board')).body
    const typed = 'Take the second route', newer = 'And then the first one'
    // Each case returns what the board's last answer lists, with what still happens once the board has moved, if anything.
    for (const [what, steps, kept, isTyped = false] of [
      ['answered as stored, after a read said it failed', async ({ send, says, answer }) => { const id = await send('South'); await says([rejected(id)]); await answer(id, queued(id)); return [rejected(id)] }, ['South']],
      // The answer to the send is the last thing the page hears before the board's last answer, which names the message no more.
      ['answered as read while the board moves, after a read said it failed', async ({ send, says, answer }) => { const id = await send('South'); await says([rejected(id)]); return { list: [], after: () => answer(id, read(id)) } }, ['South']],
      ['answered as failed, after a read said it was read', async ({ send, says, answer }) => { const id = await send('South'); await says([read(id)]); await answer(id, ended(id)); return [read(id)] }, []],
      ['answered as read, and the board never named it', async ({ send, answer }) => { const id = await send('South'); await answer(id, read(id)); return [] }, ['South']],
      ['two answers to one message, the refusal last', async ({ send, answer, tryAgain }) => { const id = await send('South'); await tryAgain(id); await answer(id, queued(id), 1); await answer(id, undefined, 0); return [read(id)] }, []],
      ['two answers to one message, the refusal first', async ({ send, answer, tryAgain }) => { const id = await send('South'); await tryAgain(id); await answer(id, undefined, 1); await answer(id, queued(id), 0); return [read(id)] }, []],
      ['refused, though the board had stored it, and it failed later', async ({ send, answer, tryAgain }) => { const id = await send('South'); await tryAgain(id); await answer(id, undefined, 1); const other = await send('North'); await answer(other, queued(other)); return [rejected(id), read(other)] }, ['South']],
      ['failed and sent again, and only the board says it was read', async ({ send, says, answer, again }) => { const id = await send('South'); await answer(id, queued(id)); await says([rejected(id)]); const next = await again(id); return [rejected(id), read(next)] }, []],
      ['failed and sent again, and that one waits', async ({ send, says, answer, again }) => { const id = await send('South'); await answer(id, queued(id)); await says([rejected(id)]); const next = await again(id); return [rejected(id), queued(next)] }, ['South']],
      ['failed, and other words from the same card were read', async ({ send, says, answer }) => { const id = await send('South'); await answer(id, queued(id)); await says([rejected(id)]); const other = await send('North'); await answer(other, queued(other)); return [rejected(id), read(other)] }, ['South']],
      ['refused, and other words were read in its place', async ({ send, answer }) => { await answer(await send('South'), undefined); const other = await send('North'); await answer(other, queued(other)); return [read(other)] }, ['South']],
      ['failed once its card had gone', async ({ send, says, answer }) => { const id = await send('South'); await answer(id, queued(id)); await says([rejected(id)], { hasCard: false }); return [rejected(id)] }, ['South']],
      ['not answered, and read once its card had gone', async ({ send, says }) => { const id = await send('South'); await says([read(id)], { hasCard: false }); return [read(id)] }, []],
      // The store forgets old finished messages: what a read said of one stays true.
      ['read, and no longer in the store', async ({ send, says, answer }) => { const id = await send('South'); await answer(id, queued(id)); await says([read(id)]); return [] }, []],
      ['accepted, and its turn failed after that', async ({ send, says, answer }) => { const id = await send('South'); await answer(id, queued(id)); await says([accepted(id)]); return [ended(id)] }, ['South']],
      ['accepted, failed, and expired half an hour later', async ({ send, says, answer }) => { const id = await send('South'); await answer(id, queued(id)); await says([accepted(id)]); await says([ended(id)]); return [expired(id)] }, ['South']],
      ['failed, and no longer in the store', async ({ send, says, answer }) => { const id = await send('South'); await answer(id, queued(id)); await says([rejected(id)]); return [] }, ['South']],
      // The next turn draws the box anew, so other words can go while the first ones still have no answer.
      ['typed and not answered, and other words from the same card were read', async ({ send, says, answer }) => { await send(typed); await says([], { turn: 2 }); const other = await send(newer); await answer(other, queued(other)); return [read(other)] }, [typed], true],
      // Only the answer to the send empties the box: until it comes, the page cannot tell these words from the same ones typed again.
      ['typed, and only the board says it was read', async ({ send, says, box }) => { const id = await send(typed); await says([read(id)]); assert.equal(box().value, typed, 'the box keeps the words until the send is answered'); return [read(id)] }, [typed], true],
      ['typed, read with no answer to the send, the box emptied and the same words typed again', async ({ send, says, box }) => { const id = await send(typed); box().value = ''; await says([read(id)], { turn: 2 }); box().value = typed; return [read(id)] }, [typed], true],
      ['typed, taken, and the same words typed once more', async ({ send, answer, box }) => { const id = await send(typed); await answer(id, queued(id)); assert.equal(box().value, '', 'the box is empty'); box().value = typed; return [read(id)] }, [typed], true],
      ['typed, then other words typed, and only the board says the first were read', async ({ send, says, box }) => { const id = await send(typed); box().value = newer; await says([read(id)]); return [read(id)] }, [newer], true],
      ['typed and refused, then sent again and read', async ({ send, answer, box }) => { const id = await send(typed); await answer(id, undefined); assert.equal(box().value, typed, 'a refusal leaves the words in the box'); assert.equal(await send(typed), id, 'the same words are the same message'); await answer(id, queued(id)); return [read(id)] }, [], true],
      ['typed and refused, then sent again and not answered, and other words were read', async ({ send, says, answer }) => { const id = await send(typed); await answer(id, undefined); await send(typed); await says([], { turn: 2 }); const other = await send(newer); await answer(other, queued(other)); return [read(other)] }, [typed], true],
      ['typed and refused', async ({ send, answer }) => { await answer(await send(`  ${typed}\n`), undefined); return [] }, [`  ${typed}\n`], true],
    ]) {
      const options = { answers: isTyped ? [] : ['North', 'South'] }
      let answerBoard = askedBoard(shown, [], options)
      const sends = []
      const link = (await board.call('/api/open-link', {})).body.url
      const page = await runServedPageInOrigin(await (await fetch(link)).text(), link, new Map(), {
        boardAnswer: () => answerBoard,
        // No send is answered until the test says so; the page asks again under the same id meanwhile.
        answer: (path, init) => path === '/api/act' ? new Promise(done => { sends.push({ id: JSON.parse(init.body).id, done }) }) : undefined,
      })
      const triesOf = id => sends.filter(one => one.id === id)
      const sentAfter = async (press, why) => {
        const count = sends.length
        press()
        await waitUntil(() => sends.length > count, `${what}: ${why}`)
        return sends.at(-1).id
      }
      const does = {
        box: () => page.replyBoxes()[0],
        send: words => sentAfter(() => {
          if (isTyped) page.replyBoxes()[0].value = words
          else page.click(page.findByClass('choice').find(node => node.textContent === words))
          const go = isTyped ? buttonIn(page.findByClass('composer')[0], EN.serveSend('Codex')) : page.findByClass('answer-send')[0]
          assert.notEqual(go.disabled, true, `${what}: ${words} can be sent`)
          page.click(go)
        }, `${words} is sent`),
        again: () => sentAfter(() => page.click(buttonIn(page.findByClass('receipt-box')[0], EN.serveRetry)), 'it is sent again'),
        // With no answer within 2 s the page asks again under the same id.
        tryAgain: async id => { const count = triesOf(id).length; await waitUntil(() => { page.runTimers(); return triesOf(id).length > count }, `${what}: the page asks again`) },
        // Answers one try, or all. Without a receipt, the board refuses the send.
        answer: async (id, receipt, only) => {
          for (const [i, one] of triesOf(id).entries()) if (only === undefined || only === i) one.done(receipt === undefined ? Response.json({ ok: false, note: 'Synthetic note' }, { status: 409 }) : Response.json({ ok: true, receipt }))
          await delay(50)
        },
        // The second read starts once the page has handled the first.
        says: async (messages, more = {}) => {
          answerBoard = askedBoard(shown, messages, { ...options, ...more })
          const polls = page.pollCount()
          await waitUntil(() => { page.runTimers(); return page.pollCount() > polls + 1 }, `${what}: the page reads the board`)
        },
      }
      await waitUntil(() => isTyped ? page.replyBoxes().length === 1 : page.findByClass('choice').length >= 2, `${what}: the board draws the question`)
      const last = await steps(does)
      answerBoard = movedBoard(last.list ?? last)
      await last.after?.()
      await waitUntil(() => { page.runTimers(); return page.replacements().length > 0 || page.mainText().includes(EN.serveMoved) }, `${what}: the page handles the moved reply`)
      assert.deepEqual(page.mainBoxes(), kept, what)
      assert.deepEqual(page.replacements(), kept.length === 0 ? [syntheticHandoff] : [], what)
    }
  } finally { await board.close() }
})

test('a tab keeps the words of a reply the board runs itself until the board says that run ended well (#2146)', { timeout: 60_000 }, async () => {
  const board = await startDirectBoard()
  try {
    writeFileSync(board.progress, QUESTION)
    const shown = (await board.call('/api/board')).body
    const [ask] = shown.model.asks
    const typed = 'Take the second route', newer = 'And then the first one'
    const failed = { ok: false, note: 'Synthetic failure' }, done = { ok: true, note: 'Synthetic result' }
    // Each case says what the board answers, in order: the start of a run, or its result in a read or in the last answer.
    for (const [what, steps, kept, isPicked = false] of [
      ['started, then failed', async ({ send, starts, says }) => { await send(typed); await starts(); await says(failed) }, [typed]],
      ['failed before the late answer that it started, and read once more', async ({ send, starts, says }) => { await send(typed); await says(failed); await starts(); await says(failed) }, [typed]],
      ['started, then done', async ({ send, starts, says }) => { await send(typed); await starts(); await says(done) }, []],
      ['done before the late answer that it started', async ({ send, starts, says }) => { await send(typed); await says(done); await starts() }, []],
      ['started, and only a reply from another tab is done', async ({ send, starts, says }) => { await send(typed); await starts(); await says(done, 'another press') }, [typed]],
      ['failed, then other words from the card done', async ({ send, starts, says }) => { await send(typed); await starts(); await says(failed); await send(newer); await starts(); await says(done) }, [typed]],
      ['done, then its result gone with the next reply to the session, which fails', async ({ send, starts, says }) => { await send(typed); await starts(); await says(done); await send(newer); await starts(); await says(failed) }, [newer]],
      ['failed, then sent again and done', async ({ send, starts, says }) => { await send(typed); await starts(); await says(failed); await send(typed); await starts(); await says(done) }, []],
      ['done, and only the last answer says so', async ({ send, starts, last }) => { await send(typed); await starts(); last(done) }, []],
      ['failed, and only the last answer says so', async ({ send, starts, last }) => { await send(typed); await starts(); last(failed) }, [typed]],
      ['not answered, and other words typed', async ({ send, box }) => { await send(typed); box().value = newer }, [newer, typed]],
      ['refused, since an earlier reply still ran, which is then done', async ({ send, starts, says }) => { await send('South'); await starts(409); await says(done, 'another press') }, ['South'], true],
    ]) {
      const asked = { ...shown, model: { ...shown.model, asks: [{ ...ask, send: 'send', line: 'reopen', ...(isPicked ? { answers: ['North', 'South'] } : {}) }] } }
      let answerBoard = asked, ran = {}
      const sends = []
      const link = (await board.call('/api/open-link', {})).body.url
      const page = await runServedPageInOrigin(await (await fetch(link)).text(), link, new Map(), {
        boardAnswer: () => answerBoard,
        answer: (path, init) => path === '/api/act' ? new Promise(answer => { sends.push({ sent: JSON.parse(init.body), answer }) }) : undefined,
      })
      const reads = async () => {
        const polls = page.pollCount()
        await waitUntil(() => { page.runTimers(); return page.pollCount() > polls + 1 }, `${what}: the page reads the board`)
      }
      await waitUntil(() => isPicked ? page.findByClass('choice').length >= 2 : page.replyBoxes().length === 1, `${what}: the board draws the question`)
      await steps({
        box: () => page.replyBoxes()[0],
        send: async words => {
          const count = sends.length
          if (isPicked) {
            page.click(page.findByClass('choice').find(node => node.textContent === words))
            page.click(page.findByClass('answer-send')[0])
          } else {
            page.replyBoxes()[0].value = words
            page.click(buttonIn(page.findByClass('composer')[0], EN.serveSend('Codex')))
          }
          await waitUntil(() => sends.length > count, `${what}: the reply is sent`)
          assert.deepEqual([sends.at(-1).sent.type, sends.at(-1).sent.text], ['send', words], what)
        },
        // As the board answers a reply it runs itself: 202 once it started, 409 when it did not.
        starts: async (status = 202) => {
          sends.at(-1).answer(Response.json({ note: 'Synthetic start' }, { status }))
          await delay(50)
          await reads()
        },
        says: async (result, press = sends.at(-1).sent.press) => {
          answerBoard = { ...asked, replies: [{ ...result, at: Date.now() + 1, key: ask.key, press }] }
          await reads()
        },
        last: ({ ok }) => { ran = { replies: [{ press: sends.at(-1).sent.press, ok }] } },
      })
      answerBoard = { ...movedBoard([]), ...ran }
      await waitUntil(() => { page.runTimers(); return page.replacements().length > 0 || page.mainText().includes(EN.serveMoved) }, `${what}: the page handles the moved reply`)
      assert.deepEqual(page.mainBoxes(), kept, what)
      assert.deepEqual(page.replacements(), kept.length === 0 ? [syntheticHandoff] : [], what)
    }
  } finally { await board.close() }
})

// Told when the board lets a read wait, by the timer it sets for that: from then on the read is waiting. That timer never
// comes: only what the test does ends the wait.
const whenHeld = (t, holdMs) => new Promise(done => {
  const realSetTimeout = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...rest) => {
    if (ms !== holdMs) return realSetTimeout(run, ms, ...rest)
    done()
    return realSetTimeout(() => {}, 2 ** 30).unref()
  })
})

test('a moved board says in its last answer which messages were taken, and the next board still has those (#2146)', { timeout: 30_000 }, async t => {
  const holdMs = 23_456
  // The messages' clock stands still, so no receiver here loses its place on a slow computer.
  const clock = Date.now()
  t.mock.method(Date, 'now', () => clock)
  // With a Codex receiver, a moved board keeps its messages open until that has said goodbye: here until the test lets it.
  const board = await startDirectBoard({ routes: RECEIVER_ROUTES, boardTimes: { holdMs }, codex: { executable: process.execPath, threads: () => [] } })
  const goodbye = holdGoodbye(t)
  const isHeld = whenHeld(t, holdMs)
  const stored = join(board.root, 'messages')
  try {
    const session = n => `11111111-2222-4333-8444-55555555555${n}`
    writeFileSync(board.progress, ['## Demo', ...[1, 2, 3, 4, 5].flatMap(n => [
      `<!-- auto session=abcdef0${n} agent=codex resume=${session(n)} state=waiting updated=${new Date().toISOString()} -->`,
      `### Synthetic task ${n}`,
      '- [~] Synthetic step',
      `<!-- /auto session=abcdef0${n} -->`,
    ])].join('\n') + '\n')
    const register = async (n, more = {}) => (await board.call('/api/messages/register', { agent: 'codex', session: session(n), scope: 'session', turn: 'session', surface: SURFACE_IDS.codexDaemon, ...more })).body
    const send = async (id, target) => {
      const sent = await board.call('/api/messages/send', { id, text: `Synthetic ${id}`, target: target.id, turn: 'session' })
      assert.equal(sent.body.status, 'queued', `${id}: ${sent.text}`)
    }
    const [stays, left, took, stopped, works] = [await register(1), await register(2, { unclaimed: true }), await register(3), await register(4), await register(5)]
    const own = one => ({ connection: one.id, secret: one.secret })
    const report = async (one, status, error) => {
      const [claimed] = (await board.call('/api/messages/poll', { ...own(one), turn: 'session', receive: true })).body.messages
      const said = await board.call('/api/messages/receipt', { ...own(one), id: claimed.id, nonce: claimed.nonce, status, ...(error === undefined ? { reply: `ACK ${claimed.nonce}` } : { error }) })
      assert.equal(said.status, 200, said.text)
    }
    // Its receiver says no goodbye, so the next board refuses it, and its words go.
    await send('AB-WAITING', stays)
    // An automatic receiver that leaves keeps what it had queued for the next one.
    await send('AB-LEFT', left)
    assert.equal((await board.call('/api/messages/disconnect', { ...own(left), turn: 'session' })).status, 200)
    await send('AB-TAKEN', took)
    await report(took, 'acknowledged')
    await send('AB-ENDED', stopped)
    await report(stopped, 'uncertain', 'TURN_ABORTED')
    await send('AB-ACCEPTED', works)
    await report(works, 'accepted')
    const tab = id => ({ 'x-board-page': id })
    const ask = (id, more = {}) => board.call('/api/board', undefined, { ...tab(id), ...more }).then(one => one.body)
    const statusOf = answer => answer.messaging.messages.map(one => [one.id, one.status])
    const stands = [['AB-WAITING', 'queued'], ['AB-LEFT', 'queued'], ['AB-TAKEN', 'acknowledged'], ['AB-ENDED', 'uncertain'], ['AB-ACCEPTED', 'accepted']]
    const last = { moved: true, messaging: { messages: stands.map(([id, status]) => ({ id, status })) } }
    assert.deepEqual(statusOf(await ask('first')), stands, 'a read of the board')
    // A newer page takes a tab over: while its request waits, or before its next one. That is its last answer too.
    const held = ask('first', { 'x-board-wait': '1', 'if-none-match': '*' })
    await isHeld
    await ask('second')
    assert.deepEqual(await held, { ...last, superseded: true }, 'taken over while it waited')
    await ask('open-before-update')
    assert.deepEqual(await ask('second'), { ...last, superseded: true }, 'taken over before it asked')
    // A send on its way as the board moves is refused like any later one, so the next board does not have it too. Its receiver
    // is free and the messages are still open, so nothing else refuses it.
    const sending = await startRequest(board, '/api/messages/send', { id: 'AB-LATE', text: 'Synthetic AB-LATE', target: took.id, turn: 'session' })
    assert.equal((await board.call('/api/close', { moved: true, handoff: true })).body.waiting, 1)
    assert.ok(goodbye.isAwaited(), 'the messages stay open for the goodbye')
    assert.deepEqual(await sending.finish(), { status: 410, body: { moved: true } })
    assert.equal((await board.call('/api/messages/disconnect', { ...own(took), turn: 'session' })).status, 200, 'that receiver can still say goodbye: the messages are open')
    goodbye.letGo()
    assert.deepEqual(await ask('second'), { ...last, superseded: true }, 'taken over before the board moved')
    assert.equal((await board.moveTo(syntheticHandoff)).status, 200)
    assert.deepEqual(await ask('open-before-update'), { ...last, next: syntheticHandoff }, 'the last answer of the moved board')
    await board.isStopped
    const next = createMessaging(stored)
    try {
      const has = new Map(next.snapshot(Date.now()).messages.map(one => [one.id, one.status]))
      assert.deepEqual([...has], [['AB-WAITING', 'rejected'], ['AB-LEFT', 'queued'], ['AB-TAKEN', 'acknowledged'], ['AB-ENDED', 'uncertain'], ['AB-ACCEPTED', 'accepted']], 'the next board, opened on the same store')
    } finally { next.close() }
  } finally { goodbye.letGo(); await board.close() }
})

test('a moved board says in its last answer how the replies it ran itself ended, and tells a page without an id nothing of them (#2146)', { timeout: 60_000 }, async t => {
  const board = await startDirectBoard({ allowResume: true })
  t.after(() => board.close())
  // Stands in for the agent: it takes the reply, and ends well unless the reply says to fail.
  const agent = join(board.root, 'codex-stand-in.mjs')
  writeFileSync(agent, "let said = ''\nfor await (const part of process.stdin) said += part\nprocess.exitCode = said.includes('fail') ? 1 : 0\n")
  const before = process.env.AGENT_BOARD_CODEX
  process.env.AGENT_BOARD_CODEX = agent
  t.after(() => { if (before === undefined) delete process.env.AGENT_BOARD_CODEX; else process.env.AGENT_BOARD_CODEX = before })
  const at = new Date().toISOString()
  writeFileSync(board.progress, ['## Demo', ...[1, 2].flatMap(n => [
    `<!-- auto session=abcdef0${n} agent=codex state=ended updated=${at} resume=11111111-2222-4333-8444-55555555555${n} dir=${encodeURIComponent(board.root)} -->`,
    `### Synthetic task ${n}`,
    `- [?] Which route, ${n}?`,
    `<!-- /auto session=abcdef0${n} -->`,
  ])].join('\n') + '\n')
  const tab = { 'x-board-page': 'open-before-update' }
  const { stopped } = (await board.call('/api/board?shelves=all', undefined, tab)).body.model
  // The third goes to the first one's session, so on the board its result takes the place of the first. Every run ends while
  // no tab reads the board: only the last answer can say how.
  for (const [n, press, words] of [[1, 'press-well', 'Synthetic words'], [2, 'press-badly', 'Synthetic words that fail'], [1, 'press-later', 'Other synthetic words that fail']]) {
    const row = stopped.find(one => one.title === `Synthetic task ${n}`)
    assert.equal(row?.send, 'send')
    const sent = await board.call('/api/act', { key: row.key, type: 'send', text: words, session: `abcdef0${n}`, asked: `Which route, ${n}?`, fp: row.fp, press }, tab)
    assert.equal(sent.status, 202, sent.text)
    while ((await board.call('/api/ping')).body.sending !== 0) await delay(20)
  }
  assert.equal((await board.call('/api/close', { moved: true, handoff: true })).body.waiting, 1)
  assert.deepEqual((await board.call('/api/board')).body, { moved: true }, 'a page without an id')
  assert.equal((await board.moveTo(syntheticHandoff)).status, 200)
  assert.deepEqual((await board.call('/api/board', undefined, tab)).body, {
    moved: true, next: syntheticHandoff, replies: [{ press: 'press-well', ok: true }, { press: 'press-badly', ok: false }, { press: 'press-later', ok: false }],
  })
  await board.isStopped
})

test('a phone page that waits on a board as it moves hears that it moved, and nothing of the messages (#2146)', { timeout: 30_000 }, async t => {
  const holdMs = 23_456
  const clock = Date.now()
  t.mock.method(Date, 'now', () => clock)
  const board = await startDirectBoard({ routes: RECEIVER_ROUTES, boardTimes: { holdMs } })
  const isHeld = whenHeld(t, holdMs)
  t.after(() => board.close())
  const session = '11111111-2222-4333-8444-555555555555'
  writeFileSync(board.progress, QUESTION.replace('agent=codex', `agent=codex resume=${session}`))
  const receiver = (await board.call('/api/messages/register', { agent: 'codex', session, scope: 'session', turn: 'session', surface: SURFACE_IDS.codexDaemon })).body
  assert.equal((await board.call('/api/messages/send', { id: 'AB-WAITING', text: 'Synthetic words', target: receiver.id, turn: 'session' })).body.status, 'queued')
  const lan = await board.call('/api/lan', {})
  if (lan.status === 409) return t.skip('no private IPv4 listener available')
  const phone = new URL(lan.body.url)
  const ask = headers => fetch(new URL('/api/board', phone), { headers: { 'x-board-token': phone.searchParams.get('t'), ...headers } }).then(res => res.json())
  await board.call('/api/board', undefined, { 'x-board-page': 'open-before-update' })
  const held = ask({ 'x-board-wait': '1', 'if-none-match': '*' })
  await isHeld
  assert.equal((await board.call('/api/close', { moved: true })).body.waiting, 1)
  assert.deepEqual(await held, { moved: true })
  assert.deepEqual((await board.call('/api/board', undefined, { 'x-board-page': 'open-before-update' })).body, { moved: true, messaging: { messages: [{ id: 'AB-WAITING', status: 'queued' }] } }, 'the tab hears of it')
})

test('a reason typed for a denial keeps the tab, sent or not, and words typed after the press stay (#2146)', { timeout: 60_000 }, async () => {
  const board = await startDirectBoard()
  try {
    const shown = (await board.call('/api/board')).body
    const approvals = { cards: [{ id: 'synthetic-approval', turn: 1, state: 'waiting', agent: 'codex', title: 'Synthetic task', tool: 'Bash', command: 'synthetic command', canPress: true, canMessage: true }], waiting: 1 }
    const reason = 'Not this route', newer = 'Use the second route instead'
    // As the board answers a press: done, its one question before the first press of a session, and a request that changed.
    const ok = [200, { note: 'Synthetic note' }], asks = [428, { needsConfirm: true, note: 'Synthetic question' }], refused = [409, { note: 'Synthetic note' }]
    for (const [what, button, typedAfter, answers, kept] of [
      // No answer to a press empties the box or fills it, so a reason sent and taken still counts as words only this page
      // has (#2146; the clearing was taken out at the round cap).
      ['denied with the reason', 'reason', '', [ok], [reason]],
      ['denied with the reason, and typed again', 'reason', newer, [ok], [newer]],
      ['denied with the reason after a question, and typed again before it', 'reason', newer, [asks, ok], [newer]],
      // Emptied and the same words typed again before the answer: newer words, which the answer must not take (#2146).
      ['denied with the reason, emptied and the same reason typed again', 'reason', ['', reason], [ok], [reason]],
      ['denied with the reason after a question, emptied and the same reason typed again before it', 'reason', ['', reason], [asks, ok], [reason]],
      ['refused', 'reason', '', [refused], [reason]],
      ['denied by the plain button, so the reason was not sent', 'deny', '', [ok], [reason]],
      ['allowed, so the reason was not sent', 'allow', '', [ok], [reason]],
    ]) {
      let answerBoard = { ...shown, approvals }
      const presses = []
      const link = (await board.call('/api/open-link', {})).body.url
      const page = await runServedPageInOrigin(await (await fetch(link)).text(), link, new Map(), {
        boardAnswer: () => answerBoard,
        answer: (path, init) => path === '/api/approvals/press' ? new Promise(done => { presses.push({ body: JSON.parse(init.body), done }) }) : undefined,
      })
      await waitUntil(() => page.replyBoxes().length === 1, `${what}: the board draws the request`)
      page.replyBoxes()[0].value = reason
      const [allow, deny] = page.findByClass('answers')[0].childNodes
      page.click({ allow, deny, reason: page.findByClass('approval-why')[0].childNodes[1].childNodes[0] }[button])
      let polls = 0
      for (const [i, [status, answer]] of answers.entries()) {
        await waitUntil(() => presses.length > i, `${what}: press ${i + 1} is sent`)
        // Typed once, before the first answer: nothing puts the words back if the page loses them. Each value is typed as a
        // person's keys type it, so the box's input listeners hear it.
        if (typedAfter !== '' && i === 0) for (const value of [typedAfter].flat()) {
          const box = page.replyBoxes()[0]
          box.value = value
          for (const fn of box.listeners.input ?? []) fn({})
        }
        polls = page.pollCount()
        answerBoard = { moved: true, next: syntheticHandoff }
        presses[i].done(Response.json(answer, { status }))
      }
      assert.deepEqual(presses.map(one => one.body.reason), answers.map(() => button === 'reason' ? reason : ''), `${what}: the reason sent`)
      await waitUntil(() => page.pollCount() > polls, `${what}: the page has its answer and reads the board`)
      await waitUntil(() => { page.runTimers(); return page.replacements().length > 0 || page.mainText().includes(EN.serveMoved) }, `${what}: the page handles the moved reply`)
      assert.deepEqual(page.mainBoxes(), kept, what)
      assert.deepEqual(page.replacements(), kept.length === 0 ? [syntheticHandoff] : [], what)
    }
  } finally { await board.close() }
})

test('a reason closed under Needs does not come back when the answer to its press arrives late (#2146)', { timeout: 60_000 }, async () => {
  const board = await startDirectBoard()
  try {
    const shown = (await board.call('/api/board')).body
    const approvals = { cards: [{ id: 'synthetic-approval', turn: 1, state: 'waiting', agent: 'codex', title: 'Synthetic task', tool: 'Bash', command: 'synthetic command', canPress: true, canMessage: true }], waiting: 1 }
    const reason = 'Not this route'
    let answerBoard = { ...shown, approvals }
    const presses = []
    const link = (await board.call('/api/open-link', {})).body.url
    const page = await runServedPageInOrigin(await (await fetch(link)).text(), link, new Map(), {
      boardAnswer: () => answerBoard,
      answer: (path, init) => path === '/api/approvals/press' ? new Promise(done => { presses.push({ body: JSON.parse(init.body), done }) }) : undefined,
    })
    await waitUntil(() => page.replyBoxes().length === 1, 'the board draws the request')
    page.replyBoxes()[0].value = reason
    page.click(page.findByClass('approval-why')[0].childNodes[1].childNodes[0])
    await waitUntil(() => presses.length === 1, 'the denial is sent')
    assert.equal(presses[0].body.reason, reason)
    // Emptied and the same words typed again before the answer, as a person's keys type them.
    for (const value of ['', reason]) {
      const box = page.replyBoxes()[0]
      box.value = value
      for (const fn of box.listeners.input ?? []) fn({})
    }
    // The board settled the press and draws no request: the reason stays under Needs, read-only, and the person closes it.
    answerBoard = { ...shown, approvals: { cards: [], waiting: 0 } }
    await waitUntil(() => { page.runTimers(); return page.findByClass('approval-kept').length === 1 }, 'the reason stays, read-only')
    page.click(buttonIn(page.findByClass('approval-kept')[0], EN.awayDismiss))
    assert.equal(page.findByClass('approval-kept').length, 0, 'closed')
    // The answer to the press comes back only now, and then the board moves.
    const polls = page.pollCount()
    answerBoard = { moved: true, next: syntheticHandoff }
    presses[0].done(Response.json({ note: 'Synthetic note' }, { status: 200 }))
    await waitUntil(() => page.pollCount() > polls, 'the page has its answer and reads the board')
    await waitUntil(() => { page.runTimers(); return page.replacements().length > 0 || page.mainText().includes(EN.serveMoved) }, 'the page handles the moved reply')
    assert.deepEqual(page.mainBoxes(), [], 'the closed words do not come back')
    assert.deepEqual(page.replacements(), [syntheticHandoff])
  } finally { await board.close() }
})

test('a page whose session is gone lists the words typed and not sent, each with a button that copies it (#2759)', { timeout: 30_000 }, async () => {
  const board = await startDirectBoard()
  try {
    writeFileSync(board.progress, QUESTION)
    for (const typed of ['Take the second route', '']) {
      const link = (await board.call('/api/open-link', {})).body.url
      const page = await runServedPageInOrigin(await (await fetch(link)).text(), link, new Map())
      await waitUntil(() => page.replyBoxes().length === 1, 'the board draws the question')
      page.replyBoxes()[0].value = typed
      // 64 newer pages push this page out of the sessions the board keeps; its next poll is refused.
      for (let index = 0; index < 64; index += 1) await (await fetch((await board.call('/api/open-link', {})).body.url)).text()
      await waitUntil(() => { page.runTimers(); return page.mainText().includes(EN.serveSessionLost) }, 'the tab says that its session is gone')
      assert.deepEqual(page.mainBoxes(), typed === '' ? [] : [typed], `typed: ${JSON.stringify(typed)}`)
      assert.equal(page.mainText().includes(EN.serveMovedUnsent), typed !== '', 'the line that says what the boxes are')
    }
  } finally { await board.close() }
})
