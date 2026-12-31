import { registerHooks } from 'node:module'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
    return next(specifier + '.ts', context)
  }
} })

const { DELIVERY_EVENTS, DELIVERY_STATES, DELIVERY_TABLE, SAMPLE_NOW, SUSPECT_CELLS, applyEvent, observe, observeHolds, rowOf, sampleBinding, sampleOf, shapesOf, stateOf } = await import('../hooks/delivery-states.ts')
const { FINISHED_KEEP_MS, MAILBOX_LEASE_MS, MCP_SURFACE, OPEN_LIMIT_MS, claimMessages, disconnectMessages, dismissMessage, isMailboxSurfaceLost, isMailboxTarget, isOpen, messageReceipt, pruneMessages, queueMessage, rebindMessages, shownMessage } = await import('../hooks/messaging.ts')
const { releaseMailboxMessage } = await import('../hooks/hook-messages.ts')
const { restartMessages, SURFACE_IDS } = await import('../hooks/messaging.ts')
const { RECEIVER_ROUTES } = await import('../hooks/receiver-routes.ts')
const { parseProgress } = await import('../hooks/parse.ts')
const { buildView } = await import('../hooks/view.ts')
const { openBoardView, pageDom } = await import('./e2e/lib/surfaces.mjs')
const { mailboxAction } = await import('../scripts/board-messaging.ts')
const { cardSendKey, handledOnly, rowReceipt, sendKey, serveModel, servePage } = await import('../hooks/serve.ts')
const { STRINGS } = await import('../hooks/strings.ts')
const { EN } = await import('../hooks/strings-en.ts')
const { ZH_TW } = await import('../hooks/i18n.ts')
const { ZH_CN } = await import('../hooks/strings-zh-cn.ts')

// Every state with no shape, then in each of its shapes.
const shapeNames = name => [undefined, ...Object.keys(shapesOf(name))]
const label = (name, shape) => shape === undefined ? name : `${name}.${shape}`
const isBoardError = error => /^[A-Z_]+$/.test(error.message)

test('every cell of the delivery table matches what hooks/messaging.ts does today (#1543)', () => {
  assert.deepEqual(Object.keys(DELIVERY_TABLE), [...DELIVERY_STATES])
  const wrong = []
  for (const name of DELIVERY_STATES) {
    assert.deepEqual(Object.keys(DELIVERY_TABLE[name].on), [...DELIVERY_EVENTS], name)
    for (const shape of Object.keys(DELIVERY_TABLE[name].shapes ?? {})) assert.ok(shape in shapesOf(name), `${name}: the table names a shape ${shape} no sample makes`)
    for (const shape of shapeNames(name)) {
      const where = label(name, shape)
      const row = rowOf(name, shape)
      // Each sample reads as its state, so a cell's next state names what the code produced.
      const read = stateOf(sampleOf(name, shape).message)
      if (read !== name) wrong.push(`${where}: its sample reads as ${read}`)
      const holds = observeHolds(name, shape)
      for (const key of ['holdsSend', 'holdsStart']) if (holds[key] !== row[key]) wrong.push(`${where} ${key}: table ${row[key]}, code ${holds[key]}`)
      for (const event of DELIVERY_EVENTS) {
        const code = observe(name, event, shape)
        if (code !== row.on[event]) wrong.push(`${where} x ${event}: table ${row.on[event]}, code ${code}`)
      }
    }
  }
  assert.deepEqual(wrong, [], wrong.join('\n'))
  for (const [state, event] of SUSPECT_CELLS) assert.ok(DELIVERY_STATES.includes(state) && DELIVERY_EVENTS.includes(event), `${state} x ${event}`)
})

// The page's own card line (receiptLine and claudeReceipt in hooks/serve.ts), run on the receipt the board sends.
const page = servePage(STRINGS.en, 'synthetic')
const pageFunction = name => {
  const start = page.indexOf(`\n  function ${name}(`)
  assert.ok(start >= 0, `the page has no function ${name}`)
  return page.slice(start, page.indexOf('\n  }\n', start) + 4)
}
const selector = page.match(/\n {2}var ENDED_UNCERTAIN_ERRORS = .*;\n/)[0]
  + ['isEndedUncertainReceipt', 'releaseFinishedAttempt', ...(page.includes('\n  function retryButton(') ? ['retryButton'] : []), 'shownLine', 'endWord', 'endButton', 'claudeReceipt', 'receiptLine'].map(pageFunction).join('\n')
const node = (tag, cls, text) => {
  const one = { tag, cls, text, children: [], attributes: {} }
  one.setAttribute = (name, value) => { one.attributes[name] = value }
  return one
}
const pageScope = {
  el: node, add: (parent, ...kids) => { parent.children.push(...kids.filter(Boolean)); return parent }, w: key => key, button: () => node('button'),
  dismissButton: () => node('button'), copy() {}, clearEnqueueResult() {}, isClaudeAgent: agent => agent === 'claude', agentName: agent => agent, pg: { sources: {} }, sentLast: {}, messageAttempts: {}, sentText: {},
}
runInNewContext(selector, pageScope)
// The card's receipt element, and its line: the element's text.
const receiptElement = one => one == null ? null : (one.cls ?? '').split(' ').includes('receipt') ? one : one.children.map(receiptElement).find(Boolean) ?? null
const lineOf = one => receiptElement(one)?.text ?? null
// A message's receipt as the board sends it (rowReceipt in hooks/serve.ts), on the default route, when its last event happened.
const receiptOf = (name, shape, s = EN) => {
  const { message, state } = sampleOf(name, shape)
  const one = { ...shownMessage(message), ...(isMailboxSurfaceLost(message, state.mailboxes) ? { isSurfaceLost: true } : {}) }
  return rowReceipt(message.to.split(':')[0], 's1', [one], SAMPLE_NOW, s).receipt
}
const cardOf = (name, shape, agent, s = EN) => lineOf(pageScope.receiptLine(receiptOf(name, shape, s), 'k', agent, true))

test('every card line in the delivery table is the one the page picks (#1543)', () => {
  const wrong = []
  for (const [lang, s] of [['en', EN], ['zh-TW', ZH_TW], ['zh-CN', ZH_CN]]) {
    for (const name of DELIVERY_STATES) {
      for (const shape of shapeNames(name)) {
        const row = rowOf(name, shape)
        const shown = receiptOf(name, shape, s)?.shown
        if ((shown?.state ?? null) !== row.status) wrong.push(`${lang} ${label(name, shape)}: table ${row.status}, board ${shown?.state ?? null}`)
        // The same words on a Claude card and any other, in the page's language.
        for (const agent of ['codex', 'claude']) {
          const drawn = cardOf(name, shape, agent, s)
          if (drawn !== (shown?.line ?? null)) wrong.push(`${lang} ${label(name, shape)} ${agent}: the page draws ${drawn}, not ${shown?.line ?? null}`)
        }
        // A line in this language, not English, outside English.
        if (s !== EN && shown && shown.line === receiptOf(name, shape, EN)?.shown?.line) wrong.push(`${lang} ${label(name, shape)}: the line is the English one`)
      }
    }
  }
  assert.deepEqual(wrong, [], wrong.join('\n'))
})

// The buttons under a card's line, by the name of their words.
const buttonsOf = (receipt, agent) => {
  const scope = { ...pageScope, button: label => node('button', '', label), dismissButton: label => node('button', '', label) }
  runInNewContext(selector, scope)
  const named = one => one == null ? [] : [...(one.tag === 'button' ? [one.text] : []), ...one.children.flatMap(named)]
  return named(scope.receiptLine(receipt, 'k', agent, true))
}

