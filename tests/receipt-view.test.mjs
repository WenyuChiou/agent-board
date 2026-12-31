// #2150: the page, the terminal board, the Claude pane and --json each kept their own copy of how a message the board sent
// reads, and the copies drifted: (a) the page's script left an ended-uncertain receipt out of its failed rule, so it showed
// no retry; (b) only the page read a message held for a running app turn as accepted; (c) a board message tied to no
// question was every question's receipt on a card, while the waiting count takes it as an answer only when one is open.
// hooks/receipt-view.ts now holds those rules once, and every surface calls it. Synthetic data only.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const loader = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(new URL('../', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return nextResolve(`${specifier}.ts`, context)
    return nextResolve(specifier, context)
  },
})
let receiptView, status, delivery, store, hooks, messaging, boardMessaging, board, boardJson, view, parse, strings, serve
try {
  // Before this change the module does not exist: every test here then fails on its own assertion or call.
  receiptView = await import('../hooks/receipt-view.ts').catch(() => ({}))
  status = await import('../hooks/message-status.ts')
  ;[delivery, store, hooks, messaging, boardMessaging, board, boardJson, view, parse, strings, serve] = await Promise.all([
    import('../hooks/delivery-states.ts'), import('../hooks/queued-store.ts'), import('../hooks/hook-messages.ts'), import('../hooks/messaging.ts'), import('../scripts/board-messaging.ts'), import('../hooks/board.ts'), import('../hooks/board-json.ts'),
    import('../hooks/view.ts'), import('../hooks/parse.ts'), import('../hooks/strings.ts'), import('../hooks/serve.ts'),
  ])
} finally { loader.deregister() }
const { SAMPLE_NOW, sampleOf } = delivery
const { SURFACE_IDS } = messaging
const { createMessaging } = boardMessaging
const { parseMessageStore, shownMessages, queuedMessagingOf } = store
const en = strings.STRINGS.en

const SECOND = 1000
const MINUTE = 60 * SECOND
const NOW = SAMPLE_NOW
const SESSION = 'synthetic-s1'
const BLOCK_AT = NOW - MINUTE
const TO = `codex:${SESSION}`
const QUESTION = 'Q-synthetic-1'
const OTHER = 'Q-synthetic-2'
const at = (one, fields) => ({ ...one, ...fields })
const viewAt = (now, source) => view.buildView(parse.parseProgress(source), [], null, now, 0, {}, en)
const group = now => ({ now, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [] })
// One sample message, renamed to the board's session, as the board script reads the store (no live connection).
const messagingOf = (name, fields = {}, connections = []) => {
  const { state } = sampleOf(name)
  const renamed = new Map((state.mailboxes ?? []).map(one => [one.id, hooks.mailboxId(one.agent, SESSION)]))
  const messages = shownMessages(state).map(one => ({ ...one, to: one.to.replace(/:s1$/, `:${SESSION}`), target: renamed.get(one.target) ?? one.target, ...fields }))
  return { connections, mailboxes: (state.mailboxes ?? []).map(one => ({ ...one, id: renamed.get(one.id), session: SESSION })), messages }
}
// A Codex session that asks one question, or two.
const asking = count => `## synthetic-api
<!-- auto session=c1000001 agent=codex resume=${SESSION} state=waiting updated=${new Date(BLOCK_AT).toISOString()} -->
### Choose the limit
${count === 1 ? '- [?] Limit — 100 or 300 a minute?' : '- [?] Limit — 100 or 300 a minute?\n- [?] Region — east or west?'}
<!-- /auto session=c1000001 -->
`
// A session at work, with no question.
const WORKING = `## synthetic-api
<!-- auto session=b1000001 agent=codex resume=${SESSION} state=working updated=${new Date(BLOCK_AT).toISOString()} -->
### Check the codex route
- [x] Opened the fixture
- [~] Compare the outputs
<!-- /auto session=b1000001 -->
`
const STATUS_LINE = /^(Queued|Delivered|Read|Answered|Unsure|Not delivered)\b/
// The status lines drawn under a title: the text lines after it, up to the next blank line.
const linesUnder = (screen, title) => {
  const lines = screen.split('\n')
  const start = lines.findIndex(line => line.includes(title))
  assert.ok(start >= 0, `no ${title} in\n${screen}`)
  const end = lines.findIndex((line, index) => index > start && line.trim() === '')
  return lines.slice(start + 1, end === -1 ? undefined : end).map(line => line.trim())
}
// Every surface for one view and one store. The pane draws from what register.tsx reads of the store
// (queuedMessagingOf: no connection) by the call hooks/pane.tsx makes; the page's server also has the live connections.
const surfacesOf = (v, messaging, now, page = messaging) => {
  const o = { width: 120, isColor: false, messaging }
  return {
    print: board.boardText(v, [], en, o),
    watch: board.boardLayout(v, [], board.emptyBoardState, en, o).screen,
    json: boardJson.boardDocument(v, [], [], en, '/synthetic-home', false, now, group(now), undefined, messaging),
    page: serve.serveModel(v, [], en, new Set(), false, page, false, group(now)),
    // Before #2150 the pane called message-status.ts's own latestMessage and messageStatus.
    pane: item => {
      const one = receiptView.receiptMessage === undefined ? status.latestMessage(messaging.messages, item.agent, item.nativeSession, item.questionId)
        : receiptView.receiptMessage(messaging.messages, item.agent, item.nativeSession, item.questionId, v.waiting)
      return one === undefined ? null : (receiptView.receiptStatus ?? status.messageStatus)(one, now, en, item.at)
    },
  }
}

