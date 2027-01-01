import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

// The page modules use extensionless imports; resolve only those to their .ts files.
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
    return next(`${specifier}.ts`, context)
  }
} })

const { parseProgress } = await import('../hooks/parse.ts')
const { buildView } = await import('../hooks/view.ts')
const { cardSendKey, sendKey, serveAction, serveModel, servePage } = await import('../hooks/serve.ts')
const { boardItems } = await import('../hooks/board.ts')
const { MAILBOX_LEASE_MS, SURFACE_IDS, claimMessages, dismissMessage, messageReceipt, pruneMessages, queueMessage } = await import('../hooks/messaging.ts')
const { enrollMailbox, takeMailboxMessage } = await import('../hooks/hook-messages.ts')
const { EN } = await import('../hooks/strings-en.ts')
const { pageDom } = await import('./e2e/lib/surfaces.mjs')

// #1579: a Claude session ends its turn on a question. On its card the person opens Write your own and sends a
// message; the board delivers it and Claude takes it in a turn of its own. The question stays open (#1334).
const now = Date.now()
const connection = { id: 'c1', agent: 'claude', session: 'claude-session', surface: SURFACE_IDS.claude, turn: 'session', scope: 'session', expires: now + 120_000 }
const file = state => `## Synthetic\n<!-- auto session=abcdef01 agent=claude resume=claude-session state=${state} updated=${new Date(now).toISOString()} -->\n### Synthetic port\n- [?] Port 3000 or 8080?\n<!-- /auto session=abcdef01 -->\n`
const group = { now, repoOf: () => null, versions: { board: 'synthetic', package: null }, unreadable: [] }
const modelOf = (messages, state = 'waiting') => serveModel(buildView(parseProgress(file(state)), [], null, now, 0, {}, EN), [], EN, new Set(), false, { connections: [connection], messages }, false, group)
const shown = (page, node) => {
  for (let one = node; one; one = one.parentNode) if (one.hidden === true || one.inert === true && one !== node) return false
  return true
}
const visibleLabels = page => page.cards().flatMap(card => page.buttons(card)).filter(one => shown(page, one)).map(one => one.textContent)

const sendOwnMessage = async () => {
  const model = modelOf([])
  assert.equal(model.asks.length, 1)
  assert.deepEqual(model.asks[0].answers.slice(0, 2), ['Port 3000', '8080'])
  const page = await pageDom(servePage(EN, 'synthetic'), model, async () => ({ ok: true, json: async () => ({ ok: true }) }))
  page.cards().flatMap(card => page.buttons(card)).find(one => one.textContent === EN.pgWriteOwn).click()
  page.inputs(page.cards()[0])[0].value = 'Message C'
  page.buttons(page.cards()[0]).find(one => one.textContent === EN.serveSend('Claude')).click()
  await page.flush()
  assert.equal(page.requests.length, 1)
  assert.equal(page.requests[0].body.type, 'message')
  const id = page.requests[0].body.id
  const sent = queueMessage({ messages: [] }, { id, target: connection.id, turn: connection.turn, text: 'Message C', answers: model.asks[0].questionId }, 'board', connection, now).state
  const claimed = claimMessages(sent, connection, now + 1, 'abcdef').state
  const accepted = messageReceipt(claimed, connection, { id, nonce: 'abcdef', status: 'accepted' }, now + 2)
  const acknowledged = messageReceipt(accepted, connection, { id, nonce: 'abcdef', status: 'acknowledged', reply: 'ACK abcdef' }, now + 3)
  return { page, accepted, acknowledged }
}

test('#1579 after a message from the card has been taken and the question is still open, the card offers its answers again', async () => {
  const { page, acknowledged } = await sendOwnMessage()
  const after = modelOf(acknowledged.messages)
  // The board counts the question as waiting again: the message is no longer on its way.
  assert.deepEqual(after.view.needs.handled, [])
  await page.redraw(after)
  const labels = visibleLabels(page)
  assert.ok(labels.includes('Port 3000') && labels.includes('8080'), labels.join(' | '))
  // Already answered, hide is not put forward while the board itself says the question waits for the person.
  const receiptHide = page.cards().flatMap(card => page.buttons(card)).filter(one => one.textContent === EN.answeredHide && shown(page, one) && one.parentNode?.parentNode?.className === 'receipt-box')
  assert.deepEqual(receiptHide, [])
})

test('#1579 while the message from the card is being taken, the page says why the question left the Needs you count', async () => {
  const { page, accepted, acknowledged } = await sendOwnMessage()
  const during = modelOf(accepted.messages, 'working')
  await page.redraw(during)
  // The working turn does not hide the question: the view still holds it. It leaves the count because the board
  // counts a message bound to it as an answer on its way (#1296), as --status and the terminal board do.
  assert.equal(during.view.needs.n, 1)
  assert.deepEqual(during.view.needs.handled, [during.asks[0].key])
  // The Needs you heading says why it reads 0, in the words the status line uses for the same count.
  const flag = page.text()
  assert.ok(flag.includes(EN.boardQueuedCount(1)), flag)
  // Once the message has been taken, nothing is on its way and the words go.
  await page.redraw(modelOf(acknowledged.messages))
  assert.ok(!page.text().includes(EN.boardQueuedCount(1)), page.text())
})