test('a message that keeps its session from the next one can be ended on every AI\'s card, in every state of the table (#2678)', () => {
  const wrong = []
  const ways = new Set()
  // A minute later the seconds on its way are over, so a claim nothing answered reads Unsure.
  const now = SAMPLE_NOW + 60_000
  for (const name of DELIVERY_STATES) {
    for (const shape of shapeNames(name)) {
      const { message, binding, state } = sampleOf(name, shape)
      const [agent] = message.to.split(':')
      let isBlocked = false
      try { queueMessage(state, { id: 'next', target: binding.id, turn: binding.turn, text: 'next words' }, 'board', binding, now) } catch (error) {
        assert.equal(error.message, 'PAIR_BUSY', label(name, shape))
        isBlocked = true
      }
      const one = { ...shownMessage(message), ...(isMailboxSurfaceLost(message, state.mailboxes) ? { isSurfaceLost: true } : {}) }
      const receipt = rowReceipt(agent, 's1', [one], now, EN).receipt
      const drawn = buttonsOf(receipt, agent).filter(word => ['messageTakeBack', 'messageDismiss'].includes(word))
      const wanted = !isBlocked ? [] : [message.status === 'queued' || receipt.isSurfaceLost === true ? 'messageTakeBack' : 'messageDismiss']
      drawn.forEach(word => ways.add(word))
      if (drawn.join() !== wanted.join()) wrong.push(`${label(name, shape)} (${agent}, ${receipt?.shown?.line}): draws ${drawn.join() || 'none'}, not ${wanted.join() || 'none'}`)
      // A Claude card draws its own buttons (#316), and none of its messages may hold the session without one either.
      const claude = buttonsOf(receipt, 'claude').filter(word => ['messageTakeBack', 'messageDismiss'].includes(word))
      if (isBlocked && claude.join() !== wanted.join()) wrong.push(`${label(name, shape)} (claude): draws ${claude.join() || 'none'}, not ${wanted.join()}`)
      // What the button does lets the next message in.
      if (isBlocked) queueMessage(dismissMessage(state, message.id, now), { id: 'next', target: binding.id, turn: binding.turn, text: 'next words' }, 'board', binding, now)
    }
  }
  assert.deepEqual(wrong, [], wrong.join('\n'))
  assert.deepEqual([...ways].sort(), ['messageDismiss', 'messageTakeBack'])
})

test('a Codex message with no confirmed reply is dismissed on its row, and the next one is sent, in three languages (#2678)', async () => {
  const now = Date.now()
  const session = 'sample-s1'
  const file = `## Synthetic\n<!-- auto session=ab267801 agent=codex resume=${session} state=waiting updated=${new Date(now).toISOString()} -->\n### Codex row\n- [ ] Step\n<!-- /auto session=ab267801 -->\n`
  const connection = { ...sampleBinding('codex', 'live'), session, surface: SURFACE_IDS.codexDaemon, expires: now + 120_000 }
  const group = { now, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [] }
  for (const s of [EN, ZH_TW, ZH_CN]) {
    let store = { messages: [], mailboxes: [] }
    const modelOf = () => serveModel(buildView(parseProgress(file), [], null, now, 0, {}, s), [], s, new Set(), false, { connections: [connection], mailboxes: [], messages: store.messages.map(shownMessage) }, false, group, RECEIVER_ROUTES)
    const dom = await pageDom(servePage(s, 'synthetic'), modelOf(), async request => {
      if (request.path === '/api/messages/dismiss') {
        store = dismissMessage(store, request.body.id, now)
        return { ok: true, json: async () => ({ ok: true }) }
      }
      const { id, text, connection: target, turn } = request.body
      store = queueMessage(store, { id, target, turn, text }, 'board', connection, now - 60_000).state
      return { ok: true, json: async () => ({ ok: true, receipt: shownMessage(store.messages.find(one => one.id === id)) }) }
    })
    openBoardView(dom, 'all', s.pgOthers)
    const card = () => dom.cards().find(one => dom.inputs(one).length)
    const press = word => dom.buttons(card()).find(one => one.textContent === word)
    const read = async () => { await dom.redraw(modelOf()); return dom.text() }
    dom.inputs(card())[0].value = 'First words'
    press(s.serveSend('Codex')).click()
    await dom.flush()
    const first = dom.requests[0].body.id
    // While it waits it can be taken back, and the note under the box says so.
    let words = await read()
    assert.equal(press(s.serveSend('Codex')).disabled, true)
    assert.ok(press(s.messageTakeBack), words)
    assert.ok(words.includes(s.serveSendHeld(s.messageTakeBack)), words)
    // Codex took it, and the connection ended before a reply was confirmed.
    store = claimMessages(store, connection, now - 59_000, 'abcdef').state
    store = messageReceipt(store, connection, { id: first, nonce: 'abcdef', status: 'accepted' }, now - 58_000)
    store = disconnectMessages(store, connection.id, now - 57_000)
    words = await read()
    assert.ok(words.includes(s.statusUnsure(s.statusWhyDelivered)), words)
    assert.equal(press(s.serveSend('Codex')).disabled, true)
    assert.ok(words.includes(s.serveSendHeld(s.messageDismiss)), words)
    assert.ok(!words.includes(s.serveSendBusy), words)
    assert.equal(press(s.messageTakeBack), undefined, 'it was delivered, so nothing is taken back')
    press(s.messageDismiss).click()
    await dom.flush()
    assert.deepEqual(dom.requests.at(-1).body, { id: first })
    words = await read()
    assert.equal(press(s.messageDismiss), undefined, words)
    assert.ok(!words.includes(s.serveSendHeld(s.messageDismiss)), words)
    assert.equal(press(s.serveSend('Codex')).disabled, false)
    // The same words again are a message of their own.
    dom.inputs(card())[0].value = 'First words'
    press(s.serveSend('Codex')).click()
    await dom.flush()
    assert.equal(dom.requests.at(-1).body.text, 'First words')
    assert.notEqual(dom.requests.at(-1).body.id, first)
    assert.equal(store.messages.filter(one => one.status === 'queued').length, 1)
  }
})