// The page's own card line (receiptLine in hooks/serve.ts), run on the receipt the board sends, as
// tests/delivery-states.test.mjs runs it. A card whose message failed offers Send again (`serveRetry`).
const pageButtons = (receipt, agent = 'codex', canSend = true) => {
  const page = serve.servePage(en, 'synthetic')
  const pageFunction = name => {
    const start = page.indexOf(`\n  function ${name}(`)
    assert.ok(start >= 0, `the page has no function ${name}`)
    return page.slice(start, page.indexOf('\n  }\n', start) + 4)
  }
  // Before #2150 the page kept its own failed rule, receiptFailed.
  const names = ['isEndedUncertainReceipt', 'releaseFinishedAttempt', ...(page.includes('\n  function receiptFailed(') ? ['receiptFailed'] : []), ...(page.includes('\n  function retryButton(') ? ['retryButton'] : []), 'shownLine', 'endWord', 'endButton', 'claudeReceipt', 'receiptLine']
  const node = (tag, cls, text) => {
    const one = { tag, cls, text, children: [], attributes: {} }
    one.setAttribute = (name, value) => { one.attributes[name] = value }
    return one
  }
  const scope = {
    el: node, add: (parent, ...kids) => { parent.children.push(...kids.filter(Boolean)); return parent }, w: key => key, button: label => node('button', '', label),
    dismissButton: label => node('button', '', label), copy() {}, clearEnqueueResult() {}, isClaudeAgent: a => a === 'claude', agentName: a => a,
    pg: { sources: {} }, sentLast: { k: { id: receipt.id, text: 'Synthetic answer', again() {} } }, sentText: { [receipt.id]: 'Synthetic answer' }, messageAttempts: {},
  }
  runInNewContext(page.match(/\n {2}var ENDED_UNCERTAIN_ERRORS = .*;\n/)[0] + names.map(pageFunction).join('\n'), scope)
  const buttons = one => one === null ? [] : [...(one.tag === 'button' ? [one.text] : []), ...one.children.flatMap(buttons)]
  return buttons(scope.receiptLine(receipt, 'k', agent, canSend))
}