test('#1579 a picked answer whose receipt is acknowledged stays answered while the session works on it', async () => {
  const model = modelOf([])
  assert.equal(model.asks.length, 1)
  const page = await pageDom(servePage(EN, 'synthetic'), model, async () => ({ ok: true, json: async () => ({ ok: true }) }))
  page.cards().flatMap(card => page.buttons(card)).find(one => one.textContent === 'Port 3000').click()
  page.cards().flatMap(card => page.buttons(card)).find(one => one.textContent === '↑').click()
  await page.flush()
  assert.equal(page.requests.length, 1)
  assert.equal(page.requests[0].body.text, 'Port 3000')
  const id = page.requests[0].body.id
  const sent = queueMessage({ messages: [] }, { id, target: connection.id, turn: connection.turn, text: 'Port 3000', answers: model.asks[0].questionId }, 'board', connection, now).state
  const claimed = claimMessages(sent, connection, now + 1, 'abcdef').state
  const accepted = messageReceipt(claimed, connection, { id, nonce: 'abcdef', status: 'accepted' }, now + 2)
  const acknowledged = messageReceipt(accepted, connection, { id, nonce: 'abcdef', status: 'acknowledged', reply: 'ACK abcdef' }, now + 3)
  // The session is still working on the answer it took: the question is open, but the message is no longer on its way.
  const after = modelOf(acknowledged.messages, 'working')
  assert.deepEqual(after.view.needs.handled, [])
  await page.redraw(after)
  // The card does not offer the answers again: the person already picked one and the agent is working on it.
  const labels = visibleLabels(page)
  assert.ok(!labels.includes('Port 3000') && !labels.includes('8080'), labels.join(' | '))
  // Already answered, hide is put forward in the receipt box, as on the merge base.
  const receiptHide = page.cards().flatMap(card => page.buttons(card)).filter(one => one.textContent === EN.answeredHide && shown(page, one) && one.parentNode?.parentNode?.className === 'receipt-box')
  assert.equal(receiptHide.length, 1)
})

test('#1579 a message whose POST replies never arrive still offers its answers again once its receipt is acknowledged', async () => {
  const model = modelOf([])
  assert.equal(model.asks.length, 1)
  // The board stores the message, but no answer of any try reaches the page.
  let store = { messages: [] }
  const post = request => {
    const { id, text, connection: target, turn } = request.body
    store = queueMessage(store, { id, target, turn, text }, 'board', connection, now).state
    const held = new Promise(() => {})
    held.isHeld = true
    return held
  }
  const page = await pageDom(servePage(EN, 'synthetic'), model, post)
  page.cards().flatMap(card => page.buttons(card)).find(one => one.textContent === EN.pgWriteOwn).click()
  page.inputs(page.cards()[0])[0].value = 'Message C'
  page.buttons(page.cards()[0]).find(one => one.textContent === EN.serveSend('Claude')).click()
  await page.flush()
  assert.equal(page.requests.length, 1)
  const id = page.requests[0].body.id
  const claimed = claimMessages(store, connection, now + 1, 'abcdef').state
  const accepted = messageReceipt(claimed, connection, { id, nonce: 'abcdef', status: 'accepted' }, now + 2)
  const acknowledged = messageReceipt(accepted, connection, { id, nonce: 'abcdef', status: 'acknowledged', reply: 'ACK abcdef' }, now + 3)
  // The board's read brings the stored message: its receipt replaces Sending.
  await page.redraw(modelOf(accepted.messages))
  // 30 s with no POST answer: 15 tries, all under the first press's id. The board has the message and its read
  // answered, so the page neither says it cannot reach the board nor goes offline.
  for (let i = 0; i < 15; i++) await page.runTimers('retrySend')
  assert.equal(page.requests.length, 15)
  assert.equal(new Set(page.requests.map(one => one.body.id)).size, 1)
  assert.ok(!page.text().includes(EN.statusUnreachable), page.text())
  // The receipt is acknowledged and the question is still open: the card offers its answers again.
  const after = modelOf(acknowledged.messages)
  assert.deepEqual(after.view.needs.handled, [])
  await page.redraw(after)
  const labels = visibleLabels(page)
  assert.ok(labels.includes('Port 3000') && labels.includes('8080'), labels.join(' | '))
  const receiptHide = page.cards().flatMap(card => page.buttons(card)).filter(one => one.textContent === EN.answeredHide && shown(page, one) && one.parentNode?.parentNode?.className === 'receipt-box')
  assert.deepEqual(receiptHide, [])
})

// #2265 (owner, 2026-12-05: "a stuck card can be sent to the stuck agent's own session"): a task with a blocked step
// stands under Needs you instead of in its list, so its card takes the next instruction as the task's row does.
const STUCK = '- [!] Install the tool — no access'
const taskFile = (steps, state = 'waiting', agent = 'claude', resume = `${agent}-session`, title = 'Synthetic install') => `## Synthetic\n<!-- auto session=abcdef01 agent=${agent} resume=${resume} state=${state} updated=${new Date(now).toISOString()} -->\n### ${title}\n${steps}\n<!-- /auto session=abcdef01 -->\n`
const taskModel = (steps, { messages = [], connections = [connection], mailboxes, isLan = false, allowsResume = false, state, agent, resume, title, sending = [] } = {}) =>
  serveModel(buildView(parseProgress(taskFile(steps, state, agent, resume, title)), [], null, now, 0, {}, EN), [], EN, new Set(sending), isLan, { connections, messages, mailboxes }, allowsResume, group)
const answering = answer => async () => ({ ok: answer.ok === true, status: answer.ok === true ? 200 : 409, json: async () => answer })
const openStuck = async (model, answer = { ok: true }) => {
  const page = await pageDom(servePage(EN, 'synthetic'), model, answering(answer))
  assert.equal(page.cards().length, 1)
  return page
}
const sendButton = (page, card, name = 'Claude') => page.buttons(card).find(one => one.textContent === EN.serveSend(name))
const timesIn = (text, part) => text.split(part).length - 1
// The message a press on the page stored, as the board keeps it.
const storedMessage = (id, text, status = 'queued') => {
  const sent = queueMessage({ messages: [] }, { id, target: connection.id, turn: connection.turn, text }, 'board', connection, now).state
  if (status === 'queued') return sent.messages
  const accepted = messageReceipt(claimMessages(sent, connection, now + 1, 'abcdef').state, connection, { id, nonce: 'abcdef', status: 'accepted' }, now + 2)
  return status === 'accepted' ? accepted.messages : messageReceipt(accepted, connection, { id, nonce: 'abcdef', status: 'acknowledged', reply: 'ACK abcdef' }, now + 3).messages
}