test('a message the card does not show, which keeps its session from the next one, has its own line and button there (#2678)', async () => {
  const now = Date.now()
  const session = 'sample-s1'
  const connection = { ...sampleBinding('codex', 'live'), session, surface: SURFACE_IDS.codexDaemon, expires: now + 120_000 }
  const group = { now, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [] }
  const ids = ['1'.repeat(64), '2'.repeat(64)]
  const fileOf = steps => `## Synthetic\n<!-- auto session=ab267802 agent=codex resume=${session} state=waiting updated=${new Date(now).toISOString()} -->\n### Codex row\n${steps}\n<!-- /auto session=ab267802 -->\n`
  for (const s of [EN, ZH_TW, ZH_CN]) {
    const pageOf = async (steps, first) => {
      let store = first
      const viewOf = () => {
        const view = buildView(parseProgress(fileOf(steps)), [], null, now, 0, {}, s)
        view.waiting.forEach((ask, index) => { ask.questionId = ids[index] })
        return view
      }
      const modelOf = () => serveModel(viewOf(), [], s, new Set(), false, { connections: [connection], mailboxes: [], messages: store.messages.map(shownMessage) }, false, group, RECEIVER_ROUTES)
      const dom = await pageDom(servePage(s, 'synthetic'), modelOf(), async request => {
        if (request.path === '/api/messages/dismiss') store = dismissMessage(store, request.body.id, now)
        return { ok: true, json: async () => ({ ok: true }) }
      })
      return { dom, modelOf, redraw: () => dom.redraw(modelOf()), message: id => store.messages.find(one => one.id === id) }
    }
    // The board's message ended with no confirmed reply, and another AI's message waits behind it.
    let store = queueMessage({ messages: [], mailboxes: [] }, { id: 'mine', target: connection.id, turn: connection.turn, text: 'mine' }, 'board', connection, now - 60_000).state
    store = claimMessages(store, connection, now - 59_000, 'abcdef').state
    store = messageReceipt(store, connection, { id: 'mine', nonce: 'abcdef', status: 'uncertain', error: 'ACK_MISSING' }, now - 58_000)
    store = { ...store, messages: store.messages.map(one => ({ ...one, error: 'DISCONNECTED' })) }
    store = queueMessage(store, { id: 'peer', target: connection.id, turn: connection.turn, text: 'peer' }, 'claude:other-session', connection, now - 1000).state
    const row = await pageOf('- [ ] Step', store)
    openBoardView(row.dom, 'all', s.pgOthers)
    const card = () => row.dom.cards().find(one => row.dom.inputs(one).length)
    const press = word => row.dom.buttons(card()).find(one => one.textContent === word)
    assert.equal(press(s.serveSend('Codex')).disabled, true)
    // Two hold the session, so no button alone is said to be enough.
    assert.ok(row.dom.text().includes(s.serveSendHeldMany), row.dom.text())
    assert.ok(![s.serveSendHeld(s.messageTakeBack), s.serveSendHeldOther(s.messageDismiss)].some(line => row.dom.text().includes(line)), row.dom.text())
    // Each button ends its own message, and Send is on once none is left.
    press(s.messageDismiss).click()
    await row.dom.flush()
    assert.deepEqual(row.dom.requests.at(-1).body, { id: 'mine' })
    await row.redraw()
    assert.equal(row.message('peer').status, 'queued')
    assert.equal(press(s.serveSend('Codex')).disabled, true)
    assert.ok(row.dom.text().includes(s.serveSendHeld(s.messageTakeBack)), row.dom.text())
    assert.ok(!row.dom.text().includes(s.serveSendHeldMany), row.dom.text())
    press(s.messageTakeBack).click()
    await row.dom.flush()
    assert.deepEqual(row.dom.requests.at(-1).body, { id: 'peer' })
    await row.redraw()
    assert.equal(press(s.serveSend('Codex')).disabled, false)

    // The answer to the session's first question waits, so the second one says why it cannot be sent yet.
    const steps = '- [?] First question?\n- [?] Second question?'
    const asked = await pageOf(steps, queueMessage({ messages: [], mailboxes: [] }, { id: 'one', target: connection.id, turn: connection.turn, text: 'yes', answers: ids[0] }, 'board', connection, now - 1000).state)
    assert.deepEqual(asked.modelOf().asks.map(ask => [ask.receipt?.ends, ask.held]), [['takeBack', undefined], [undefined, { id: 'one', ends: 'takeBack' }]])
    const second = () => asked.dom.cards().find(one => asked.dom.buttons(one).some(button => button.textContent === s.messageTakeBack) && one.readText.includes('Second question?'))
    assert.ok(second().readText.includes(s.serveSendHeldOther(s.messageTakeBack)), second().readText)
    asked.dom.buttons(second()).find(one => one.textContent === s.messageTakeBack).click()
    await asked.dom.flush()
    assert.deepEqual(asked.dom.requests.at(-1).body, { id: 'one' })
    await asked.redraw()
    assert.ok(!asked.dom.text().includes(s.serveSendHeldOther(s.messageTakeBack)), asked.dom.text())
    // On its way, or in the board's own run of the turn, it ends by itself: the other question says so, with no button.
    const going = claimMessages(queueMessage({ messages: [], mailboxes: [] }, { id: 'one', target: connection.id, turn: connection.turn, text: 'yes', answers: ids[0] }, 'board', connection, now).state, connection, now, 'abcdef').state
    assert.deepEqual((await pageOf(steps, going)).modelOf().asks.map(ask => [ask.isSending, ask.receipt?.ends, ask.held]), [[true, undefined, undefined], [true, undefined, { isGoing: true }]])
    // A message on its way holds the session too, though it has no button yet: the one that waits behind it is not said to be enough.
    const behind = queueMessage(going, { id: 'peer', target: connection.id, turn: connection.turn, text: 'peer' }, 'claude:other-session', connection, now).state
    const both = { id: 'peer', ends: 'takeBack', isMany: true }
    const crowded = await pageOf(steps, behind)
    assert.deepEqual(crowded.modelOf().asks.map(ask => [ask.receipt?.id, ask.receipt?.ends, ask.held]), [['one', undefined, both], [undefined, undefined, both]])
    assert.ok(crowded.dom.text().includes(s.serveSendHeldMany) && !crowded.dom.text().includes(s.serveSendHeldOther(s.messageTakeBack)), crowded.dom.text())
    // Nor is the card's own message, when it is another one that is on its way.
    const peerGoing = claimMessages(queueMessage({ messages: [], mailboxes: [] }, { id: 'peer', target: connection.id, turn: connection.turn, text: 'peer' }, 'claude:other-session', connection, now).state, connection, now, 'abcdef').state
    const own = await pageOf('- [ ] Step', queueMessage(peerGoing, { id: 'mine', target: connection.id, turn: connection.turn, text: 'mine' }, 'board', connection, now).state)
    openBoardView(own.dom, 'all', s.pgOthers)
    assert.deepEqual(own.modelOf().groups.flatMap(group => group.rows).map(one => [one.receipt?.id, one.receipt?.ends, one.held]), [['mine', 'takeBack', { isMany: true }]])
    const ownCard = own.dom.cards().find(one => own.dom.inputs(one).length)
    assert.ok(ownCard.readText.includes(s.serveSendHeldMany) && !ownCard.readText.includes(s.serveSendHeld(s.messageTakeBack)), ownCard.readText)
    assert.equal(own.dom.buttons(ownCard).filter(one => [s.messageTakeBack, s.messageDismiss].includes(one.textContent)).length, 1)
    // Two that a card does not show.
    let two = messageReceipt(going, connection, { id: 'one', nonce: 'abcdef', status: 'uncertain', error: 'ACK_MISSING' }, now)
    two = queueMessage({ ...two, messages: two.messages.map(one => ({ ...one, error: 'DISCONNECTED' })) }, { id: 'peer', target: connection.id, turn: connection.turn, text: 'peer' }, 'claude:other-session', connection, now).state
    assert.deepEqual((await pageOf(steps, two)).modelOf().asks[1].held, { id: 'one', ends: 'dismiss', isMany: true })
  }
})

test('a question whose choices are off for another message on its way says so once, on every route and in both views of its answer (#2678)', async () => {
  const now = Date.now()
  const session = 'sample-s1'
  const ids = ['1'.repeat(64), '2'.repeat(64)]
  const group = { now, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [] }
  const count = (text, part) => text.split(part).length - 1
  for (const [lang, s] of Object.entries({ en: EN, 'zh-TW': ZH_TW, 'zh-CN': ZH_CN })) {
    for (const [agent, kind, surface] of [['codex', 'live', SURFACE_IDS.codexDaemon], ['codex', 'mailbox', SURFACE_IDS.cli], ['claude', 'live', SURFACE_IDS.claude]]) {
      const name = `${lang} ${agent} ${kind}`
      const binding = { ...sampleBinding(agent, kind), session, surface, expires: now + 120_000 }
      const file = `## Synthetic\n<!-- auto session=ab267803 agent=${agent} resume=${session} state=waiting updated=${new Date(now).toISOString()} -->\n### Sample row\n- [?] First: red or blue?\n- [?] Second: east or west?\n<!-- /auto session=ab267803 -->\n`
      const view = buildView(parseProgress(file), [], null, now, 0, {}, s)
      view.waiting.forEach((ask, index) => { ask.questionId = ids[index] })
      const sent = queueMessage({ messages: [], mailboxes: kind === 'mailbox' ? [binding] : [] }, { id: 'going', target: binding.id, turn: binding.turn, text: 'red', answers: ids[0] }, 'board', binding, now).state
      const store = claimMessages(sent, binding, now, 'abcdef').state
      const model = serveModel(view, [], s, new Set(), false, { connections: kind === 'live' ? [binding] : [], mailboxes: kind === 'mailbox' ? [binding] : [], messages: store.messages.map(shownMessage) }, false, group, RECEIVER_ROUTES)
      const dom = await pageDom(servePage(s, 'synthetic'), model, async () => ({ ok: true, json: async () => ({ ok: true }) }))
      assert.deepEqual(model.asks.map(ask => ask.isSending), [true, true], name)
      const cardOf = choice => dom.cards().find(one => dom.buttons(one).some(button => button.textContent === choice))
      assert.equal(dom.buttons(cardOf('east')).find(one => one.textContent === 'east').disabled, true, name)
      assert.equal(count(cardOf('east').readText, s.serveSendBusy), 1, `${name}: ${cardOf('east').readText}`)
      // No line beside it says that an answer goes in at once.
      const { lineText } = model.asks[1]
      assert.ok(lineText, name)
      dom.buttons(cardOf('east')).find(one => String(one.className).includes('q-toggle')).click()
      assert.equal(count(cardOf('east').readText, lineText), 0, `${name}, opened: ${cardOf('east').readText}`)
      // The answered question's own line says where its message is.
      assert.equal(count(cardOf('red').readText, s.serveSendBusy), 0, `${name}: ${cardOf('red').readText}`)
      dom.buttons(cardOf('east')).find(one => one.textContent === s.pgWriteOwn).click()
      assert.equal(count(cardOf('east').readText, s.serveSendBusy), 1, `${name}, own words: ${cardOf('east').readText}`)
      assert.equal(dom.buttons(cardOf('east')).filter(one => [s.messageTakeBack, s.messageDismiss].includes(one.textContent)).length, 0, name)
    }
  }
})