test('an ended-uncertain receipt reads failed on the page and offers a retry', () => {
  const now = NOW + MINUTE
  const v = viewAt(now, asking(1))
  v.waiting[0].questionId = QUESTION
  const messaging = messagingOf('turnEnded', { from: 'board', to: TO, answers: QUESTION })
  assert.equal(messaging.messages[0].status, 'uncertain')
  const read = surfacesOf(v, messaging, now)
  const receipt = read.page.asks[0]?.receipt
  assert.equal(receipt?.shown?.state, 'unsure')
  // The server says it failed, and the page offers Send again by that word: it cannot import the module.
  assert.equal(receipt?.isFailed, true)
  assert.deepEqual(pageButtons(receipt), ['serveRetry', 'serveCopyMessage'])
  // The card waits for the person again: its answer is not counted as handled.
  assert.deepEqual(read.page.view.needs.handled, [])
  // A refused message, as before; a queued one offers no retry.
  const refused = surfacesOf(v, messagingOf('rejected', { from: 'board', to: TO, answers: QUESTION }), now).page.asks[0].receipt
  assert.deepEqual(pageButtons(refused), ['serveRetry', 'serveCopyMessage'])
  const queued = surfacesOf(v, messagingOf('queuedForHook', { from: 'board', to: TO, answers: QUESTION }), now).page.asks[0].receipt
  assert.equal(queued?.shown?.state, 'queued')
  assert.equal('isFailed' in queued, false)
  assert.deepEqual(pageButtons(queued), ['messageTakeBack'])
})

test('a Claude card offers Send again when its turn ended uncertain, keeps rejected retry, and preserves other branches (#2220)', () => {
  const now = NOW + MINUTE
  const v = viewAt(now, asking(1).replace('agent=codex', 'agent=claude'))
  v.waiting[0].questionId = QUESTION
  const claudeTarget = hooks.mailboxId('claude', SESSION)
  const claudeTo = `claude:${SESSION}`
  const claudeReceiptOf = (name, fields = {}, mailboxSurface) => {
    const m = messagingOf(name, { from: 'board', to: claudeTo, target: claudeTarget, answers: QUESTION, ...fields })
    const msg = {
      ...m,
      mailboxes: m.mailboxes.map(one => ({ ...one, agent: 'claude', id: claudeTarget, ...(mailboxSurface === undefined ? {} : { surface: mailboxSurface }) })),
      messages: m.messages.map(one => ({ ...one, from: 'board', to: claudeTo, target: claudeTarget, answers: QUESTION, ...fields })),
    }
    return surfacesOf(v, msg, now).page.asks[0]?.receipt
  }

  // 1. Ended uncertain offers Send again when canSend is true, and keeps Copy when canSend is false.
  const ended = claudeReceiptOf('turnEnded')
  assert.equal(ended?.isFailed, true)
  assert.deepEqual(pageButtons(ended, 'claude', true), ['serveRetry', 'serveCopyMessage'])
  assert.deepEqual(pageButtons(ended, 'claude', false), ['serveCopyMessage'])

  // 2. Rejected keeps Send again and Copy message.
  const rejected = claudeReceiptOf('rejected')
  assert.equal(rejected?.isFailed, true)
  assert.deepEqual(pageButtons(rejected, 'claude', true), ['serveRetry', 'serveCopyMessage'])

  // 3. Acknowledged shows no buttons.
  const acked = claudeReceiptOf('acknowledged')
  assert.deepEqual(pageButtons(acked, 'claude', true), [])

  // 4. Queued keeps Take back, and queued whose surface was lost keeps Copy + Take back without Send again.
  const queued = claudeReceiptOf('queuedForHook')
  assert.deepEqual(pageButtons(queued, 'claude', true), ['messageTakeBack'])
  const lost = claudeReceiptOf('queuedForHook', { surface: messaging.SURFACE_IDS.cli }, messaging.SURFACE_IDS.antigravityIde)
  assert.equal(lost?.isSurfaceLost, true)
  assert.equal(lost?.isFailed, true)
  assert.deepEqual(pageButtons(lost, 'claude', true), ['serveCopyMessage', 'messageTakeBack'])

  // 5. Expired and unconfirmed non-failed preserve Copy-only and Copy + Dismiss respectively.
  const expired = claudeReceiptOf('expired')
  assert.equal('isFailed' in expired, false)
  assert.deepEqual(pageButtons(expired, 'claude', true), ['serveCopyMessage'])
  const unconfirmed = claudeReceiptOf('disconnected')
  assert.equal('isFailed' in unconfirmed, false)
  assert.deepEqual(pageButtons(unconfirmed, 'claude', true), ['serveCopyMessage', 'messageDismiss'])
})