test('a stuck card of a connected session has one message box and the line that says how a message arrives (#2265)', async () => {
  const model = taskModel(STUCK), page = await openStuck(model), card = page.cards()[0]
  assert.deepEqual(model.view.needs.cards.map(one => one.kind), ['stuck'])
  assert.equal(page.inputs(card).length, 1)
  assert.equal(page.inputs(card)[0].placeholder, EN.serveMessagePlaceholder('Claude Code'))
  assert.equal(page.buttons(card).filter(one => one.textContent === EN.serveSend('Claude')).length, 1)
  assert.equal(sendButton(page, card).disabled, false)
  const row = model.groups[0].rows[0]
  assert.notEqual(row.lineText, '')
  assert.equal(timesIn(card.readText, row.lineText), 1)
  assert.ok(card.readText.includes('no access'))
})

test('a message written on a stuck card goes to the session of its own row (#2265)', async () => {
  const model = taskModel(STUCK), row = model.groups[0].rows[0], page = await openStuck(model)
  page.inputs(page.cards()[0])[0].value = 'Use the copy in the tools folder'
  sendButton(page, page.cards()[0]).click()
  await page.flush()
  assert.equal(page.requests.length, 1)
  const { id, ...body } = page.requests[0].body
  assert.match(id, /\S/)
  assert.equal(page.requests[0].path, '/api/act')
  assert.deepEqual(body, { key: row.key, type: 'message', text: 'Use the copy in the tools folder', session: 'claude-session', asked: '', fp: row.fp, connection: 'c1', turn: 'session' })
  assert.equal(page.inputs(page.cards()[0])[0].value, '')
})

test('a refused message from a stuck card stays in its box (#2265)', async () => {
  const model = taskModel(STUCK), page = await openStuck(model, { ok: false, note: 'Synthetic refusal' })
  page.inputs(page.cards()[0])[0].value = 'Synthetic words'
  sendButton(page, page.cards()[0]).click()
  await page.flush()
  const card = page.cards()[0]
  assert.ok(card.readText.includes('Synthetic refusal'), card.readText)
  assert.equal(page.inputs(card)[0].value, 'Synthetic words')
  assert.deepEqual(model.view.needs.handled, [])
})

test('after a send a stuck card keeps its box with Send off and shows the status once (#2265)', async () => {
  const page = await openStuck(taskModel(STUCK))
  page.inputs(page.cards()[0])[0].value = 'Synthetic words'
  sendButton(page, page.cards()[0]).click()
  await page.flush()
  const id = page.requests[0].body.id
  const during = taskModel(STUCK, { messages: storedMessage(id, 'Synthetic words') })
  assert.deepEqual(during.view.needs.handled, [during.view.needs.cards[0].key])
  await page.redraw(during)
  const card = page.cards().find(one => page.inputs(one).length > 0)
  assert.equal(page.inputs(card).length, 1)
  assert.equal(sendButton(page, card).disabled, true)
  assert.equal(timesIn(card.readText, EN.statusQueued(EN.statusWhenNow)), 1, card.readText)
  assert.equal(page.buttons(card).filter(one => one.textContent === EN.messageTakeBack).length, 1)
  // Once the session has taken the message and is still stuck, the next one can be sent.
  const after = taskModel(STUCK, { messages: storedMessage(id, 'Synthetic words', 'acknowledged') })
  assert.deepEqual(after.view.needs.handled, [])
  await page.redraw(after)
  assert.equal(sendButton(page, page.cards()[0]).disabled, false)
})

test('a stuck card says why its queued message waits (#2265)', async () => {
  const busy = { ...connection, reason: 'busy' }
  const model = taskModel(STUCK, { messages: storedMessage('SYNTHETIC-1', 'Synthetic words'), connections: [busy] })
  const page = await openStuck(model), text = page.cards()[0].readText
  assert.equal(timesIn(text, EN.serveHoldBusy), 1, text)
})

test('a stuck card of a session the board cannot write to now offers Copy and no Send (#2265)', async () => {
  const model = taskModel(STUCK, { connections: [], state: 'working' }), row = model.groups[0].rows[0]
  const page = await openStuck(model), card = page.cards()[0]
  assert.equal(page.inputs(card).length, 1)
  assert.equal(sendButton(page, card), undefined)
  assert.equal(page.buttons(card).filter(one => one.textContent === EN.pgCopyAnswer).length, 1)
  assert.notEqual(row.info, '')
  assert.equal(timesIn(card.readText, row.info), 1, card.readText)
  // An agent whose row says nothing about it has the same Copy box, also without a line above it.
  const other = await openStuck(taskModel(STUCK, { connections: [], agent: 'gemini' })), buttons = other.buttons(other.cards()[0]).map(one => one.textContent)
  assert.equal(other.inputs(other.cards()[0]).length, 1)
  assert.deepEqual([buttons.includes(EN.pgCopyAnswer), buttons.some(label => label.startsWith(EN.serveSend('')))], [true, false])
  // On a board that may resume conversations by itself, such an agent's row has no box, and neither has its card.
  const resuming = await openStuck(taskModel(STUCK, { connections: [], agent: 'gemini', allowsResume: true }))
  assert.equal(resuming.inputs(resuming.cards()[0]).length, 0)
})

// The board's store while one session takes, answers or refuses the messages that the page and another sender put into it.
const messageStore = (target = connection) => {
  let store = { messages: [] }, at = now
  const step = change => { store = change(store, ++at); return store.messages }
  const receipt = (id, status, nonce, error) => (state, time) => messageReceipt(state, target, { id, nonce, status, ...(status === 'acknowledged' ? { reply: `ACK ${nonce}` } : {}), ...(error === undefined ? {} : { error }) }, time)
  const claim = nonce => step((state, time) => claimMessages(state, target, time, nonce).state)
  const send = (id, text, answers) => step((state, time) => queueMessage(state, { id, target: target.id, turn: target.turn, text, ...(answers === undefined ? {} : { answers }) }, 'board', target, time).state)
  return {
    send,
    messages: () => store.messages,
    // What the board answers a press with once it has stored its message.
    answer: ({ id, text }) => ({ ok: true, note: EN.statusQueued(EN.statusWhenNow), receipt: send(id, text).at(-1) }),
    take: (id, text) => { send(id, text); claim('abcdef'); step(receipt(id, 'accepted', 'abcdef')); return step(receipt(id, 'acknowledged', 'abcdef')) },
    // Claude took it, and its turn ended without the board's ACK.
    leave: (id, text) => { send(id, text); claim('abcdef'); step(receipt(id, 'accepted', 'abcdef')); return step(receipt(id, 'uncertain', 'abcdef', 'ACK_MISSING')) },
    // Its turn ended before it took the message.
    fail: (id, text) => { send(id, text); claim('fedcba'); return step(receipt(id, 'uncertain', 'fedcba', 'TURN_NOT_COMPLETED')) },
    refuse: (id, text, answers) => { send(id, text, answers); claim('fedcba'); return step(receipt(id, 'rejected', 'fedcba')) },
  }
}
const labelled = (page, card, label) => page.buttons(card).filter(one => one.textContent === label)
const sendWords = async (page, card, words, name) => {
  page.inputs(card)[0].value = words
  sendButton(page, card, name).click()
  await page.flush()
  return page.requests.at(-1).body.id
}

