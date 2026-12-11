import assert from 'node:assert/strict'
import { spawnIsolated } from './spawn.mjs'
import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { dirname } from 'node:path'
import { attachCodexSession } from '../../../scripts/codex-session-connector.mjs'
import { attachAntigravitySession } from '../../../scripts/antigravity-session-connector.mjs'
import { deliveryText, SURFACE_IDS } from '../../../hooks/messaging.ts'
import { makeWorld } from './world.mjs'
import { block } from './writers.mjs'
import { readStore } from './hub-wire.mjs'
import { pageDom, serve, openBoardView } from './surfaces.mjs'
import { noMachineIds, noSilentPress, seenWithin } from './expect.mjs'
import { PAGE_MS, RECEIPT_SLACK_MS } from './budget.mjs'
import { receiptTrace } from './receipt-trace.mjs'
import { EN } from '../../../hooks/strings-en.ts'
import { pause } from '../../helpers/wait.mjs'

const ownedProxies = new Set()
process.once('exit', () => { for (const child of ownedProxies) if (child.exitCode === null && child.signalCode === null) child.kill() })
const promptParts = prompt => {
  const match = prompt.match(/(?:Start your reply with the line|Reply first with this line alone:) ACK ([0-9a-f]{6})(?:, then carry on[^\n]*)?\n<<<AB-\1\n([\s\S]*)\nAB-\1>>>$/)
  assert.ok(match, prompt)
  return { nonce: match[1], text: match[2], prompt }
}

// A reply that names how many messages this receiver has had, so its card's receipt line
// differs from the one an earlier message left on the same card (the page strips "ACK <nonce>").
const ackReply = (message, actor) => `ACK ${message.nonce} reply ${actor.received.length}`
// The board words the line (hooks/message-status.ts): Read, and the reply as one line after it.
const receiptText = (receipt, s = EN) => s.statusRead(receipt.reply.replace(/\s+/g, ' ').trim())

// The owned transport shapes come from tests/messaging.test.mjs:584 and :735.
// Only these adapters represent native receivers; generic client registration
// alone must never make an unsupported host count as native delivery.
const ownedCodex = async (hub, actor) => {
  let listener, current = { thread: actor.session, status: 'idle', turn: null }
  const transport = {
    listen: one => { listener = one; return () => { listener = null } },
    request: async (method, params) => {
      if (method === 'thread/loaded/list') return { data: [actor.session], nextCursor: null }
      assert.equal(method, 'turn/start')
      assert.equal(params.threadId, actor.session)
      const message = promptParts(params.input[0].text)
      actor.received.push(message)
      const turn = 'owned-' + actor.received.length
      current = { thread: actor.session, status: 'active', turn }
      if (actor.noAck) {
        // A bounded synthetic transport deadline exercises the real adapter's
        // ACK_TIMEOUT error path without waiting its model's 60-second deadline.
        await pause(80)
        throw new Error('ACK_TIMEOUT')
      }
      const finish = () => {
        listener?.({ method: 'item/completed', params: { threadId: actor.session, turnId: turn, item: { type: 'agentMessage', text: ackReply(message, actor) } } })
        current = { thread: actor.session, status: 'idle', turn: null }
        listener?.({ method: 'turn/completed', params: { threadId: actor.session, turn: { id: turn, status: 'completed' } } })
      }
      // The life-cycle page reads Delivered while the stand-in agent is still working.
      if (actor.beforeReply) void actor.beforeReply().then(finish)
      else finish()
      return { turn: { id: turn } }
    },
  }
  const connector = await attachCodexSession({ boardUrl: hub.server.url, transport, thread: actor.session, state: () => current, verifyOwner: one => one === transport, surface: SURFACE_IDS.codexSession, onError: error => actor.errors.push(error.message) })
  return { ...connector, close: async () => { await connector.close(); assert.equal(listener, null) } }
}

const ownedAntigravity = async (hub, actor) => {
  let listener, current = { session: actor.session, status: 'idle', turns: 0, step: -1 }
  const transport = {
    listen: one => { listener = one; return () => { listener = null } },
    write: async value => {
      assert.equal(value.event, 'user')
      const message = promptParts(value.message.content)
      actor.received.push(message)
      const turns = current.turns + 1, step = current.step + 1
      listener({ event: 'step_update', step_update: { conversation_id: actor.session, step_type: 'user_input', state: 'DONE', step_index: step } })
      current = { session: actor.session, status: 'idle', turns, step }
      listener({ event: 'result', result: { conversation_id: actor.session, num_turns: turns, status: 'SUCCESS', response: ackReply(message, actor) } })
    },
  }
  const connector = await attachAntigravitySession({ boardUrl: hub.server.url, transport, session: actor.session, state: () => current, verifyOwner: one => one === transport, surface: SURFACE_IDS.antigravityStream, onError: error => actor.errors.push(error.message) })
  return { ...connector, close: async () => { await connector.close(); assert.equal(listener, null) } }
}