test('a message held for a running app turn reads accepted in the terminal board, the pane and --json', () => {
  const now = NOW + MINUTE
  const v = viewAt(now, WORKING)
  // A Codex desktop app turn its receiver said `starting` for: claimed, no error, hold active, no receipt yet.
  const messaging = messagingOf('claimed', { isAfterAppQuit: true, holdUntil: now + 10 * MINUTE })
  const one = messaging.messages[0]
  assert.equal(one.status, 'uncertain')
  assert.ok(one.claimed > 0 && one.awaitsStart !== true && one.error === '')
  const read = surfacesOf(v, messaging, now)
  const line = `Delivered · ${en.minutesAgo(1)}`
  for (const surface of ['print', 'watch']) assert.ok(linesUnder(read[surface], 'Check the codex route').includes(line), `${surface}\n${read[surface]}`)
  assert.deepEqual(read.json.working.find(row => row.agent === 'codex')?.message, { state: 'delivered', line, updatedAt: new Date(NOW).toISOString() })
  const row = v.groups.flatMap(g => g.rows).find(r => r.agent === 'codex')
  assert.equal(read.pane(row)?.line, line)
  assert.match(readFileSync(new URL('../hooks/pane.tsx', import.meta.url), 'utf8'), /receiptStatus\(one, model\.messagesAt \?\? view\.now, s, item\.at\)/)
  // The store read the way the pane's register.tsx reads it gives the same message.
  const text = JSON.stringify({ version: 2, ...sampleOf('claimed').state })
  assert.equal(queuedMessagingOf(text, NOW).messages.length, 1)
  // On the page it draws no button while the board's own run of the turn lasts: the run ends by itself (#2678).
  const onPage = stored => surfacesOf(v, stored, now).page.groups.flatMap(g => g.rows).find(r => r.agent === 'codex').receipt
  assert.equal(onPage(messaging).ends, undefined)
  // Nor in the seconds a claim is on its way; after them nothing else would let the next message in.
  assert.equal(onPage(messagingOf('claimed', { created: now, claimed: now, updated: now })).ends, undefined)
  assert.equal(onPage(messagingOf('claimed')).ends, 'dismiss')
  // Once its receipt is in, or an error came, it reads by that receipt on every surface.
  const lost = surfacesOf(v, messagingOf('claimed', { isAfterAppQuit: true, error: 'DISCONNECTED' }), now)
  assert.equal(lost.json.working.find(r => r.agent === 'codex')?.message?.state, 'unsure')
  // A message to a session that is not a background turn keeps the 20 s clock: Unsure.
  const plain = surfacesOf(v, messagingOf('claimed'), now)
  assert.equal(plain.json.working.find(r => r.agent === 'codex')?.message?.state, 'unsure')
})