test('a stuck card offers Send again only for the message its status is about (#2265)', async () => {
  // The same box in the task's row follows the same rule.
  for (const [steps, state] of [[STUCK, 'waiting'], ['- [~] Install the tool', 'working']]) {
    const store = messageStore(), draw = messages => taskModel(steps, { state, messages })
    const page = await openStuck(draw([])), offers = () => [EN.serveRetry, EN.serveCopyMessage].map(label => labelled(page, page.cards()[0], label).length)
    await page.redraw(draw(store.take(await sendWords(page, page.cards()[0], 'First words'), 'First words')))
    // Another sender's message to the same session is refused: its status shows, and nothing of this page is there to repeat.
    const refused = draw(store.refuse('SYNTHETIC-OTHER', 'Other words'))
    assert.equal(refused.groups[0].rows[0].receipt.id, 'SYNTHETIC-OTHER')
    await page.redraw(refused)
    assert.deepEqual(offers(), [0, 0], steps)
    // The page's own message, refused, is offered again with its words, as a message of its own.
    const id = await sendWords(page, page.cards()[0], 'Third words')
    await page.redraw(draw(store.refuse(id, 'Third words')))
    assert.deepEqual(offers(), [1, 1], steps)
    labelled(page, page.cards()[0], EN.serveCopyMessage)[0].click()
    await page.flush()
    assert.deepEqual(page.copied, ['Third words'], steps)
    labelled(page, page.cards()[0], EN.serveRetry)[0].click()
    await page.flush()
    assert.deepEqual(page.requests.map(one => one.body.text), ['First words', 'Third words', 'Third words'], steps)
    assert.equal(new Set(page.requests.map(one => one.body.id)).size, 3, steps)
  }
})

test('a Take back that comes too late offers no words to send again (#2265)', async () => {
  for (const [steps, state] of [[STUCK, 'waiting'], ['- [~] Install the tool', 'working']]) {
    const store = messageStore(), draw = messages => taskModel(steps, { state, messages })
    // The other sender's message is finished when the press arrives, which the board refuses.
    const page = await pageDom(servePage(EN, 'synthetic'), draw([]), async request => answering(request.path === '/api/messages/dismiss' ? { ok: false, error: 'MESSAGE_FINISHED' } : { ok: true })())
    await page.redraw(draw(store.take(await sendWords(page, page.cards()[0], 'First words'), 'First words')))
    await page.redraw(draw(store.send('SYNTHETIC-OTHER', 'Other words')))
    labelled(page, page.cards()[0], EN.messageTakeBack)[0].click()
    await page.flush()
    assert.deepEqual(page.requests.at(-1), { path: '/api/messages/dismiss', body: { id: 'SYNTHETIC-OTHER' } })
    assert.ok(page.cards()[0].readText.includes(EN.pressFailed), page.cards()[0].readText)
    assert.deepEqual([EN.serveRetry, EN.serveCopyMessage].map(label => labelled(page, page.cards()[0], label).length), [0, 0], steps)
  }
})

test('the same words sent from a stuck card and as an answer stay two messages (#2265)', async () => {
  const store = messageStore(), page = await openStuck(taskModel(STUCK))
  const first = await sendWords(page, page.cards()[0], '8080')
  // The session took the words, is still stuck, and now asks a question too.
  const both = `${STUCK}\n- [?] Port 3000 or 8080?`, asking = taskModel(both, { messages: store.take(first, '8080') })
  await page.redraw(asking)
  const question = () => page.cards().find(card => card.readText.includes('Port 3000 or 8080?')), stuck = () => page.cards().find(card => card !== question())
  labelled(page, question(), '8080')[0].click()
  labelled(page, question(), '↑')[0].click()
  await page.flush()
  const { id, asked, text } = page.requests.at(-1).body
  assert.deepEqual([page.requests.length, asked, text], [2, 'Port 3000 or 8080?', '8080'])
  // The answer is refused: its own card offers it again, and the stuck card, which shows the same status, does not.
  await page.redraw(taskModel(both, { messages: store.refuse(id, '8080', asking.asks[0].questionId) }))
  assert.ok(stuck().readText.includes(EN.statusNotDelivered(EN.statusWhyRefused)), stuck().readText)
  assert.deepEqual([question(), stuck()].map(card => labelled(page, card, EN.serveRetry).length), [1, 0])
})

// A stuck card, and the same box in the task's row.
const BOXES = [[STUCK, 'waiting'], ['- [~] Install the tool', 'working']]
// A POST that the test answers later, or never.
const later = () => {
  let answer
  const held = new Promise(resolve => { answer = value => answering(value)().then(resolve) })
  held.isHeld = true
  return { held, answer }
}