// The proxy launches only inside a makeWorld child, because the production
// connector inherits its parent's environment when it starts the supplied proxy.
const proxyCodex = async (hub, actor) => {
  const log = hub.world.write('proxy-rpc.jsonl', '')
  const mock = new URL('../../helpers/ws-proxy-mock.mjs', import.meta.url).href
  const fake = hub.world.write('mock-proxy.mjs', `import { serveWebSocketProxy } from ${JSON.stringify(mock)}
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid }) + '\\n')
serveWebSocketProxy({ onMessage: (value, emit) => {
  appendFileSync(${JSON.stringify(log)}, JSON.stringify(value) + '\\n')
  if (value.method === 'initialize') emit({ id: value.id, result: {} })
  if (value.method === 'thread/loaded/list') emit({ id: value.id, result: { data: [${JSON.stringify(actor.session)}], nextCursor: null } })
  if (value.method === 'thread/resume') emit({ id: value.id, result: { thread: { id: value.params.threadId } } })
  if (value.method === 'turn/steer') {
    emit({ id: value.id, result: { turnId: 'proxy-turn' } })
    const id = value.params.input[0].text.match(/(?:Start your reply with the line|Reply first with this line alone:) ACK ([0-9a-f]{6})/)[1]
    emit({ method: 'item/completed', params: { threadId: ${JSON.stringify(actor.session)}, turnId: 'proxy-turn', item: { type: 'agentMessage', text: 'ACK ' + id } } })
  }
} })
`)
  const module = new URL('../../../scripts/codex-message-connector.mjs', import.meta.url).href
  const runner = hub.world.write('proxy-owner.mjs', `import { connectCodexProxy } from ${JSON.stringify(module)}
const originalFetch = globalThis.fetch
let hasPolled = false
globalThis.fetch = async (...args) => {
  const response = await originalFetch(...args)
  if (!hasPolled && new URL(args[0]).pathname === '/api/messages/poll' && response.ok) {
    hasPolled = true
    console.log(JSON.stringify({ initialPollComplete: true }))
  }
  return response
}
const connector = await connectCodexProxy(${JSON.stringify({ boardUrl: hub.server.url, executable: fake, thread: actor.session, turn: 'proxy-turn' })})
console.log(JSON.stringify({ id: connector.id, turn: connector.turn }))
process.stdin.once('data', async () => { await connector.close(); process.stdin.destroy() })
`)
  const child = spawnIsolated(process.execPath, [runner], { cwd: hub.world.root, env: hub.world.env, stdio: ['pipe', 'pipe', 'pipe'] })
  ownedProxies.add(child)
  let output = '', errors = '', failure, isClosed = false
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { errors += chunk })
  child.on('error', error => { failure = error })
  const exited = new Promise(done => child.once('close', () => { ownedProxies.delete(child); done() }))
  const stop = async () => {
    if (isClosed) return
    isClosed = true
    clearTimeout(timer)
    if (child.exitCode === null) child.stdin.end('close\n')
    await Promise.race([exited, pause(1000)])
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exited
    child.stdin.destroy()
    const pid = JSON.parse(readFileSync(log, 'utf8').split('\n')[0]).pid
    for (let n = 0; n < 20 && isAlive(pid); n++) await pause(50)
    // The proxy exits on its owned pipe's EOF; a stale log pid is never authority to kill.
    assert.ok(!isAlive(pid), 'Synthetic proxy survived teardown')
    assert.ok(!isAlive(child.pid), 'Synthetic connector survived teardown')
  }
  const timer = setTimeout(() => { child.kill() }, 20000)
  hub.world.cleanups.push(stop)
  await seenWithin(() => {
    if (failure) throw failure
    assert.equal(child.exitCode, null, errors)
    return output
  }, text => {
    const records = text.trim().split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return {} } })
    return records.some(one => one.id) && records.some(one => one.initialPollComplete)
  }, 8000)
  // Queue after the proxy's initial empty poll, so its receipt budget cannot
  // accidentally use the startup poll as an immediate-delivery fast path.
  const binding = output.trim().split('\n').map(JSON.parse).find(one => one.id)
  actor.refresh = () => {
    actor.received = readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse).filter(one => one.method === 'turn/steer').map(one => promptParts(one.params.input[0].text))
  }
  return { ...binding, close: stop }
}