test('a board message tied to no question answers a question only when one is open', () => {
  const now = NOW + MINUTE
  for (const [count, isShown] of [[1, true], [2, false]]) {
    const v = viewAt(now, asking(count))
    assert.equal(v.waiting.length, count)
    v.waiting.forEach((ask, index) => { ask.questionId = index === 0 ? QUESTION : OTHER })
    const messaging = messagingOf('rejected', { from: 'board', to: TO })
    assert.equal(messaging.messages[0].answers, undefined)
    const read = surfacesOf(v, messaging, now)
    const where = `${count} open`
    const page = read.page.asks.map(ask => ask.receipt?.shown?.line)
    assert.deepEqual(page, v.waiting.map(() => isShown ? 'Not delivered · refused' : undefined), `page, ${where}`)
    const json = [...read.json.needs, ...read.json.queued].map(card => card.message?.line)
    assert.deepEqual(json, v.waiting.map(() => isShown ? 'Not delivered · refused' : undefined), `--json, ${where}`)
    assert.deepEqual(v.waiting.map(ask => read.pane(ask)?.line), v.waiting.map(() => isShown ? 'Not delivered · refused' : undefined), `pane, ${where}`)
    for (const surface of ['print', 'watch']) {
      const shown = read[surface].split('\n').map(line => line.trim()).filter(line => STATUS_LINE.test(line))
      assert.deepEqual(shown, isShown ? ['Not delivered · refused'] : [], `${surface}, ${where}\n${read[surface]}`)
    }
  }
  // A message tied to one of two questions is that question's alone.
  const v = viewAt(now, asking(2))
  v.waiting.forEach((ask, index) => { ask.questionId = index === 0 ? QUESTION : OTHER })
  const read = surfacesOf(v, messagingOf('rejected', { from: 'board', to: TO, answers: OTHER }), now)
  assert.deepEqual(read.page.asks.map(ask => ask.receipt?.shown?.line), [undefined, 'Not delivered · refused'])
  assert.deepEqual(v.waiting.map(ask => read.pane(ask)?.line), [undefined, 'Not delivered · refused'])
})

test('the four surfaces give the same status word for one message', () => {
  const now = NOW + MINUTE
  const v = viewAt(now, WORKING)
  const row = v.groups.flatMap(g => g.rows).find(r => r.agent === 'codex')
  const words = new Set()
  for (const [name, fields] of [['claimed', { isAfterAppQuit: true, holdUntil: now + 10 * MINUTE }], ['claimed', { isCliResume: true, holdUntil: now + 10 * MINUTE }], ['turnEnded', {}], ['accepted', {}], ['rejected', {}]]) {
    const stored = messagingOf(name, fields)
    // The page reads the same stored receipt as the other surfaces.
    const one = stored.messages[0]
    const live = { ...stored, connections: [{ id: one.target, agent: 'codex', session: SESSION, turn: one.turn, surface: 'synthetic', expires: now + 10 * MINUTE }] }
    const read = surfacesOf(v, stored, now, live)
    const said = {
      page: [...read.page.groups.flatMap(g => g.rows), ...read.page.idle, ...read.page.stopped].find(r => r.agent === 'codex')?.receipt?.shown?.state,
      json: read.json.working.find(r => r.agent === 'codex')?.message?.state,
      pane: read.pane(row)?.state,
    }
    const where = `${name} ${JSON.stringify(fields)}`
    const want = said.page
    assert.ok(want !== undefined, where)
    assert.deepEqual(said, { page: want, json: want, pane: want }, where)
    const line = read.json.working.find(r => r.agent === 'codex').message.line
    for (const surface of ['print', 'watch']) assert.ok(linesUnder(read[surface], 'Check the codex route').includes(line), `${surface}, ${where}\n${read[surface]}`)
    words.add(`${where}=${want}`)
  }
  assert.equal(words.size, 5)
})

const workingFor = agent => `## synthetic-api
<!-- auto session=b1000001 agent=${agent} resume=${SESSION} state=working updated=${new Date(BLOCK_AT).toISOString()} -->
### Check the route
- [x] Opened the fixture
- [~] Compare the outputs
<!-- /auto session=b1000001 -->
`

const backgroundRoutes = [
  {
    agent: 'codex',
    kind: 'live',
    routes: {
      idle: { line: 'reopen', record: 'synthetic', surfaces: [SURFACE_IDS.codexApp, SURFACE_IDS.codexCli] },
      working: { line: 'stepEnd', record: null, surfaces: [] },
      ended: { line: 'none', record: null, surfaces: [] },
    },
  },
  {
    agent: 'openclaw',
    kind: 'live',
    routes: {
      idle: { line: 'reopen', record: 'synthetic', surfaces: [SURFACE_IDS.cli] },
      working: { line: 'stepEnd', record: null, surfaces: [] },
      ended: { line: 'none', record: null, surfaces: [] },
    },
  },
]