test('while the board runs a closed session again for one question, its other question says why its choices are off (#2678)', async () => {
  // Only with --allow-resume. The run brings the session back, so its other question can stand on the board with a route of its own.
  const now = Date.now()
  const session = 'sample-s1'
  const binding = { ...sampleBinding('codex', 'mailbox'), session, surface: SURFACE_IDS.cli, expires: now + 120_000 }
  const group = { now, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [] }
  const file = `## Synthetic\n<!-- auto session=ab267804 agent=codex resume=${session} dir=%2Fwork%2Fsynthetic state=waiting updated=${new Date(now).toISOString()} -->\n### Sample row\n- [?] First: red or blue?\n- [?] Second: east or west?\n<!-- /auto session=ab267804 -->\n`
  const view = buildView(parseProgress(file), [], null, now, 0, {}, EN)
  const running = sendKey(view.waiting[0].target)
  const modelWith = sending => serveModel(view, [], EN, sending, false, { connections: [], mailboxes: [binding], messages: [] }, true, group, RECEIVER_ROUTES)
  const free = modelWith(new Set())
  assert.deepEqual(free.asks.map(ask => [ask.send, ask.isSending, ask.held]), [['mailbox', false, undefined], ['mailbox', false, undefined]])
  const busy = modelWith(new Set([running, cardSendKey(free.asks[0].key)]))
  assert.deepEqual(busy.asks.map(ask => [ask.isSending, ask.held]), [[true, undefined], [true, { isGoing: true }]])
  // A copied answer goes nowhere, so nothing holds it: no route, no line.
  const copied = serveModel(view, [], EN, new Set([running]), false, undefined, true, group, RECEIVER_ROUTES)
  assert.deepEqual(copied.asks.map(ask => [ask.isSending, ask.held]), [[true, undefined], [true, undefined]])
})

test('a question nobody answered yet is not marked as queued (#2678)', () => {
  for (const s of [EN, ZH_TW, ZH_CN]) assert.ok(!s.statusQueued('').startsWith(s.pgRouteQueue), s.pgRouteQueue)
  assert.deepEqual([EN, ZH_TW, ZH_CN].map(s => s.pgRouteQueue), ['Arrives later', '稍後送達', '稍后送达'])
})

test('the page colours the line by its tone and reads only a line that needs the person out at once', () => {
  const wrong = []
  const tones = new Set()
  for (const name of DELIVERY_STATES) {
    for (const shape of shapeNames(name)) {
      const shown = receiptOf(name, shape)?.shown
      if (shown === undefined) continue
      tones.add(shown.tone)
      for (const agent of ['codex', 'claude']) {
        const one = receiptElement(pageScope.receiptLine(receiptOf(name, shape), 'k', agent, true))
        const where = `${label(name, shape)} ${agent}`
        if (one?.cls !== `receipt t-${shown.tone}`) wrong.push(`${where}: class ${one?.cls}, tone ${shown.tone}`)
        if (one?.attributes.role !== (shown.tone === 'alert' ? 'alert' : 'status')) wrong.push(`${where}: role ${one?.attributes.role}, tone ${shown.tone}`)
      }
    }
  }
  assert.deepEqual(wrong, [], wrong.join('\n'))
  assert.deepEqual([...tones].sort(), ['alert', 'done', 'wait'])
})

test('no uncertain receipt sends again a message its host accepted before, in any state of the table (#1553, #1407)', () => {
  const wrong = []
  for (const name of DELIVERY_STATES) {
    for (const shape of shapeNames(name)) {
      const { message, binding, state } = sampleOf(name, shape)
      let after
      try {
        after = applyEvent(state, message, binding, 'unsure').state
      } catch (error) {
        assert.ok(isBoardError(error), `${label(name, shape)}: ${error.stack}`)
      }
      // Sent again: its own binding, on its surface, takes it at once, once its lease passed, or after its hook hands it back
      // (plainly, or as a wake never sent).
      let isSentAgain = false
      if (after !== undefined) {
        const one = after.messages.find(item => item.id === message.id)
        const own = { ...binding, surface: one.surface ?? binding.surface }
        const at = one.updated + 1000
        const back = isUnsent => releaseMailboxMessage(after, binding.agent, binding.session, one.ref ?? '', at, isUnsent)
        isSentAgain = [[after, at], [after, one.claimed + MAILBOX_LEASE_MS], [back(false), at + 1000], [back(true), at + 1000]]
          .some(([store, now]) => claimMessages(store, own, now, 'd4e5f6', binding.scope === 'mailbox' ? 'ba9876543210' : undefined).messages.some(item => item.id === message.id))
      }
      if ((message.status === 'accepted' || message.hasAccepted === true) && isSentAgain) wrong.push(`${label(name, shape)}: accepted before and sent again`)
    }
  }
  assert.deepEqual(wrong, [], wrong.join('\n'))
})

test('an uncertain receipt does not make a wake that reads "sent, not confirmed" hold its session again, as a late accept does not (#1553)', () => {
  const wrong = []
  for (const shape of shapeNames('unconfirmed')) {
    const where = label('unconfirmed', shape)
    const { message, binding, state } = sampleOf('unconfirmed', shape)
    // The sample frees its session before the receipt, so a hold after it comes from the receipt.
    assert.equal(stateOf(message), 'unconfirmed', where)
    for (const event of ['accept', 'unsure', 'timeout']) {
      const after = applyEvent(state, message, binding, event).state
      const one = after.messages.find(item => item.id === message.id)
      if (stateOf(one) !== 'unconfirmed') wrong.push(`${where} x ${event}: reads ${stateOf(one)}`)
      const at = one.updated + 1000
      let isBusy = false
      try {
        queueMessage(after, { id: 'm2', target: binding.id, turn: binding.turn, text: 'next' }, 'board', binding, at)
      } catch (error) {
        if (error.message !== 'PAIR_BUSY') throw error
        isBusy = true
      }
      if (isBusy) wrong.push(`${where} x ${event}: the next message is refused as busy`)
    }
  }
  assert.deepEqual(wrong, [], wrong.join('\n'))
})