const isAlive = pid => {
  try { process.kill(pid, 0); return true } catch { return false }
}

export const NATIVE_RECEIVERS = {
  codex: { label: 'a Codex', attach: ownedCodex, proxy: proxyCodex },
  antigravity: { label: 'an Antigravity', attach: ownedAntigravity },
}
export const SENDERS = ['page', 'codex', 'antigravity']
export const RECEIVERS = ['claude', 'codex', 'antigravity', 'hermes', 'grok', 'opencode', 'openclaw', 'gemini', 'cursor', 'muse', 'deepseek']
export const GAPS = {
  claude: 235,
  hermes: 233,
  grok: 235,
  opencode: 235,
  openclaw: 235,
  gemini: 235,
  cursor: 235,
  muse: 235,
  deepseek: 235,
}
// A receiver either has a native row or names the gap its fallback stands for, never both or neither.
for (const name of RECEIVERS) assert.ok((name in NATIVE_RECEIVERS) !== (name in GAPS), `${name} must be in exactly one of NATIVE_RECEIVERS and GAPS`)
for (const name of [...Object.keys(NATIVE_RECEIVERS), ...Object.keys(GAPS)]) assert.ok(RECEIVERS.includes(name), `${name} is missing from RECEIVERS`)

const connectorSource = readFileSync(new URL('../../../scripts/message-client.mjs', import.meta.url), 'utf8')
// The interval is `attach`'s `pollMs`, and its shipped value is that argument's default.
const connectorPoll = /setInterval\(\(\) => \{ void poll\(\) \}, pollMs\)/.test(connectorSource) ? connectorSource.match(/\battach: async \(\{[^}\n]*\bpollMs = (\d+)\s*[,}]/) : null
assert.ok(connectorPoll, 'Read the connector poll interval from its shipped source')
export const CONNECTOR_POLL_MS = Number(connectorPoll[1])

export const receiptBudget = async hub => {
  const pagePollMs = (await hub.page()).pollMs
  assert.ok(Number.isFinite(pagePollMs) && pagePollMs > 0, 'Read the page poll interval from its shipped setTimeout')
  const combined = CONNECTOR_POLL_MS + pagePollMs
  assert.ok(combined <= PAGE_MS, `Connector poll ${CONNECTOR_POLL_MS} + page poll ${pagePollMs} exceeds PAGE_MS ${PAGE_MS}`)
  return { pagePollMs, measuredMs: combined + RECEIPT_SLACK_MS }
}

// A hub that stays open until close(): a world, its server and page, and one actor per spec,
// each native one attached. withHub closes it after fn; a suite that shares one hub across
// its tests opens it in before() and closes it in after().
// prepare({ world, messages }) runs once the actors' blocks are written and before the server starts,
// to put more on the board or in the message folder first; callers that pass none see no change.
// #2286: where the time went when a receipt is late, as times after the send. A failed wait gets one line: the
// stored message's status, claim and last update; the receiver's polls and receipt posts, each when it was sent and
// when the board answered; and whether the receiver got this very delivery (by its nonce, never printed). It tells a
// late claim (no poll near the send, or one the board answered late), a late receipt post, and a slow board write
// apart. It reads only clocks and the store, and changes no outcome.
const RECEIPT_CODES = new Set(['ACK_TIMEOUT', 'DELIVERY_UNCERTAIN', 'CONNECTION_EXPIRED', 'RECEIPT_CONFLICT', 'HOST_NOT_CONNECTED', 'SESSION_BUSY', 'INVALID_TURN_RESPONSE', 'CONNECTOR_NOT_CONNECTED', 'MESSAGE_STORE_BUSY'])
export const receiptTimeline = (hub, actor, sent, observed, extra = {}) => {
  let stored
  try { stored = readStore(hub.messages).find(one => one.id === sent.id) } catch {}
  const afterSend = wall => Number.isFinite(wall) && wall > 0 ? wall - sent.sentAt : null
  const sinceSend = performance.now() - sent.started
  const offset = hub.traceStarted === undefined ? 0 : sent.started - hub.traceStarted
  const requests = hub.trace?.snapshot().map(one => ({
    action: one.action, phase: one.phase, status: one.status,
    sent: one.at - Math.round(offset), answered: one.after === undefined ? null : one.after - Math.round(offset),
  })) ?? 'not traced'
  return {
    waitedMs: Math.round(sinceSend),
    observedStatus: observed?.status ?? null,
    observedError: observed?.error ?? null,
    durableStatus: stored?.status ?? null,
    durableError: stored?.error ?? null,
    claimedAfterSendMs: afterSend(stored?.claimed),
    updatedAfterSendMs: afterSend(stored?.updated),
    transportReceived: stored?.nonce ? actor.received.some(one => one.nonce === stored.nonce) : false,
    ...extra,
    errors: actor.errors.map(one => RECEIPT_CODES.has(one) ? one : 'OTHER').slice(-4),
    requests,
  }
}
// The timeline as one line of JSON on the error itself, so a test report does not fold it into [Object].
export const withReceiptTimeline = (error, timeline) => {
  error.receiptDiagnostics = timeline
  if (error instanceof Error) error.message += `\nreceipt timeline (ms after the send): ${JSON.stringify(timeline)}`
  return error
}