test('an old Send again pressed before the next draw repeats nothing once the card has sent something else (#2265)', async () => {
  for (const [steps, state] of BOXES) for (const isStored of [true, false]) {
    const store = messageStore(), draw = messages => taskModel(steps, { state, messages }), second = later()
    let answer
    const page = await pageDom(servePage(EN, 'synthetic'), draw([]), ({ body }) => {
      if (body.text === 'First words') return answering({ ok: true })()
      answer = () => store.answer(body)
      return isStored ? answering(answer())() : second.held
    })
    const card = () => page.cards()[0]
    const first = await sendWords(page, card(), 'First words')
    await page.redraw(draw(store.refuse(first, 'First words')))
    const [again] = labelled(page, card(), EN.serveRetry), [copyIt] = labelled(page, card(), EN.serveCopyMessage)
    // The first message's buttons are still on the card when they are pressed: the board has answered that the second one is
    // stored but its next drawing is on its way, or the second one is itself still on its way.
    const draws = page.holdBoard(), press = async button => {
      assert.ok(page.buttons(card()).includes(button), `${steps} ${isStored}`)
      button.click()
      await page.flush()
    }
    await sendWords(page, card(), 'Second words')
    await press(again)
    assert.deepEqual(page.requests.map(one => one.body.text), ['First words', 'Second words'], `${steps} ${isStored}`)
    assert.equal(again.hidden, true)
    await press(copyIt)
    assert.deepEqual(page.copied, ['First words'])
    if (!isStored) { second.answer(answer()); await page.flush() }
    // The second message counts as sent: its words have left the box, and the board has it once.
    assert.equal(page.inputs(card())[0].value, '', `${steps} ${isStored}`)
    await draws(draw(store.messages()))
    assert.equal(timesIn(card().readText, EN.statusQueued(EN.statusWhenNow)), 1, card().readText)
  }
})

test('a message that failed is not offered again beside a question the task asks since, and is again once that is answered (#2265)', async () => {
  // The session refused it, or the board did not take it.
  for (const [steps, state] of BOXES) for (const isStored of [true, false]) {
    const store = messageStore(), page = await pageDom(servePage(EN, 'synthetic'), taskModel(steps, { state }), answering({ ok: isStored }))
    page.buttons(page.cards()[0])[0].click()
    const id = await sendWords(page, page.cards()[0], 'Use the mirror'), messages = isStored ? store.refuse(id, 'Use the mirror') : []
    const offers = () => [EN.serveRetry, EN.serveCopyMessage].map(label => labelled(page, page.cards().at(-1), label).length)
    // The stuck card stands under the question's. The board takes no message that names no question while the task asks one.
    await page.redraw(taskModel(`${STUCK}\n- [?] Port 3000 or 8080?`, { messages }))
    assert.deepEqual([page.cards().length, ...offers()], [2, 0, 1], page.cards().at(-1).readText)
    await page.redraw(taskModel(STUCK, { messages }))
    assert.deepEqual([page.cards().length, ...offers()], [1, 1, 1], page.cards()[0].readText)
    labelled(page, page.cards()[0], EN.serveRetry)[0].click()
    await page.flush()
    const { asked, text } = page.requests.at(-1).body
    assert.deepEqual([page.requests.length, asked, text], [2, '', 'Use the mirror'])
  }
})

test('words whose sending fails late are given back, never those sent since (#2265)', async () => {
  // While the window of a Codex conversation is closed, the board may run a reply to it from the task's row. That turn can end on
  // a blocked step, and the conversation can be open again: then words go to it as a message, from the stuck card.
  const id = '0f3b1c2d-1111-4222-8333-444455556666'
  const codex = { id: 'c2', agent: 'codex', session: id, surface: SURFACE_IDS.codexDaemon, turn: 'session', scope: 'session', expires: now + 120_000 }
  const drawn = (isOpen, more = {}) => taskModel(isOpen ? STUCK : '- [~] Install the tool', { agent: 'codex', resume: `${id} dir=C%3A%5Csynthetic`, state: isOpen ? 'waiting' : 'ended', connections: isOpen ? [codex] : [], allowsResume: true, ...more })
  const closed = drawn(false), connected = drawn(true), [{ key }] = closed.stopped, sending = [sendKey({ agent: 'codex', session: 'abcdef01' }), cardSendKey(key)]
  assert.deepEqual([closed.stopped, connected.groups[0].rows].map(rows => rows.map(one => [one.key, one.send])), [[[key, 'send']], [[key, 'connected']]])
  const failed = press => [{ at: 2, note: 'Synthetic failure', ok: false, key, press }]
  const started = { ok: true, note: EN.serveQueued('Codex · Synthetic install') }
  const open = async (model, post) => {
    const page = await pageDom(servePage(EN, 'synthetic'), model, post), card = () => page.cards()[0]
    if (model === closed) page.buttons(card())[0].click()
    await sendWords(page, card(), 'First words', 'Codex')
    assert.deepEqual(page.requests.map(one => [one.body.key, one.body.type, one.body.text]), [[key, model === closed ? 'send' : 'message', 'First words']])
    return { page, card, press: page.requests[0].body.press, offers: () => [EN.serveRetry, EN.serveCopyMessage].map(label => labelled(page, card(), label).length) }
  }
  const copied = async ({ page, card }) => { labelled(page, card(), EN.serveCopyMessage)[0].click(); await page.flush(); return page.copied }
  // The board runs the reply. Until it has ended nothing else goes to the conversation, also when its window is open again.
  // Then it fails: the page gives the words back, or sends them again once.
  for (const isCopied of [true, false]) {
    const alone = await open(closed, answering(started))
    for (const isOpen of [true, false]) {
      await alone.page.redraw(drawn(isOpen, { sending }))
      assert.equal(sendButton(alone.page, alone.card(), 'Codex').disabled, true)
    }
    await alone.page.redraw({ ...closed, replies: failed(alone.press) })
    assert.ok(alone.card().readText.includes('Synthetic failure'), alone.card().readText)
    assert.deepEqual(alone.offers(), [1, 1])
    if (isCopied) assert.deepEqual(await copied(alone), ['First words'])
    else labelled(alone.page, alone.card(), EN.serveRetry)[0].click()
    await alone.page.flush()
    assert.deepEqual(alone.page.requests.map(one => [one.body.type, one.body.text]), Array(isCopied ? 1 : 2).fill(['send', 'First words']))
  }
  // A reply that another page sent: this page has no words of it.
  const other = await open(closed, answering(started))
  await other.page.redraw({ ...closed, replies: failed('press-of-another-page') })
  assert.ok(other.card().readText.includes('Synthetic failure'), other.card().readText)
  assert.deepEqual(other.offers(), [0, 0])
  // The window opens, or closes, while the first words are on their way, so the board refuses them. The page hears of it only
  // after other words went: from the stuck card as a message, or from the row as a reply that the board runs.
  for (const isOpening of [true, false]) {
    const store = messageStore(codex), first = later()
    const late = await open(isOpening ? closed : connected, ({ body }) => body.text === 'First words' ? first.held : answering(isOpening ? store.answer(body) : started)())
    await late.page.redraw(isOpening ? connected : closed)
    if (!isOpening) late.page.buttons(late.card())[0].click()
    const draws = late.page.holdBoard()
    await sendWords(late.page, late.card(), 'Second words', 'Codex')
    assert.deepEqual(late.page.requests.map(one => [one.body.type, one.body.text]), isOpening ? [['send', 'First words'], ['message', 'Second words']] : [['message', 'First words'], ['send', 'Second words']])
    first.answer({ ok: false, note: EN.boardLineChanged })
    await late.page.flush()
    await draws(isOpening ? drawn(true, { messages: store.messages() }) : drawn(false, { sending }))
    assert.ok(late.card().readText.includes(EN.boardLineChanged), late.card().readText)
    assert.deepEqual(late.offers(), [0, 1], String(isOpening))
    assert.deepEqual(await copied(late), ['First words'])
  }
})