// A wake that reads "sent, not confirmed", then events in order through the binding that holds it (#1553).
const unconfirmedAfter = (events, shape) => {
  const { message, binding, state: first } = sampleOf('unconfirmed', shape)
  assert.equal(stateOf(message), 'unconfirmed')
  let state = first
  for (const event of events) state = applyEvent(state, state.messages.find(item => item.id === message.id), binding, event).state
  return { message, binding, state, one: state.messages.find(item => item.id === message.id) }
}
const lateUncertain = { unsure: 'unsure', timeout: 'timeout' }

test('after a late uncertain receipt an unconfirmed wake is not handed out again, its hand-back and attempt change nothing, and the next queued message goes out once (#1553)', () => {
  for (const event of Object.values(lateUncertain)) {
    const { message, binding, state, one } = unconfirmedAfter([event])
    const at = one.updated + 1000
    const queued = queueMessage(state, { id: 'm2', target: binding.id, turn: binding.turn, text: 'next' }, 'board', binding, at).state
    const first = claimMessages(queued, binding, at, 'd4e5f6', 'ba9876543210')
    assert.deepEqual(first.messages.map(item => item.id), ['m2'], event)
    // m2 may be taken again while nobody marked it (an OpenCode re-take); the unconfirmed wake never is.
    assert.ok(!claimMessages(first.state, binding, at + 1000, 'a1a1a1', 'cdcdcdcdcdcd').messages.some(item => item.id === message.id), event)
    for (const next of ['releaseUnsent', 'release']) assert.equal(stateOf(unconfirmedAfter([event, next]).one), 'unconfirmed', `${event} then ${next}`)
    assert.throws(() => applyEvent(state, one, binding, 'attempt'), { message: 'CLAIM_LOST' }, event)
    assert.deepEqual(state.messages.find(item => item.id === message.id), message, event)
  }
})

test('a late uncertain receipt restarts neither the open limit nor the day an unconfirmed wake keeps its text (#1553)', () => {
  for (const event of Object.values(lateUncertain)) {
    const atOpenLimit = unconfirmedAfter([event, 'openLimit']).one
    assert.equal(stateOf(atOpenLimit), 'unconfirmed', `${event} then openLimit`)
    assert.ok(atOpenLimit.text.length > 0, `${event} then openLimit keeps the text`)
    assert.equal(stateOf(unconfirmedAfter([event, 'dayLimit']).one), 'expired', `${event} then dayLimit`)
    const accepted = unconfirmedAfter([event, 'dayLimit'], 'acceptedBefore')
    assert.equal(stateOf(accepted.one), 'wakeExpired', `${event} then dayLimit, accepted before`)
    assert.equal(stateOf(applyEvent(accepted.state, accepted.one, accepted.binding, 'ack').state.messages[0]), 'acknowledged', `${event}, dayLimit, then a late ACK`)
  }
})

test('late receipts in either order leave an unconfirmed wake holding nothing, and a later ACK, reject, dismiss or turn-ended receipt still finishes it as before (#1553)', () => {
  const holdsNothing = ({ one, binding, state }, where) => {
    assert.equal(stateOf(one), 'unconfirmed', where)
    assert.doesNotThrow(() => queueMessage(state, { id: 'm2', target: binding.id, turn: binding.turn, text: 'next' }, 'board', binding, one.updated + 1000), where)
  }
  for (const order of [['accept', 'unsure'], ['accept', 'timeout'], ['unsure', 'accept'], ['timeout', 'accept']]) {
    const after = unconfirmedAfter(order)
    holdsNothing(after, order.join(' then '))
    assert.equal(after.one.hasAccepted, true, order.join(' then '))
    assert.equal(after.one.updated, after.message.updated, order.join(' then '))
  }
  for (const order of [['timeout', 'unsure'], ['unsure', 'unsure'], ['restart', 'unsure'], ['restart', 'timeout']]) {
    const after = unconfirmedAfter(order)
    holdsNothing(after, order.join(' then '))
    assert.deepEqual(after.one, after.message, order.join(' then '))
  }
  for (const shape of [undefined, 'acceptedBefore']) {
    for (const event of Object.values(lateUncertain)) {
      const where = `${label('unconfirmed', shape)} x ${event}`
      assert.equal(stateOf(unconfirmedAfter([event, 'ack'], shape).one), 'acknowledged', `${where} then ack`)
      assert.equal(stateOf(unconfirmedAfter([event, 'reject'], shape).one), 'rejected', `${where} then reject`)
      assert.equal(stateOf(unconfirmedAfter([event, 'dismiss'], shape).one), 'dismissed', `${where} then dismiss`)
    }
    assert.equal(stateOf(unconfirmedAfter(['fail'], shape).one), 'turnEnded', `${label('unconfirmed', shape)} x fail`)
  }
})

test('nothing a hook was handed before a board start goes out after it, whatever receipts its session sends since, in any state of the table (#1407)', () => {
  const wrong = []
  let checked = 0
  for (const name of DELIVERY_STATES) {
    for (const shape of shapeNames(name)) {
      const { message, binding, state } = sampleOf(name, shape)
      // Handed to a hook: a mailbox message with an ACK code. OpenCode's keep their own rules (#724, #1366).
      if (!isMailboxTarget(message.target) || message.nonce === '' || message.to.startsWith('opencode:') || !isOpen(message)) continue
      for (const errors of [[undefined], ['TIMEOUT', undefined], ['TURN_ABORTED', undefined]]) {
        const start = message.updated + 1000
        let after = restartMessages(state, start)
        for (const [index, error] of errors.entries()) {
          try {
            after = messageReceipt(after, binding, { id: message.id, nonce: message.nonce, status: 'uncertain', ...(error === undefined ? {} : { error }) }, start + 1000 * (index + 1))
          } catch (failure) {
            assert.ok(isBoardError(failure), `${label(name, shape)}: ${failure.stack}`)
          }
        }
        // Sent again: its own binding takes it, at once or after its lease, or its hook hands back its old claim first.
        const own = { ...binding, surface: message.surface ?? binding.surface }
        const late = start + 10 * MAILBOX_LEASE_MS
        const back = releaseMailboxMessage(after, binding.agent, binding.session, message.ref ?? '', late)
        const isSentAgain = [[after, start + 5000], [after, late], [back, late + 1000]]
          .some(([store, now]) => claimMessages(store, own, now, 'd4e5f6', 'ba9876543210').messages.some(item => item.id === message.id))
        if (isSentAgain) wrong.push(`${label(name, shape)}: sent again after a start, then ${errors.map(error => error ?? 'no error').join(', ')}`)
        checked++
      }
    }
  }
  assert.ok(checked > 30, `only ${checked} checked`)
  assert.deepEqual(wrong, [], wrong.join('\n'))
})

test('nothing a hook was handed goes out again after its lease, whatever receipts its session sends since, in any state of the table', () => {
  const wrong = []
  let checked = 0
  for (const name of DELIVERY_STATES) {
    for (const shape of shapeNames(name)) {
      const { message, binding, state } = sampleOf(name, shape)
      // A claim a hook holds: a mailbox message with an ACK code, not queued. OpenCode's keep their own rules (#724, #1366);
      // DeepSeek's follow this one since its plugin gives a claim back while its session works (#1870).
      if (!isMailboxTarget(message.target) || message.nonce === '' || message.status === 'queued' || message.to.startsWith('opencode:') || !isOpen(message)) continue
      for (const errors of [[undefined], ['TIMEOUT', undefined], ['TURN_ABORTED', undefined]]) {
        // Any write after the lease prunes the store first.
        const lapsed = Math.max(message.claimed, message.updated) + MAILBOX_LEASE_MS
        let after = pruneMessages(state, lapsed)
        for (const [index, error] of errors.entries()) {
          try {
            after = messageReceipt(after, binding, { id: message.id, nonce: message.nonce, status: 'uncertain', ...(error === undefined ? {} : { error }) }, lapsed + 1000 * (index + 1))
          } catch (failure) {
            assert.ok(isBoardError(failure), `${label(name, shape)}: ${failure.stack}`)
          }
        }
        // Sent again: its own binding takes it, before or after a prune, or its hook hands back its old claim first.
        const own = { ...binding, surface: message.surface ?? binding.surface }
        const late = lapsed + 10 * MAILBOX_LEASE_MS
        const back = releaseMailboxMessage(after, binding.agent, binding.session, message.ref ?? '', late)
        const isSentAgain = [[after, lapsed + 5000], [after, late], [pruneMessages(after, late), late], [back, late + 1000]]
          .some(([store, now]) => claimMessages(store, own, now, 'd4e5f6', 'ba9876543210').messages.some(item => item.id === message.id))
        if (isSentAgain) wrong.push(`${label(name, shape)}: sent again after its lease, then ${errors.map(error => error ?? 'no error').join(', ')}`)
        checked++
      }
    }
  }
  assert.ok(checked > 20, `only ${checked} checked`)
  assert.deepEqual(wrong, [], wrong.join('\n'))
})