export const openHub = async (specs, { prepare, traceReceipt = false } = {}) => {
  const world = makeWorld()
  // Messaging leases and latency use real clocks in both parent and server; with no jump,
  // world.now is the real time too.
  world.env.NODE_OPTIONS = world.env.NODE_OPTIONS.split(' ').filter(one => !one.includes('clock-preload')).join(' ')
  let server
  try {
    const actors = specs.map((spec, index) => ({ ...spec, session: `${String(index + 1).padStart(8, '0')}-2222-4333-8444-555555555555`, block: (0xa1000001 + index).toString(16), title: spec.title ?? `Prepare ${spec.agent} ${index + 1}`, received: [], errors: [] }))
    for (const actor of actors) block(world, { agent: actor.agent, session: actor.block, resume: actor.session, dir: world.root, title: actor.title, updated: new Date().toISOString(), steps: ['- [~] Review synthetic message'] })
    const messages = dirname(world.write('messages/.keep', ''))
    await prepare?.({ world, messages })
    server = await serve.start(world, ['--messages-dir', messages])
    const trace = traceReceipt ? receiptTrace(server.url) : undefined
    const traceStarted = trace === undefined ? undefined : performance.now()
    if (trace) world.cleanups.push(trace.close)
    let dom
    const hub = {
      world, server, actors, messages, trace, traceStarted,
      snapshot: async () => (await server.get('/api/board')).json(),
      page: async () => {
        const model = (await hub.snapshot()).model
        if (!dom) dom = await pageDom((await server.get(new URL(server.url).pathname + new URL(server.url).search)).body, model, async request => {
          const response = await server.post(request.path, request.body)
          return { ok: response.status < 400, json: async () => response.json() }
        })
        else await dom.redraw(model)
        return dom
      },
      card: async actor => {
        const page = await hub.page()
        const findCard = () => page.cards().find(one => one.textContent.includes(actor.title))
        const hasButton = pattern => page.buttons(page.node('board')).some(button => pattern.test(button.textContent.trim()))
        openBoardView(page, 'all')
        if (!findCard() && hasButton(/^\+\d+$/)) openBoardView(page, 'all', /^\+\d+$/)
        if (!findCard() && hasButton(/^Other work\b/)) openBoardView(page, 'all', EN.pgOthers)
        const card = findCard()
        assert.ok(card, 'Missing card: ' + actor.title + '\n' + page.text())
        return card
      },
      draft: async (actor, text) => {
        const card = await hub.card(actor)
        const input = dom.inputs(card)[0]
        assert.ok(input, 'No message box on ' + card.textContent)
        input.value = text
        const button = dom.buttons(card).find(one => one.getAttribute('data-nav') === null && (one.textContent.startsWith('Send') || one.textContent === EN.pgCopyAnswer))
        assert.ok(button, card.textContent)
        // The message box sits in the open row (or the box a question opens): a person opens it first.
        assert.ok(dom.reveal(button), 'The message box is not on screen: ' + card.textContent)
        return { card, button, before: card.textContent }
      },
      click: async draft => {
        draft.button.click()
        await dom.flush()
        return { before: draft.before, after: dom.text(), surface: 'serve', card: draft.card.textContent, button: draft.button.textContent }
      },
      send: async (source, target, text, id = 'AB-synthetic-message') => {
        const started = performance.now()
        // Wall time, to read the store's claim and update times against.
        const sentAt = Date.now()
        if (source === 'page') {
          const draft = await hub.draft(target, text)
          const press = await hub.click(draft)
          await hub.page()
          const after = (await hub.card(target)).textContent
          noSilentPress({ ...press, after })
          const request = dom.requests.at(-1)
          assert.equal(request?.body.type, 'message')
          return { id: request.body.id, text, started, sentAt, from: 'board' }
        }
        assert.ok(source.connector, 'Sender has no native connection')
        assert.ok(target.connector, 'Target has no native connection')
        await source.connector.send({ id, target: target.connector.id, turn: target.connector.turn, text })
        return { id, text, started, sentAt, from: source.agent + ':' + source.session }
      },
      receipt: async (actor, sent, { extraMs = 0 } = {}) => {
        let receipt, card, received
        const budget = await receiptBudget(hub)
        try {
          await seenWithin(async () => {
            const snapshot = await hub.snapshot()
            receipt = snapshot.messaging.messages.find(one => one.id === sent.id)
            actor.refresh?.()
            // The board shows the reply without the nonce its ACK line carries, so the store says which
            // delivery was acknowledged.
            const stored = receipt?.status === 'acknowledged' ? readStore(hub.messages).find(one => one.id === sent.id)?.reply ?? '' : ''
            received = actor.received.find(one => stored === 'ACK ' + one.nonce || stored.startsWith('ACK ' + one.nonce + ' '))
            card = (await hub.card(actor)).textContent
            return card
          }, text => receipt?.status === 'acknowledged' && received && text.includes(receiptText(receipt)), Math.max(1, budget.measuredMs + extraMs - budget.pagePollMs - (performance.now() - sent.started)))
        } catch (error) {
          throw withReceiptTimeline(error, receiptTimeline(hub, actor, sent, receipt, { correlated: Boolean(received) }))
        }
        const elapsed = performance.now() - sent.started + budget.pagePollMs
        assert.ok(elapsed <= budget.measuredMs + extraMs, `${elapsed} ms including the page poll exceeds ${budget.measuredMs + extraMs} ms`)
        assert.ok(received, 'Native transport did not receive this message')
        assert.ok(!JSON.stringify(receipt).includes(received.nonce), 'The board shows the nonce: ' + JSON.stringify(receipt))
        assert.equal(received.text, sent.text)
        // A finished message no longer carries its text, so the sent text stands in for it.
        assert.equal(received.prompt, deliveryText({ ...receipt, text: sent.text, nonce: received.nonce }))
        assert.equal(receipt.from, sent.from)
        assert.equal(receipt.to, actor.agent + ':' + actor.session)
        console.log(`receipt ${actor.agent}: ${Math.round(elapsed)} ms`)
        return { receipt, card, elapsed }
      },
      cleanPage: async (sent) => {
        const text = (await hub.page()).text()
        noMachineIds(text, world)
        if (sent) assert.ok(!text.includes(sent.id), 'The page shows the raw message id ' + sent.id)
      },
      fallback: async (actor, text) => {
        const draft = await hub.draft(actor, text)
        assert.equal(draft.button.textContent, EN.pgCopyAnswer, draft.card.textContent)
        assert.match(draft.card.textContent, /Copy/)
        const before = dom.text()
        // A shared page keeps every earlier copy, so this press must add exactly one.
        const copies = dom.copied.length
        await hub.click(draft)
        assert.equal(dom.copied.length, copies + 1, 'Copy did not reach the clipboard')
        assert.equal(dom.copied.at(-1), text)
        noSilentPress({ surface: 'serve', card: actor.title, button: EN.pgCopyAnswer, before, after: dom.text() })
        noMachineIds((await hub.card(actor)).textContent, world)
      },
    }
    for (const actor of actors) {
      const native = NATIVE_RECEIVERS[actor.agent]
      if (native && actor.connect !== false) {
        actor.connector = await (actor.mode === 'proxy' ? native.proxy : native.attach)(hub, actor)
        world.cleanups.push(() => actor.connector.close())
      }
    }
    hub.close = () => world.close()
    return hub
  } catch (error) {
    await world.close()
    throw error
  }
}

export const withHub = async (specs, fn, options) => {
  const hub = await openHub(specs, options)
  try {
    await fn(hub)
  } finally {
    await hub.close()
  }
}