// What the board does with a press of the page, asked of the line as the board has it at that moment.
const onBoard = (body, steps, { state, agent, resume, title, connections = [connection], allowsResume = false } = {}) =>
  serveAction(boardItems(buildView(parseProgress(taskFile(steps, state, agent, resume, title)), [], null, now, 0, {}, EN), []), body, EN, false, connections, true, allowsResume)

test('Send again under a refused message goes by the line as the card draws it now (#2501)', async () => {
  for (const [steps, state, moved] of [[STUCK, 'waiting', `- [x] Find the tool\n${STUCK}`], ['- [~] Install the tool', 'working', '- [x] Install the tool\n- [~] Run the tool']]) {
    const store = messageStore(), page = await pageDom(servePage(EN, 'synthetic'), taskModel(steps, { state }), answering({ ok: true }))
    page.buttons(page.cards()[0])[0].click()
    const id = await sendWords(page, page.cards()[0], 'Use the mirror')
    // The session refuses it, and the task goes on before the person presses Send again.
    await page.redraw(taskModel(moved, { state, messages: store.refuse(id, 'Use the mirror') }))
    assert.equal(onBoard(page.requests[0].body, moved, { state }).type, 'refuse')
    labelled(page, page.cards()[0], EN.serveRetry)[0].click()
    await page.flush()
    const { body } = page.requests.at(-1)
    assert.deepEqual([page.requests.length, body.text, body.session, body.asked], [2, 'Use the mirror', 'claude-session', ''], steps)
    assert.deepEqual([onBoard(body, moved, { state })].map(one => [one.type, one.text]), [['message', 'Use the mirror']], steps)
  }
})

test('Send again under a refused message goes to the connection the card has now (#2501)', async () => {
  // The session registered again, under another id.
  const again = { ...connection, id: 'c3' }, store = messageStore(), page = await openStuck(taskModel(STUCK))
  const id = await sendWords(page, page.cards()[0], 'Use the mirror')
  await page.redraw(taskModel(STUCK, { messages: store.refuse(id, 'Use the mirror'), connections: [again] }))
  labelled(page, page.cards()[0], EN.serveRetry)[0].click()
  await page.flush()
  assert.deepEqual(page.requests.map(one => [one.body.text, one.body.connection]), [['Use the mirror', 'c1'], ['Use the mirror', 'c3']])
  assert.deepEqual(page.requests.map(one => onBoard(one.body, STUCK, { connections: [again] }).type), ['refuse', 'message'])
})

test('Send again goes by the first press unless the session refused the message (#2501, guard)', async () => {
  const moved = `- [x] Find the tool\n${STUCK}`
  const press = async (page, messages) => {
    await page.redraw(taskModel(moved, { messages }))
    const before = page.requests.length
    labelled(page, page.cards()[0], EN.serveRetry)[0].click()
    await page.flush()
    assert.equal(page.requests.length, before + 1)
    assert.equal(onBoard(page.requests.at(-1).body, moved).type, 'refuse')
  }
  // The board refused the words, so the message has no receipt.
  const refused = await openStuck(taskModel(STUCK), { ok: false, note: 'Synthetic refusal' })
  await sendWords(refused, refused.cards()[0], 'Use the mirror')
  await press(refused, [])
  // Claude took them, and its turn ended without an ACK.
  const left = await openStuck(taskModel(STUCK))
  await press(left, messageStore().leave(await sendWords(left, left.cards()[0], 'Use the mirror'), 'Use the mirror'))
  // No answer in two seconds, so the page tried twice. One try went in and was answered; the refusal of the other comes later.
  const store = messageStore(), tries = [later(), later(), later()]
  const page = await pageDom(servePage(EN, 'synthetic'), taskModel(STUCK), () => tries[page.requests.length - 1].held)
  const id = await sendWords(page, page.cards()[0], 'Use the mirror')
  await page.runTimers('retrySend')
  assert.deepEqual(page.requests.map(one => one.body.id), [id, id])
  const messages = store.take(id, 'Use the mirror')
  await page.redraw(taskModel(moved, { messages }))
  assert.ok(page.cards()[0].readText.includes(EN.statusRead('')), page.cards()[0].readText)
  tries[0].answer({ ok: false, note: 'Synthetic refusal' })
  await page.flush()
  await press(page, messages)
})