test('the page keeps the attempt id of a message that reads HOLDER_LOST', () => {
  // A hook's claim whose lease passed, as the store holds it once a write pruned it.
  const { message, binding, state } = sampleOf('leased')
  const pruned = pruneMessages(state, message.claimed + MAILBOX_LEASE_MS)
  const lost = pruned.messages.find(one => one.id === message.id)
  assert.deepEqual([lost.status, lost.error, lost.text], ['uncertain', 'HOLDER_LOST', message.text])
  // The card reads Unsure, and the page keeps the id its press made, so a press again sends that id and not a new message.
  assert.equal(cardOf('holderLost', undefined, 'codex'), EN.statusUnsure(EN.statusWhyHolderLost))
  pageScope.messageAttempts.k = { id: lost.id, text: lost.text }
  pageScope.releaseFinishedAttempt({ id: lost.id, status: lost.status, error: lost.error, isMailbox: true }, false)
  assert.equal(pageScope.messageAttempts.k?.id, lost.id)
  delete pageScope.messageAttempts.k
  const again = queueMessage(pruned, { id: lost.id, target: lost.target, turn: lost.turn, text: lost.text }, 'board', binding, message.claimed + MAILBOX_LEASE_MS + 1)
  assert.equal(again.message, lost)
  assert.equal(again.state, pruned)
})

test('combined flag shapes predict both card and transitions when independent flags interact (#1560)', () => {
  assert.ok('acceptedBefore+onHook' in shapesOf('turnEnded'))
  const hookAfterAccept = rowOf('turnEnded', 'acceptedBefore+onHook')
  assert.equal(hookAfterAccept.status, 'unsure')
  assert.equal(hookAfterAccept.on.accept, 'handed')
  assert.equal(hookAfterAccept.on.unsure, 'leased')
  assert.equal(observe('turnEnded', 'accept', 'acceptedBefore+onHook'), 'handed')

  // DeepSeek's claim, and one an earlier release handed out again, is no longer handed out after its lease (#1870).
  for (const shape of ['onDeepSeek', 'repeated', 'otherSurface+onDeepSeek', 'acceptedBefore+repeated']) {
    assert.equal(rowOf('leased', shape).on.claimLate, 'leased', shape)
    assert.equal(observe('leased', 'claimLate', shape), 'leased', shape)
  }
  assert.equal(rowOf('inDoubt', 'acceptedBefore+otherError').status, 'unsure')
  assert.equal(rowOf('acceptedLost', 'awaitsAck+otherError').status, 'unsure')
  // Refused after something took it: Unsure, whether it was stopped or refused.
  assert.equal(rowOf('rejected', 'acceptedBefore+stopped').status, 'unsure')
  assert.equal(rowOf('turnEnded', 'acceptedBefore+onWake').on.openLimit, 'wakeExpired')
  assert.equal('acceptedBefore+onWake' in shapesOf('expired'), false)
})

test('the delivery table held shape for the Codex desktop app keeps claim queued and rejects at the limits (#1775)', () => {
  assert.ok('appHeld' in shapesOf('queued'), 'queued defines the appHeld shape')
  assert.ok(DELIVERY_TABLE.queued.shapes && 'appHeld' in DELIVERY_TABLE.queued.shapes, 'DELIVERY_TABLE.queued.shapes defines appHeld')
  const row = rowOf('queued', 'appHeld')
  assert.equal(row.on.claim, 'queued')
  assert.equal(row.on.openLimit, 'rejected')
  assert.equal(row.on.dayLimit, 'rejected')
  assert.equal(observe('queued', 'claim', 'appHeld'), 'queued')
  assert.equal(observe('queued', 'openLimit', 'appHeld'), 'rejected')
  assert.equal(observe('queued', 'dayLimit', 'appHeld'), 'rejected')
})

// A small seeded generator, so every run plays the same orders.
const generator = seed => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const EVERY_KIND = ['send', 'send', 'claim', 'claim', 'claim', 'pull', 'wake', 'receipt', 'receipt', 'hook', 'hook', 'dismiss', 'disconnect', 'leave', 'endMailbox', 'restart', 'tick', 'tick', 'tick']