const assertAllSurfacesAgree = (v, agent, storeMessaging, pageMessaging, now, wantState) => {
  const row = v.groups.flatMap(g => g.rows).find(r => r.agent === agent)
  const read = surfacesOf(v, storeMessaging, now, pageMessaging)
  const pageRow = [...read.page.groups.flatMap(g => g.rows), ...read.page.idle, ...read.page.stopped].find(r => r.agent === agent)
  const said = {
    page: pageRow?.receipt?.shown?.state,
    json: read.json.working.find(r => r.agent === agent)?.message?.state,
    pane: read.pane(row)?.state,
  }
  assert.deepEqual(said, { page: wantState, json: wantState, pane: wantState })
  const line = read.json.working.find(r => r.agent === agent)?.message?.line
  assert.ok(line, `missing --json message line for ${agent}`)
  assert.equal(pageRow?.receipt?.shown?.line, line, 'page line matches --json')
  assert.equal(read.pane(row)?.line, line, 'pane line matches --json')
  for (const surface of ['print', 'watch']) {
    assert.ok(linesUnder(read[surface], 'Check the route').includes(line), `${surface} missing "${line}"\n${read[surface]}`)
  }
}

test('a running app turn reads Unsure on all four surfaces once a second receiver contests its connection (#2221)', () => {
  for (const { agent, surface } of [
    { agent: 'codex', surface: SURFACE_IDS.codexApp },
    { agent: 'codex', surface: SURFACE_IDS.codexCli },
    { agent: 'openclaw', surface: SURFACE_IDS.cli },
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'receipt-contest-'))
    const storeFile = join(dir, 'messages.json')
    const hub = createMessaging(dir, false, { routes: backgroundRoutes, stateOfSession: () => 'idle' })
    try {
      const t0 = NOW
      const c1 = hub.act('register', { agent, session: SESSION, surface, turn: 'session', scope: 'session', marksStart: true }, t0)
      hub.act('send', { id: `SYNTH-${agent}-1`, target: c1.id, turn: c1.turn, text: 'Blue' }, t0)
      const polled = hub.act('poll', { connection: c1.id, secret: c1.secret, turn: c1.turn }, t0)
      assert.equal(polled.messages.length, 1)
      hub.act('receipt', { connection: c1.id, secret: c1.secret, id: `SYNTH-${agent}-1`, nonce: polled.messages[0].nonce, status: 'starting' }, t0 + SECOND)
      // Renew once so the hold lasts past 20 s; every surface must read Delivered.
      const heldAt = t0 + 25 * SECOND
      hub.act('poll', { connection: c1.id, secret: c1.secret, turn: c1.turn, receive: false }, t0 + 14 * SECOND)
      const vHeld = viewAt(heldAt, workingFor(agent))
      const storeHeld = queuedMessagingOf(readFileSync(storeFile, 'utf8'), heldAt)
      assertAllSurfacesAgree(vHeld, agent, storeHeld, hub.snapshot(heldAt), heldAt, 'delivered')

      // A second receiver registers for the same agent:session and contests c1; c1 keeps polling so its lease stays alive.
      const c2 = hub.act('register', { agent, session: SESSION, surface, turn: 'session', scope: 'session', marksStart: true }, heldAt)
      const contestedPoll = hub.act('poll', { connection: c1.id, secret: c1.secret, turn: c1.turn, receive: false }, heldAt + SECOND)
      assert.equal(contestedPoll.contested, true)
      assert.equal(hub.act('poll', { connection: c2.id, secret: c2.secret, turn: c2.turn, receive: false }, heldAt + SECOND).contested, true)

      const afterContest = heldAt + 2 * SECOND
      const vContested = viewAt(afterContest, workingFor(agent))
      const storeContested = queuedMessagingOf(readFileSync(storeFile, 'utf8'), afterContest)
      assertAllSurfacesAgree(vContested, agent, storeContested, hub.snapshot(afterContest), afterContest, 'unsure')
    } finally {
      hub.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('a running app turn reads Unsure on all four surfaces once its receiver goes away without a receipt (#2221)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'receipt-gone-'))
  const storeFile = join(dir, 'messages.json')
  const hub = createMessaging(dir, false, { routes: backgroundRoutes, stateOfSession: () => 'idle' })
  try {
    const t0 = NOW
    const c1 = hub.act('register', { agent: 'codex', session: SESSION, surface: SURFACE_IDS.codexApp, turn: 'session', scope: 'session', marksStart: true }, t0)
    hub.act('send', { id: 'SYNTH-GONE-1', target: c1.id, turn: c1.turn, text: 'Teal' }, t0)
    const polled = hub.act('poll', { connection: c1.id, secret: c1.secret, turn: c1.turn }, t0)
    assert.equal(polled.messages.length, 1)
    hub.act('receipt', { connection: c1.id, secret: c1.secret, id: 'SYNTH-GONE-1', nonce: polled.messages[0].nonce, status: 'starting' }, t0 + SECOND)
    // Renew once at +12 s; at +22 s the lease is still valid and all four surfaces say Delivered.
    const heldAt = t0 + 22 * SECOND
    const renew = hub.act('poll', { connection: c1.id, secret: c1.secret, turn: c1.turn, receive: false }, t0 + 12 * SECOND)
    assertAllSurfacesAgree(viewAt(heldAt, workingFor('codex')), 'codex', queuedMessagingOf(readFileSync(storeFile, 'utf8'), heldAt), hub.snapshot(heldAt), heldAt, 'delivered')

    // Receiver stops polling without a receipt or disconnect. Past LEASE_MS, the lease has expired.
    const lapsedAt = t0 + 12 * SECOND + renew.leaseMs + SECOND
    const rawBeforeExpire = queuedMessagingOf(readFileSync(storeFile, 'utf8'), lapsedAt)
    const pageWithExpiredConn = {
      ...rawBeforeExpire,
      connections: [{ id: c1.id, agent: 'codex', session: SESSION, surface: SURFACE_IDS.codexApp, turn: 'session', scope: 'session', expires: t0 + 12 * SECOND + renew.leaseMs }],
    }
    assertAllSurfacesAgree(viewAt(lapsedAt, workingFor('codex')), 'codex', rawBeforeExpire, pageWithExpiredConn, lapsedAt, 'unsure')

    // Once the hub expires the dead connection, DISCONNECTED is written and all four surfaces still agree on Unsure.
    const pageAfterExpire = hub.snapshot(lapsedAt)
    const storeAfterExpire = queuedMessagingOf(readFileSync(storeFile, 'utf8'), lapsedAt)
    assertAllSurfacesAgree(viewAt(lapsedAt, workingFor('codex')), 'codex', storeAfterExpire, pageAfterExpire, lapsedAt, 'unsure')
  } finally {
    hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseMessageStore preserves valid holdUntil and rejects invalid values (#2221)', () => {
  const base = sampleOf('claimed').state
  const valid = JSON.stringify({ version: 2, ...base, messages: base.messages.map(one => ({ ...one, holdUntil: NOW + 15_000 })) })
  assert.equal(parseMessageStore(valid, NOW).messages[0].holdUntil, NOW + 15_000)
  for (const bad of [0, -1, null, 'soon', true]) {
    const invalid = JSON.stringify({ version: 2, ...base, messages: base.messages.map(one => ({ ...one, holdUntil: bad })) })
    assert.throws(() => parseMessageStore(invalid, NOW), /INVALID_MESSAGE_STORE/, `rejected ${String(bad)}`)
  }
})

// Side by side, the sender's card and the receiver's showed the same word for one message (#2616).
test('the card of the AI that sent a message names the AI it went to, in each language, and the receipt of the other AI stays as it is (#2616)', () => {
  const now = NOW + MINUTE
  const base = messagingOf('acknowledged')
  const [one] = base.messages
  const source = `${WORKING}\n${WORKING.replaceAll('b1000001', 'b2000002').replace('agent=codex', 'agent=openclaw').replace(SESSION, 'synthetic-s2').replace('Check the codex route', 'Compare the logs')}`
  const messaging = { ...base, messages: [{ ...one, from: TO, to: 'openclaw:synthetic-s2', reply: '', updated: NOW - MINUTE }] }
  const words = { en: ['To OpenClaw · Read', 'Read'], 'zh-TW': ['給 OpenClaw 的訊息 · 已讀', '已讀'], 'zh-CN': ['给 OpenClaw 的消息 · 已读', '已读'] }
  for (const [lang, [sent, received]] of Object.entries(words)) {
    const s = strings.STRINGS[lang]
    const v = view.buildView(parse.parseProgress(source), [], null, now, 0, {}, s)
    const o = { width: 120, isColor: false, messaging }
    const screens = { print: board.boardText(v, [], s, o), watch: board.boardLayout(v, [], board.emptyBoardState, s, o).screen }
    for (const [surface, screen] of Object.entries(screens)) {
      assert.ok(linesUnder(screen, 'Check the codex route').includes(sent), `${lang} ${surface}\n${screen}`)
      assert.ok(linesUnder(screen, 'Compare the logs').includes(received), `${lang} ${surface}\n${screen}`)
    }
    const chat = board.chatText(v, [], [], s, '/synthetic-home', false, undefined, now, messaging)
    assert.ok(chat.includes(sent), `${lang} chat\n${chat}`)
    const rows = serve.serveModel(v, [], s, new Set(), false, messaging, false, group(now)).groups.flatMap(g => g.rows)
    assert.equal(rows.find(row => row.title === 'Check the codex route')?.sent?.line, sent)
    assert.equal(rows.find(row => row.title === 'Compare the logs')?.receipt?.shown?.line, received)
  }
})

// A session's card shows how the last message it sent went, as the terminal board already does (#1903). It is a line
// only: the message is that session's, so the person gets no take back or Send again for it.
test("a session's card shows the status of the last message it sent, on the page and the terminal board, with no buttons (#1903)", () => {
  const now = NOW + MINUTE
  const v = viewAt(now, WORKING)
  const base = messagingOf('acknowledged')
  const [one] = base.messages
  const out = { ...one, id: 'synthetic-out', from: TO, to: 'codex:synthetic-s2', reply: '', updated: NOW - MINUTE }
  const read = surfacesOf(v, { ...base, messages: [out] }, now)
  for (const surface of ['print', 'watch']) assert.ok(linesUnder(read[surface], 'Check the codex route').includes('To Codex · Read'), `${surface}\n${read[surface]}`)
  const rowOf = page => page.groups.flatMap(g => g.rows).find(r => r.title === 'Check the codex route')
  assert.equal(rowOf(read.page)?.receipt, undefined)
  assert.deepEqual(rowOf(read.page)?.sent, { line: 'To Codex · Read', tone: 'done' })
  // The page draws it as a status line with no buttons.
  const page = serve.servePage(en, 'synthetic')
  const start = page.indexOf('\n  function sentShown(')
  assert.ok(start >= 0, 'the page has no function sentShown')
  const node = (tag, cls, text) => ({ tag, cls, text, children: [], attributes: {}, setAttribute(name, value) { this.attributes[name] = value } })
  const scope = { el: node }
  runInNewContext(page.slice(start, page.indexOf('\n  }\n', start) + 4), scope)
  const shown = scope.sentShown(rowOf(read.page).sent)
  assert.deepEqual([shown.tag, shown.cls, shown.text, shown.children, shown.attributes.role], ['p', 'receipt t-done', 'To Codex · Read', [], 'status'])
  // A message to the session that came after the one it sent is the card's receipt, and the sent line goes.
  const back = { ...one, id: 'synthetic-in', from: 'codex:synthetic-s2', to: TO, reply: '', updated: NOW }
  const later = rowOf(surfacesOf(v, { ...base, messages: [out, back] }, now).page)
  assert.equal(later?.receipt?.id, 'synthetic-in')
  assert.equal(later?.sent, undefined)
})