test('Send again of an answer to a question goes by the first press, whatever the question is by now (#2501, guard)', async () => {
  const asks = '- [?] Should I proceed?', native = `${asks}\n<!-- native=claude options=["Wait","Cancel"] -->`, again = { ...connection, id: 'c3' }
  const cases = [
    [asks, 'Deploy to production', [connection]], [asks, undefined, [again]], [native, undefined, [again]],
    [`${asks}\n<!-- options=["Wait","Cancel"] -->`, undefined, [connection]],
  ]
  for (const [now, title, connections] of cases) for (const isPicked of [true, false]) {
    const store = messageStore(), page = await pageDom(servePage(EN, 'synthetic'), taskModel(asks), answering({ ok: true })), card = () => page.cards()[0]
    if (isPicked) { labelled(page, card(), EN.yesAnswer)[0].click(); labelled(page, card(), '↑')[0].click(); await page.flush() }
    else { labelled(page, card(), EN.pgWriteOwn)[0].click(); await sendWords(page, card(), 'Only the first one') }
    const { id, text } = page.requests[0].body
    await page.redraw(taskModel(now, { title, connections, messages: store.refuse(id, text) }))
    labelled(page, card(), EN.serveRetry)[0].click()
    await page.flush()
    const [first, second, ...more] = page.requests.map(one => one.body)
    assert.deepEqual(more, [])
    assert.deepEqual([second.text, second.fp, second.connection, second.asked], [text, first.fp, first.connection, first.asked])
    assert.equal(onBoard(second, now, { title, connections }).type, 'refuse', `${now} ${title} ${isPicked}`)
  }
})

test('Send again does not send old words to another task of the session (#2501, guard)', async () => {
  // Another name; other steps under the same name, as Codex keeps the name of its plan; a first task with no steps to know it by;
  // other steps that both cards fold into the same line; one step of a name that the first had twice; other words in a JSON step or a note.
  const staging = '- [x] Build for staging\n- [!] Deploy to staging', production = '- [x] Build for production\n- [!] Deploy to production', state = 'working'
  const twice = '- [x] Check replica\n- [x] Check replica\n- [!] Wait for approval', once = '- [x] Check replica\n- [!] Wait for approval\n- [ ] Deploy to production'
  const json = name => `- [x] {"meta":"build — ready","text":"Deploy ${name}"}\n- [!] Wait for approval`
  const long = name => `${Array.from({ length: 6 }, (_, at) => `- [x] Check ${at + 1} of ${name}`).join('\n')}\n- [!] Wait for approval`
  for (const [title, before, after] of [['Deploy to production', STUCK, STUCK], ['Deploy', staging, production], ['Deploy', '', production], ['Deploy', long('staging'), `${long('production')}\n- [ ] Verify production`], ['Deploy', twice, once], ['Deploy', json('staging'), json('production')], ['Deploy', '- [!] Deploy — staging', '- [!] Deploy — production']]) for (const end of title === 'Deploy' ? ['fail'] : ['refuse', 'fail']) {
    const store = messageStore(), page = await pageDom(servePage(EN, 'synthetic'), taskModel(before, { title: 'Deploy', state }), answering({ ok: true }))
    if (before === '') page.buttons(page.cards()[0])[0].click()
    const id = await sendWords(page, page.cards()[0], 'Go ahead')
    await page.redraw(taskModel(after, { title, state, messages: store[end](id, 'Go ahead') }))
    labelled(page, page.cards()[0], EN.serveRetry)[0].click()
    await page.flush()
    assert.deepEqual(page.requests.map(one => [one.body.text, onBoard(one.body, after, { title, state }).type]), Array(2).fill(['Go ahead', 'refuse']), `${title} ${before} ${end}`)
  }
})

test('after a background run of Codex that failed, Send again brings the words to the row as that run left it (#2501)', async () => {
  const id = '0f3b1c2d-1111-4222-8333-444455556666', nonce = 'abcdef'
  const closed = { id: 'c4', agent: 'codex', session: id, surface: SURFACE_IDS.codexCli, turn: 'session', scope: 'session', expires: now + 120_000 }
  const as = (state, messages = []) => ({ agent: 'codex', resume: `${id} dir=C%3A%5Csynthetic`, state, connections: [closed], messages })
  const long = Array.from({ length: 6 }, (_, at) => `- [x] Check ${at + 1} of staging`).join('\n') + `\n${STUCK}`
  for (const steps of [STUCK, long]) {
    const page = await pageDom(servePage(EN, 'synthetic'), taskModel(steps, as('ended')), answering({ ok: true }))
    page.buttons(page.cards()[0])[0].click()
    const first = await sendWords(page, page.cards()[0], 'Use the mirror', 'Codex')
    // The run fails, and its hooks leave the row waiting.
    const sent = queueMessage({ messages: [] }, { id: first, target: closed.id, turn: closed.turn, text: 'Use the mirror' }, 'board', closed, now).state
    const failed = messageReceipt(claimMessages(sent, closed, now + 1, nonce).state, closed, { id: first, nonce, status: 'uncertain', error: 'TURN_NOT_COMPLETED' }, now + 2)
    await page.redraw(taskModel(steps, as('waiting', failed.messages)))
    assert.ok(page.cards()[0].readText.includes(EN.statusUnsure(EN.statusWhyTurnStopped)), page.cards()[0].readText)
    labelled(page, page.cards()[0], EN.serveRetry)[0].click()
    await page.flush()
    const { body } = page.requests.at(-1)
    assert.deepEqual([page.requests.length, body.text, body.session, body.id === first], [2, 'Use the mirror', id, false])
    assert.equal(onBoard(page.requests[0].body, steps, as('waiting')).type, 'refuse')
    assert.equal(onBoard(body, steps, as('waiting')).type, 'message')
    // A step that the card folds away can still change while the press is on its way.
    if (steps === long) assert.equal(onBoard(body, steps.replace('Check 2 of staging', 'Check 2 of production'), as('waiting')).type, 'refuse')
    // The failed one holds nothing back.
    const next = queueMessage(failed, { id: body.id, target: closed.id, turn: closed.turn, text: body.text }, 'board', closed, now + 5)
    assert.equal(next.message.status, 'queued')
  }
})