test('short random event orders never lose a message, never send one twice, never start one in a running turn, and never open a finished one (#1543)', () => {
  const reached = new Set()
  let handOuts = 0
  for (let run = 0; run < 300; run++) {
    const random = generator(run + 1)
    const pick = list => list[Math.floor(random() * list.length)]
    // ACK codes and claim names as the board makes and takes them: 6 and 12 hex characters.
    const hex = size => Array.from({ length: size }, () => Math.floor(random() * 16).toString(16)).join('')
    const codexBox = sampleBinding('codex', 'mailbox')
    const opencodeBox = sampleBinding('opencode', 'mailbox')
    const deepseekBox = sampleBinding('deepseek', 'mailbox')
    let live = sampleBinding('codex', 'live')
    let state = { messages: [], mailboxes: [codexBox, opencodeBox, deepseekBox] }
    let now = SAMPLE_NOW
    // Each order sends and takes through some of the receivers: all of them, or one alone, so a hook's claim, DeepSeek's
    // too (#1870), can read HOLDER_LOST.
    const using = pick([['live', 'codexBox', 'opencodeBox', 'deepseekBox'], ['live', 'codexBox'], ['codexBox'], ['opencodeBox'], ['deepseekBox']])
    const receiver = () => ({ live, codexBox, opencodeBox, deepseekBox })[pick(using)]
    // Some orders only send, claim and wait, so a claim can lapse past its lease.
    const kinds = pick([EVERY_KIND, EVERY_KIND, EVERY_KIND, ['send', 'claim', 'claim', 'tick']])
    const seen = new Map()
    for (let step = 0; step < 40; step++) {
      const before = state
      const kind = pick(kinds)
      let where = `run ${run}, step ${step}, ${kind}`
      let sent = []
      let body
      try {
        if (kind === 'send') {
          const binding = receiver()
          const id = `m${run}x${step}`
          state = queueMessage(state, { id, target: binding.id, turn: binding.turn, text: `words ${step}` }, 'board', binding, now).state
          seen.set(id, { handed: 0, nonce: '', isAccepted: false, redelivered: 0, handedBeforeStart: false })
        } else if (kind === 'claim' || kind === 'pull') {
          // A claim by a receiver, named as a hook names it; or the agent's own MCP pull, an unnamed claim on its mailbox.
          const binding = kind === 'pull' ? { ...pick([codexBox, opencodeBox, deepseekBox]), surface: MCP_SURFACE } : receiver()
          const result = claimMessages(state, binding, now, hex(6), kind === 'claim' && binding.scope === 'mailbox' ? hex(12) : undefined)
          state = result.state
          sent = result.messages
        } else if (kind === 'wake') {
          // OpenCode's plugin takes a message under a name and marks the wake it starts, as it does before it calls the host.
          const ref = hex(12)
          const result = claimMessages(state, opencodeBox, now, hex(6), ref)
          sent = result.messages
          state = sent.length === 0 ? result.state : mailboxAction(result.state, 'mailbox-attempt', { agent: 'opencode', session: 's1', ref }, now).state
        } else if (kind === 'receipt' || kind === 'dismiss') {
          const one = pick(state.messages.filter(message => kind === 'dismiss' || message.nonce !== ''))
          if (one !== undefined) {
            const event = kind === 'dismiss' ? 'dismiss' : pick(['accept', 'ack', 'reject', 'fail', 'timeout', 'unsure'])
            where += ` ${event} ${one.id}`
            const status = { accept: 'accepted', ack: 'acknowledged', reject: 'rejected', fail: 'uncertain', timeout: 'uncertain', unsure: 'uncertain' }[event]
            const error = { fail: 'TURN_ABORTED', timeout: 'TIMEOUT' }[event]
            const binding = one.to.startsWith('opencode:') ? opencodeBox : one.to.startsWith('deepseek:') ? deepseekBox : live
            state = event === 'dismiss' ? dismissMessage(state, one.id, now) : messageReceipt(state, binding, {
              id: one.id, nonce: one.nonce, status, ...(event === 'ack' ? { reply: `ACK ${one.nonce}` } : {}), ...(error === undefined ? {} : { error }),
            }, now)
          }
        } else if (kind === 'hook') {
          // A hook's own call on a mailbox message, through the board's handler: OpenCode's plugin marks the wake it starts, a
          // hook hands its claim back (OpenCode's plugin says when it never sent it), or a caller that can ACK takes it.
          const one = pick(state.messages.filter(message => isMailboxTarget(message.target) && message.nonce !== ''))
          if (one !== undefined) {
            const agent = one.to.startsWith('opencode:') ? 'opencode' : one.to.startsWith('deepseek:') ? 'deepseek' : 'codex'
            const action = pick(agent === 'opencode' ? ['mailbox-attempt', 'mailbox-release', 'mailbox-accept'] : ['mailbox-release', 'mailbox-accept'])
            body = action === 'mailbox-accept' ? { agent, session: 's1', id: one.id, nonce: one.nonce, awaitsAck: true }
              : { agent, session: 's1', ref: one.ref ?? hex(12), ...(action === 'mailbox-release' && agent === 'opencode' && random() < 0.5 ? { unsent: true } : {}) }
            where += ` ${action}${body.unsent ? ' unsent' : ''} ${one.id}`
            state = mailboxAction(state, action, body, now).state
          }
        } else if (kind === 'disconnect' || kind === 'leave') {
          // The live receiver goes and a new one of the same session connects; one that only left keeps its queue for the next.
          state = disconnectMessages(state, live.id, now, kind === 'leave')
          live = { ...live, id: `c${run}x${step}`, turn: `t${run}x${step}` }
          if (kind === 'leave') state = rebindMessages(state, live, id => id === live.id)
        } else if (kind === 'endMailbox') {
          state = disconnectMessages(state, pick([codexBox, opencodeBox, deepseekBox]).id, now)
        } else if (kind === 'restart') {
          // The board starts again and loads the store (#1407).
          state = restartMessages(state, now)
          for (const record of seen.values()) if (record.handed > 0) record.handedBeforeStart = true
        } else {
          // Mostly short steps and lease ends, so a hook's claim can lapse up to its last repeat.
          now += pick([1000, MAILBOX_LEASE_MS, MAILBOX_LEASE_MS, MAILBOX_LEASE_MS, OPEN_LIMIT_MS + 1000, FINISHED_KEEP_MS + 1000])
          state = pruneMessages(state, now)
        }
      } catch (error) {
        // The board refused the event and kept the store as it was.
        assert.ok(isBoardError(error), `${where}: ${error.stack}`)
        assert.equal(state, before, `${where}: ${error.message}`)
      }
      for (const one of before.messages) {
        const after = state.messages.find(message => message.id === one.id)
        if (isOpen(one)) {
          // Never lost: an open message stays in the store with its words.
          assert.ok(after !== undefined, `${where}: open message ${one.id} (${stateOf(one)}) left the store`)
          if (isOpen(after)) assert.notEqual(after.text, '', `${where}: open message ${one.id} lost its words`)
        } else {
          // Never opened again: a finished message stays finished until it leaves the store.
          assert.ok(after === undefined || !isOpen(after), `${where}: finished message ${one.id} (${stateOf(one)}) opened again as ${after && stateOf(after)}`)
        }
        // A started wake goes back to the queue only when its plugin says the host was never called (#724).
        if (one.attempted !== undefined && after?.status === 'queued') assert.ok(body?.unsent === true, `${where}: started wake ${one.id} went back to the queue`)
      }
      for (const one of sent) {
        handOuts++
        const earlier = before.messages.find(message => message.id === one.id)
        const record = seen.get(one.id)
        assert.ok(earlier !== undefined && isOpen(earlier), `${where}: ${one.id} was handed out from ${earlier && stateOf(earlier)}`)
        // Never sent twice: a message goes out again only while nobody took it, with its first ACK code. Taken again after its
        // lease passed, a started wake never goes, and a hook's claim says it is a repeat, up to the last; handed back by its
        // hook, it goes as it was.
        // Nothing handed out before a board start goes out after it, but OpenCode's, which keep their own rules (#1407).
        if (!one.to.startsWith('opencode:')) assert.ok(!record.handedBeforeStart, `${where}: ${one.id} was handed out before a board start and again after it`)
        if (record.handed > 0) {
          assert.ok(!record.isAccepted,`${where}: ${one.id} was handed out again after it was accepted`)
          assert.equal(one.nonce, record.nonce, `${where}: ${one.id} went out again under a new ACK code`)
          if (earlier.status === 'queued') assert.equal(one.redelivered ?? 0, record.redelivered, `${where}: ${one.id} came back with ${one.redelivered} repeats`)
          else {
            assert.equal(earlier.attempted, undefined, `${where}: ${one.id}, a started wake, went out again`)
            // Only OpenCode's claims are taken again; any other hook's, DeepSeek's too, reads HOLDER_LOST after its lease (#1843, #1870).
            assert.ok(one.to.startsWith('opencode:'), `${where}: ${one.id}, a hook's claim, went out again after its lease`)
          }
        }
        // Never started in a running turn: no other message of the session is in a state the table says may still run.
        for (const other of before.messages.filter(message => message.to === one.to && message.id !== one.id)) {
          assert.ok(!DELIVERY_TABLE[stateOf(other)].holdsStart, `${where}: ${one.id} went out while ${other.id} was ${stateOf(other)}`)
        }
        record.handed++
        record.nonce = one.nonce
        record.redelivered = one.redelivered ?? 0
      }
      for (const one of state.messages) {
        reached.add(stateOf(one))
        const record = seen.get(one.id)
        if (one.status === 'accepted' || one.status === 'acknowledged' || one.hasAccepted === true) record.isAccepted = true
      }
    }
  }
  // The orders reach every state of the table but leaseSpent, which only a store an earlier release saved holds: nothing
  // hands a claim out again now (#1870).
  assert.deepEqual(DELIVERY_STATES.filter(name => !reached.has(name)), ['leaseSpent'])
  assert.ok(handOuts > 300, `only ${handOuts} hand-outs`)
})