test('Send again never turns a message into a reply that the board runs, nor the other way round (#2501, guard)', async () => {
  const id = '0f3b1c2d-1111-4222-8333-444455556666'
  const codex = { id: 'c2', agent: 'codex', session: id, surface: SURFACE_IDS.codexDaemon, turn: 'session', scope: 'session', expires: now + 120_000 }
  const drawn = isOpen => taskModel(isOpen ? STUCK : '- [~] Install the tool', { agent: 'codex', resume: `${id} dir=C%3A%5Csynthetic`, state: isOpen ? 'waiting' : 'ended', connections: isOpen ? [codex] : [], allowsResume: true })
  for (const isOpening of [true, false]) {
    const page = await pageDom(servePage(EN, 'synthetic'), drawn(!isOpening), answering({ ok: false, note: 'Synthetic refusal' }))
    const card = () => page.cards()[0], openRow = isOpen => { if (!isOpen) page.buttons(card())[0].click() }
    openRow(!isOpening)
    await sendWords(page, card(), 'First words', 'Codex')
    await page.redraw(drawn(isOpening))
    openRow(isOpening)
    labelled(page, card(), EN.serveRetry)[0].click()
    await page.flush()
    const types = page.requests.map(one => one.body.type)
    assert.deepEqual(types, isOpening ? ['send', 'send'] : ['message', 'message'])
  }
})

test('words typed for a task stay in its box when it becomes a stuck card and when it is a row again (#2265)', async () => {
  const working = taskModel('- [~] Install the tool', { state: 'working' })
  const page = await pageDom(servePage(EN, 'synthetic'), working, answering({ ok: true }))
  const box = () => { const all = page.cards().flatMap(card => page.inputs(card)); assert.equal(all.length, 1); return all[0] }
  const type = text => { box().value = text; box().events.input() }
  type('Half typed')
  await page.redraw(taskModel(STUCK))
  assert.equal(box().value, 'Half typed')
  type('Half typed on the card')
  await page.redraw(working)
  assert.equal(box().value, 'Half typed on the card')
})

test('a task row keeps the same message box and the same request (#2265, guard)', async () => {
  const model = taskModel('- [~] Install the tool', { state: 'working' }), row = model.groups[0].rows[0]
  const page = await pageDom(servePage(EN, 'synthetic'), model, answering({ ok: true })), card = page.cards()[0]
  assert.equal(page.inputs(card).length, 1)
  assert.equal(timesIn(card.readText, row.lineText), 1)
  page.inputs(card)[0].value = 'Synthetic words'
  sendButton(page, card).click()
  await page.flush()
  const { id, ...body } = page.requests[0].body
  assert.deepEqual(body, { key: row.key, type: 'message', text: 'Synthetic words', session: 'claude-session', asked: '', fp: row.fp, connection: 'c1', turn: 'session' })
})

test('a stuck card of a task that also asks a question has no message box, its question card has it (#2265, guard)', async () => {
  const page = await pageDom(servePage(EN, 'synthetic'), taskModel(`${STUCK}\n- [?] Port 3000 or 8080?`), answering({ ok: true }))
  assert.deepEqual(page.cards().map(card => [card.readText.includes('Port 3000 or 8080?'), page.inputs(card).length]), [[true, 1], [false, 0]])
  const write = page.inputs(page.cards()[0])[0]
  assert.equal(shown(page, write), false)
  page.buttons(page.cards()[0]).find(one => one.textContent === EN.pgWriteOwn).click()
  assert.equal(shown(page, write), true)
})

test('a stuck card ends a held message with Take back or Dismiss, also one its holder lost (#2265, guard)', async () => {
  const press = async (model, label, path) => {
    const page = await openStuck(model), button = page.buttons(page.cards()[0]).filter(one => one.textContent === label)
    assert.equal(button.length, 1, page.cards()[0].readText)
    button[0].click()
    await page.flush()
    assert.deepEqual(page.requests, [{ path, body: { id: 'SYNTHETIC-1' } }])
  }
  for (const [status, label] of [['queued', EN.messageTakeBack], ['accepted', EN.messageDismiss]])
    await press(taskModel(STUCK, { messages: storedMessage('SYNTHETIC-1', 'Synthetic words', status) }), label, '/api/messages/dismiss')
  // Grok took the message at the end of a step and said nothing for the length of its lease.
  const began = now - MAILBOX_LEASE_MS - 10
  const enrolled = enrollMailbox({ messages: [] }, 'grok', 'grok-session', SURFACE_IDS.cli, began, 3_600_000), box = enrolled.mailboxes[0]
  const words = id => ({ id, target: box.id, turn: 'session', text: 'Synthetic words' })
  const taken = takeMailboxMessage(queueMessage(enrolled, words('SYNTHETIC-1'), 'board', box, began).state, 'grok', 'grok-session', SURFACE_IDS.cli, began + 1, 3_600_000, 'abcdef', 'a1b2c3d4e5f6')
  assert.equal(taken.message?.id, 'SYNTHETIC-1')
  const lost = pruneMessages(taken.state, now)
  assert.deepEqual([lost.messages[0].status, lost.messages[0].error], ['uncertain', 'HOLDER_LOST'])
  await press(taskModel(STUCK, { messages: lost.messages, connections: [], mailboxes: lost.mailboxes, agent: 'grok' }), EN.messageDismiss, '/api/messages/dismiss')
  assert.throws(() => queueMessage(lost, words('SYNTHETIC-2'), 'board', box, now), /PAIR_BUSY/)
  const next = queueMessage(dismissMessage(lost, 'SYNTHETIC-1', now), words('SYNTHETIC-2'), 'board', box, now).state
  assert.equal(takeMailboxMessage(next, 'grok', 'grok-session', SURFACE_IDS.cli, now + 1, 3_600_000, 'fedcba', 'b1b2c3d4e5f6').message?.id, 'SYNTHETIC-2')
})

test('the network page offers no Send on a stuck card, nor does a hand-kept task with a blocked step (#2265, guard)', async () => {
  const lan = await openStuck(taskModel(STUCK, { isLan: true }))
  assert.equal(sendButton(lan, lan.cards()[0]), undefined)
  const own = serveModel(buildView(parseProgress(`## Synthetic\n### Synthetic own task\n${STUCK}\n`), [], null, now, 0, {}, EN), [], EN, new Set(), false, { connections: [connection], messages: [] }, false, group)
  assert.deepEqual(own.view.needs.cards, [])
  const page = await pageDom(servePage(EN, 'synthetic'), own, answering({ ok: true }))
  assert.deepEqual(page.cards().flatMap(card => page.inputs(card)), [])
})