test('page holding and attempt release match holdsSend across all 27 delivery states including mailbox awaitsAck and lost surface', async () => {
  const wrong = []
  const now = SAMPLE_NOW
  const group = { now, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [] }
  for (const name of DELIVERY_STATES) {
    for (const shape of shapeNames(name)) {
      const where = label(name, shape)
      const expectedHold = rowOf(name, shape).holdsSend
      const { message, binding, state } = sampleOf(name, shape)
      const agent = message.to.split(':')[0]
      const session = 'sample-s1'
      const surface = agent === 'opencode' ? SURFACE_IDS.cli : agent === 'deepseek' ? SURFACE_IDS.web : agent === 'claude' ? SURFACE_IDS.claude : binding.scope === 'mailbox' ? SURFACE_IDS.cli : SURFACE_IDS.codexDaemon
      const liveBinding = { ...binding, session, surface, expires: now + 120_000 }
      const messaging = {
        connections: binding.scope !== 'mailbox' ? [liveBinding] : [],
        mailboxes: binding.scope === 'mailbox' ? [liveBinding] : [],
        messages: [{ ...shownMessage(message), to: `${agent}:${session}`, ...(isMailboxSurfaceLost(message, state.mailboxes) ? { isSurfaceLost: true } : {}) }],
      }
      const askFile = `## Synthetic\n<!-- auto session=ab154301 agent=${agent} resume=${session} state=waiting updated=${new Date(now).toISOString()} -->\n### Ask ${where}\n- [?] Continue?\n<!-- /auto session=ab154301 -->\n`
      const rowFile = `## Synthetic\n<!-- auto session=ab154302 agent=${agent} resume=${session} state=waiting updated=${new Date(now).toISOString()} -->\n### Row ${where}\n- [ ] Step\n<!-- /auto session=ab154302 -->\n`
      const askView = buildView(parseProgress(askFile), [], null, now, 0, {}, EN)
      const rowView = buildView(parseProgress(rowFile), [], null, now, 0, {}, EN)
      const localAsk = serveModel(askView, [], EN, new Set(), false, messaging, false, group, RECEIVER_ROUTES)
      const lanAsk = serveModel(askView, [], EN, new Set(), true, handledOnly(messaging), false, group, RECEIVER_ROUTES)
      const localRow = serveModel(rowView, [], EN, new Set(), false, messaging, false, group, RECEIVER_ROUTES)
      if (!Array.isArray(localAsk.holdingIds) || localAsk.holdingIds.includes(message.id) !== expectedHold) wrong.push(`${where} holdingIds=${JSON.stringify(localAsk.holdingIds)} expected=${expectedHold}`)
      if (lanAsk.holdingIds !== undefined) wrong.push(`${where} lan holdingIds=${JSON.stringify(lanAsk.holdingIds)} expected=undefined`)
      if (localAsk.asks[0]?.isSending !== expectedHold) wrong.push(`${where} localAsk.isSending=${localAsk.asks[0]?.isSending} expected=${expectedHold}`)
      if (localRow.groups[0]?.rows[0]?.isSending !== expectedHold) wrong.push(`${where} localRow.isSending=${localRow.groups[0]?.rows[0]?.isSending} expected=${expectedHold}`)
      if ((localAsk.view.needs.handled.length > 0) !== (lanAsk.view.needs.handled.length > 0)) wrong.push(`${where} handled local/LAN mismatch`)

      const receipt = receiptOf(name, shape, EN)
      pageScope.messageAttempts.k = { id: receipt.id, text: message.text || 'hello' }
      pageScope.releaseFinishedAttempt(receipt, agent === 'claude', agent)
      const kept = pageScope.messageAttempts.k?.id === receipt.id
      delete pageScope.messageAttempts.k
      if (kept !== expectedHold) wrong.push(`${where} releaseFinishedAttempt(${agent}) kept=${kept} expected=${expectedHold}`)
      if (name === 'handed' || name === 'handedLost') {
        pageScope.messageAttempts.k = { id: receipt.id, text: message.text || 'hello' }
        pageScope.releaseFinishedAttempt(receipt, true, 'claude')
        const claudeKept = pageScope.messageAttempts.k?.id === receipt.id
        delete pageScope.messageAttempts.k
        if (claudeKept) wrong.push(`${where} releaseFinishedAttempt(claude) kept=true expected=false`)
      }
    }
  }
  assert.deepEqual(wrong, [], wrong.join('\n'))

  // queuedForHook.otherSurface across two sendable surfaces (IDE -> agy TUI): Send stays disabled until Take back frees the slot.
  const box = { id: sampleBinding('antigravity', 'mailbox').id, agent: 'antigravity', session: 's-agy-01', surface: SURFACE_IDS.antigravityIde, turn: 'session', scope: 'mailbox', expires: now + 120_000 }
  const agyFile = `## Synthetic\n<!-- auto session=ab154303 agent=antigravity resume=s-agy-01 state=waiting updated=${new Date(now).toISOString()} -->\n### Agy switch\n- [ ] Step\n<!-- /auto session=ab154303 -->\n`
  const agyView = buildView(parseProgress(agyFile), [], null, now, 0, {}, EN)
  let agyStore = { messages: [], mailboxes: [box] }
  const agyModelOf = currentStore => serveModel(agyView, [], EN, new Set(), false, { connections: [], mailboxes: currentStore.mailboxes, messages: currentStore.messages.map(one => ({ ...shownMessage(one), ...(isMailboxSurfaceLost(one, currentStore.mailboxes) ? { isSurfaceLost: true } : {}) })) }, false, group, RECEIVER_ROUTES)
  const agyPage = await pageDom(servePage(EN, 'synthetic'), agyModelOf(agyStore), async request => {
    if (request.path === '/api/messages/dismiss') {
      agyStore = dismissMessage(agyStore, request.body.id, now + 5)
      return { ok: true, json: async () => ({ ok: true }) }
    }
    const { id, text, connection: target, turn } = request.body
    const currentBox = agyStore.mailboxes[0]
    const existing = agyStore.messages.find(one => one.id === id)
    if (existing) return { ok: true, json: async () => ({ ok: true, note: EN.serveQueuedNextTurn, receipt: shownMessage(existing) }) }
    agyStore = queueMessage(agyStore, { id, target, turn, text }, 'board', currentBox, now, 'local', undefined, 'nextTurn', currentBox.surface).state
    return { ok: true, json: async () => ({ ok: true, note: EN.serveQueuedNextTurn, receipt: shownMessage(agyStore.messages.find(one => one.id === id)) }) }
  })
  openBoardView(agyPage, 'all', EN.pgOthers)
  const card0 = agyPage.cards().find(one => agyPage.inputs(one).length)
  agyPage.inputs(card0)[0].value = 'Continue'
  agyPage.buttons(card0).find(one => one.textContent === EN.serveQueueNextTurn('Antigravity')).click()
  await agyPage.flush()
  const agyFirstId = agyPage.requests[0].body.id
  // Surface moves from IDE to agy TUI while M1 is queued.
  agyStore = { ...agyStore, mailboxes: [{ ...box, surface: SURFACE_IDS.antigravityTui }] }
  const movedModel = agyModelOf(agyStore)
  assert.equal(movedModel.groups[0].rows[0].isSending, true)
  assert.equal(movedModel.groups[0].rows[0].receipt?.isSurfaceLost, true)
  await agyPage.redraw(movedModel)
  const movedCard = agyPage.cards().find(one => agyPage.inputs(one).length)
  assert.equal(agyPage.buttons(movedCard).find(one => one.textContent === EN.serveQueueNextTurn('Antigravity')).disabled, true)
  agyPage.buttons(movedCard).find(one => one.textContent === EN.messageTakeBack).click()
  await agyPage.flush()
  await agyPage.redraw(agyModelOf(agyStore))
  const freedCard = agyPage.cards().find(one => agyPage.inputs(one).length)
  const sendAgain = agyPage.buttons(freedCard).find(one => one.textContent === EN.serveQueueNextTurn('Antigravity'))
  assert.equal(sendAgain.disabled, false)
  agyPage.inputs(freedCard)[0].value = 'Continue'
  sendAgain.click()
  await agyPage.flush()
  assert.notEqual(agyPage.requests.at(-1).body.id, agyFirstId)
})
