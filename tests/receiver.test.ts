import { expect, test } from 'claude-code/testing'

import type { ReceiverState } from '../types'
import { ackLine, addressFileName, addressFolder, addressKey, createReceiver, emptyReceiver, parseAddress } from '../hooks/receiver'
import type { HubAnswer } from '../hooks/receiver'
import { settleBoardAnswer } from '../hooks/digest'
import { applyTaskCreate, emptyMirror, questionToken, waitsOnYou } from '../hooks/mirror'
import { sha256 } from '../hooks/sha256'

const SESSION = '11111111-2222-3333-4444-555555555555'
const NONCE = 'a1b2c3'
const MESSAGE = { id: 'AB-1', nonce: NONCE, prompt: `Agent Board message\n<<<AB-${NONCE}\nhello\nAB-${NONCE}>>>` }

type Sent = { action: string; body: Record<string, unknown> }

// A stand-in for the hub and the engine: the calls it saw, and what the engine answers a submit.
const world = () => {
  const sent: Sent[] = []
  const submitted: unknown[][] = []
  const box = {
    sent, submitted,
    busy: false,
    at: 1000,
    session: SESSION,
    queue: [] as unknown[],
    hasAddress: true,
    answers: new Map<string, HubAnswer | null>(),
    // What the board answers one receipt; undefined leaves it to `answers`.
    says: null as null | ((body: Record<string, unknown>) => HubAnswer | null | undefined),
    kept: undefined as ReceiverState | undefined,
    engine: (): Promise<{ drop?: string }> => Promise.resolve({}),
    onReceipt: null as null | (() => Promise<void>),
    onLoad: null as null | (() => Promise<void>),
  }
  const receiver = () => createReceiver({
    session: async () => box.session,
    address: async () => (box.hasAddress ? { origin: 'http://127.0.0.1:1', token: 't' } : null),
    call: async (_, action, body) => {
      sent.push({ action, body })
      if (action === 'receipt' && box.onReceipt !== null) { const run = box.onReceipt; box.onReceipt = null; await run() }
      const own = action === 'receipt' && box.says !== null ? box.says(body) : undefined
      const answer = own === undefined ? box.answers.get(action) : own
      if (answer === null) throw new Error('unreachable')
      if (answer !== undefined) return answer
      if (action === 'register') return { status: 200, json: { id: `c${sent.length}`, secret: 's', leaseMs: 15000 } }
      if (action === 'poll') return { status: 200, json: { messages: body.receive === true ? box.queue.splice(0, 1) : [], leaseMs: 15000 } }
      return { status: 200, json: { ok: true } }
    },
    isBusy: () => box.busy,
    now: async () => box.at,
    submit: (...args: unknown[]) => { submitted.push(args); return box.engine() },
    load: async () => {
      const { kept } = box
      if (box.onLoad !== null) { const run = box.onLoad; box.onLoad = null; await run() }
      return kept
    },
    save: async state => { box.kept = state },
  })
  return { sent, submitted, get: () => box, receiver }
}
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve() }
const of = (sent: Sent[], action: string): Sent[] => sent.filter(one => one.action === action)
const receipts = (sent: Sent[]): Array<Record<string, unknown>> => of(sent, 'receipt').map(one => one.body)

// #2015: the board's answer to a question names that question once Claude acknowledges it, so only it settles as a
// typed reply does. A plain message, a missing ACK or a stopped turn names none.
test('an acknowledged board answer names the question it answers; a plain message, a missing ACK or a stopped turn does not', async () => {
  const cases: Array<[Record<string, unknown>, string, boolean, string | null]> = [
    [{ ...MESSAGE, answers: 'q1' }, `ACK ${NONCE}\nYou picked blue.`, false, 'q1'],
    [{ ...MESSAGE }, `ACK ${NONCE}\nDone.`, false, null],
    [{ ...MESSAGE, answers: 'q1' }, 'No ack here.', false, null],
    [{ ...MESSAGE, answers: 'q1' }, `ACK ${NONCE}\nYou picked`, true, null],
    [{ ...MESSAGE, answers: '' }, `ACK ${NONCE}\nDone.`, false, null],
    // A reply of only the ACK line still names it: the envelope asks for that reply when the answer was already acted on.
    [{ ...MESSAGE, answers: 'q1' }, `ACK ${NONCE}`, false, 'q1'],
  ]
  for (const [message, answer, isAborted, answers] of cases) {
    const w = world()
    w.get().queue.push(message)
    const r = w.receiver()
    await r.tick()
    await settle()
    expect(await r.turnStarted(MESSAGE.prompt, 't1')).toBe(true)
    expect(await r.turnEnded('t1', answer, isAborted)).toEqual({ isDelivery: true, answers })
  }
})

test('an idle Claude session claims a board message and starts one turn with it', async () => {
  const w = world()
  w.get().queue.push(MESSAGE)
  const r = w.receiver()
  await r.tick()
  const registered = of(w.sent, 'register')[0]?.body
  expect(registered?.agent).toBe('claude')
  expect(registered?.session).toBe(SESSION)
  expect(registered?.scope).toBe('session')
  expect(registered?.turn).toBe('session')
  expect(of(w.sent, 'poll')[0]?.body.receive).toBe(true)
  expect(receipts(w.sent).map(one => one.status)).toEqual(['accepted'])
  expect(w.submitted.length).toBe(1)
  await settle()
  expect(await r.turnStarted(MESSAGE.prompt, 't1')).toBe(true)
  expect((await r.turnEnded('t1', `ACK ${NONCE}\nDone.`, false)).isDelivery).toBe(true)
  expect(receipts(w.sent).at(-1)?.status).toBe('acknowledged')
  await r.tick()
  expect(w.submitted.length).toBe(1)
})

test('a busy session keeps its lease with receive=false and takes the message after its turn', async () => {
  const w = world()
  w.get().queue.push(MESSAGE)
  w.get().busy = true
  const r = w.receiver()
  await r.tick()
  await r.tick()
  expect(of(w.sent, 'poll').map(one => one.body.receive)).toEqual([false, false])
  expect(w.submitted.length).toBe(0)
  w.get().busy = false
  await r.tick()
  expect(w.submitted.length).toBe(1)
})

test('an interrupted Claude delivery is rejected as stopped and not resubmitted', async () => {
  const w = world()
  w.get().queue.push(MESSAGE)
  w.get().engine = async () => ({ drop: 'the session was stopped and nobody has sent input since' })
  const r = w.receiver()
  await r.tick()
  await settle()
  expect(receipts(w.sent).at(-1)).toMatchObject({ id: 'AB-1', status: 'rejected', error: 'STOPPED' })
  await r.tick()
  expect(of(w.sent, 'poll').at(-1)?.body.receive).toBe(false)
  expect(w.submitted.length).toBe(1)
  // The person's own turn lifts the stop.
  expect(await r.turnStarted('carry on', 't2')).toBe(false)
  await r.tick()
  expect(of(w.sent, 'poll').at(-1)?.body.receive).toBe(true)
  expect(w.submitted.length).toBe(1)
})

test('a delivered message is submitted without asUser, inside a claim-time boundary', async () => {
  const w = world()
  w.get().queue.push(MESSAGE)
  await w.receiver().tick()
  // The hub's framed text, as it came, and nothing else: register.tsx passes it as { text } alone.
  expect(w.submitted[0]).toEqual([MESSAGE.prompt])
  expect(String(w.submitted[0]?.[0])).toContain(`<<<AB-${NONCE}`)
  // The boundary comes first: the receipt was on its way before the engine saw the prompt.
  expect(receipts(w.sent)[0]?.status).toBe('accepted')
  const refused = world()
  refused.get().queue.push(MESSAGE)
  refused.get().answers.set('receipt', { status: 400, json: { error: 'MESSAGE_DISMISSED' } })
  await refused.receiver().tick()
  expect(refused.submitted.length).toBe(0)
})

test('an ACK on any reply line acknowledges and nothing else from the reply is kept', async () => {
  expect(ackLine(`ACK ${NONCE}\nsecret answer`, NONCE)).toBe(`ACK ${NONCE}`)
  expect(ackLine(`ACK ${NONCE} on it`, NONCE)).toBe(`ACK ${NONCE} on it`)
  expect(ackLine(`ACK ${NONCE} ${'x'.repeat(300)}`, NONCE)).toBe(`ACK ${NONCE}`)
  expect(ackLine(`Sure.\nACK ${NONCE}`, NONCE)).toBe(`ACK ${NONCE}`)
  expect(ackLine(`ACK ${NONCE}x`, NONCE)).toBe(null)
  expect(ackLine('ACK ffffff', NONCE)).toBe(null)
  expect(ackLine(`ACK ${NONCE}\rmore`, NONCE)).toBe(null)
  const w = world()
  w.get().queue.push(MESSAGE)
  const r = w.receiver()
  await r.tick()
  await settle()
  await r.turnStarted(MESSAGE.prompt, 't1')
  await r.turnEnded('t1', `Done.\nACK ${NONCE}\nThe whole answer, which stays in Claude.`, false)
  expect(receipts(w.sent).at(-1)).toMatchObject({ status: 'acknowledged', reply: `ACK ${NONCE}` })
  expect(JSON.stringify(w.sent)).not.toContain('The whole answer')
  const none = world()
  none.get().queue.push(MESSAGE)
  const silent = none.receiver()
  await silent.tick()
  await settle()
  await silent.turnStarted(MESSAGE.prompt, 't1')
  await silent.turnEnded('t1', 'No ack here.', false)
  expect(receipts(none.sent).at(-1)).toMatchObject({ status: 'uncertain', error: 'ACK_MISSING' })
  expect(JSON.stringify(none.sent)).not.toContain('No ack here')
})

test('the person typing first is not taken for the delivery, and only its own turn acknowledges', async () => {
  const w = world()
  w.get().queue.push(MESSAGE)
  const r = w.receiver()
  await r.tick()
  await settle()
  expect(await r.turnStarted('something the person typed', 't1')).toBe(false)
  expect((await r.turnEnded('t1', `ACK ${NONCE}`, false)).isDelivery).toBe(false)
  expect(receipts(w.sent).map(one => one.status)).toEqual(['accepted'])
  expect(await r.turnStarted(MESSAGE.prompt, 't2')).toBe(true)
  expect((await r.turnEnded('t2', `ACK ${NONCE}`, false)).isDelivery).toBe(true)
  expect(receipts(w.sent).at(-1)?.status).toBe('acknowledged')
})

test('a delivery turn the person stops is uncertain, and a submit that throws is too', async () => {
  const w = world()
  w.get().queue.push(MESSAGE)
  const r = w.receiver()
  await r.tick()
  await settle()
  await r.turnStarted(MESSAGE.prompt, 't1')
  await r.turnEnded('t1', `ACK ${NONCE}`, true)
  expect(receipts(w.sent).at(-1)).toMatchObject({ status: 'uncertain', error: 'TURN_ABORTED' })
  const thrown = world()
  thrown.get().queue.push(MESSAGE)
  thrown.get().engine = async () => { throw new Error('no') }
  await thrown.receiver().tick()
  await settle()
  expect(receipts(thrown.sent).at(-1)).toMatchObject({ status: 'uncertain', error: 'DELIVERY_UNCERTAIN' })
})

test('a prompt handed over with no turn to show for it is uncertain, once, and never sent again', async () => {
  const w = world()
  w.get().queue.push(MESSAGE)
  const r = w.receiver()
  await r.tick()
  await settle()
  w.get().at += 29_000
  await r.tick()
  expect(receipts(w.sent).length).toBe(1)
  w.get().at += 1_000
  await r.tick()
  expect(receipts(w.sent).at(-1)).toMatchObject({ status: 'uncertain', error: 'DELIVERY_UNCERTAIN' })
  await r.tick()
  expect(receipts(w.sent).length).toBe(2)
  expect(w.submitted.length).toBe(1)
})

test('an accepted receipt the hub did not answer is asked again and nothing reaches Claude first', async () => {
  const w = world()
  w.get().queue.push(MESSAGE)
  w.get().answers.set('receipt', { status: 503, json: { error: 'MESSAGE_STORE_BUSY' } })
  const r = w.receiver()
  await r.tick()
  expect(w.submitted.length).toBe(0)
  w.get().answers.set('receipt', null)
  await r.tick()
  expect(w.submitted.length).toBe(0)
  w.get().answers.delete('receipt')
  await r.tick()
  expect(w.submitted.length).toBe(1)
  expect(receipts(w.sent).map(one => one.status)).toEqual(['accepted', 'accepted', 'accepted'])
})

test('a contested receiver registers again with its own credentials, at most every 16 s', async () => {
  const w = world()
  const r = w.receiver()
  await r.tick()
  const first = w.get().kept
  w.get().answers.set('poll', { status: 200, json: { messages: [], leaseMs: 15000, contested: true } })
  await r.tick()
  expect(of(w.sent, 'register').length).toBe(2)
  expect(of(w.sent, 'register').at(-1)?.body.connection).toBe(first?.connection)
  w.get().at += 10_000
  await r.tick()
  expect(of(w.sent, 'register').length).toBe(2)
  w.get().at += 6_000
  await r.tick()
  expect(of(w.sent, 'register').length).toBe(3)
})

test('an ACK in the first step counts when the turn ends on another step', async () => {
  const w = world()
  w.get().queue.push(MESSAGE)
  const r = w.receiver()
  await r.tick()
  await settle()
  await r.turnStarted(MESSAGE.prompt, 't1')
  await r.stepAnswered('someone else', `ACK ${NONCE}`)
  await r.stepAnswered('t1', `ACK ${NONCE}`)
  await r.stepAnswered('t1', `ACK ${NONCE} a later one does not replace it`)
  expect((await r.turnEnded('t1', 'All the tests pass.', false)).isDelivery).toBe(true)
  expect(receipts(w.sent).at(-1)).toMatchObject({ status: 'acknowledged', reply: `ACK ${NONCE}` })
})

test('a board answer acknowledged in an early step names its question when the turn ends on other words', async () => {
  const w = world()
  w.get().queue.push({ ...MESSAGE, answers: 'q1' })
  const r = w.receiver()
  await r.tick()
  await settle()
  await r.turnStarted(MESSAGE.prompt, 't1')
  await r.stepAnswered('t1', `ACK ${NONCE}`)
  expect(await r.turnEnded('t1', 'All the tests pass.', false)).toEqual({ isDelivery: true, answers: 'q1' })
})

test('an ACK in a step does not outweigh an interrupted turn', async () => {
  const w = world()
  w.get().queue.push(MESSAGE)
  const r = w.receiver()
  await r.tick()
  await settle()
  await r.turnStarted(MESSAGE.prompt, 't1')
  await r.stepAnswered('t1', `ACK ${NONCE}`)
  await r.turnEnded('t1', '', true)
  expect(receipts(w.sent).at(-1)).toMatchObject({ status: 'uncertain', error: 'TURN_ABORTED' })
})

test('a session ended during the accepted receipt keeps the message out of the next one', async () => {
  const w = world()
  w.get().queue.push(MESSAGE)
  const r = w.receiver()
  w.get().onReceipt = () => r.end()
  await r.tick()
  await settle()
  expect(w.submitted.length).toBe(0)
})

test('a turn that starts after its delivery was called uncertain still stays out of the board, and its ACK counts', async () => {
  const w = world()
  w.get().queue.push(MESSAGE)
  const r = w.receiver()
  await r.tick()
  await settle()
  w.get().at += 30_000
  await r.tick()
  expect(receipts(w.sent).at(-1)?.error).toBe('DELIVERY_UNCERTAIN')
  expect(await r.turnStarted(MESSAGE.prompt, 't9')).toBe(true)
  expect((await r.turnEnded('t9', `ACK ${NONCE}`, false)).isDelivery).toBe(true)
  expect(receipts(w.sent).at(-1)?.status).toBe('acknowledged')
  expect(await r.turnStarted(MESSAGE.prompt, 't10')).toBe(false)
})

test('a board answer whose turn runs late names its question once acknowledged, and an unacknowledged late turn names none', async () => {
  for (const [answer, answers] of [[`ACK ${NONCE}` + '\nBlue it is.', 'q1'], ['Blue it is.', null]] as const) {
    const w = world()
    w.get().queue.push({ ...MESSAGE, answers: 'q1' })
    const r = w.receiver()
    await r.tick()
    await settle()
    w.get().at += 30_000
    await r.tick()
    expect(receipts(w.sent).at(-1)?.error).toBe('DELIVERY_UNCERTAIN')
    expect(await r.turnStarted(MESSAGE.prompt, 't9')).toBe(true)
    expect(await r.turnEnded('t9', answer, false)).toEqual({ isDelivery: true, answers })
  }
})

// #2015: only the question the board answer names settles: another chat question and a native one keep waiting.
test('settling a board answer marks only the named chat question answered, never another or a native one', () => {
  const at = Date.parse('2026-11-29T12:00:00Z')
  let mirror = emptyMirror('synthetic-session', 'demo', at, '/demo')
  mirror = applyTaskCreate(mirror, { subject: 'Blue or green?', metadata: { waiting: 'you', why: 'Pick one' } }, '1', at + 1)
  mirror = applyTaskCreate(mirror, { subject: 'Paint the door too?', metadata: { waiting: 'you', why: 'Also?' } }, '2', at + 2)
  const native = { ...mirror.tasks[1]!, id: '3', subject: 'Allow the tool?', native: { agent: 'claude', options: [] } }
  mirror = { ...mirror, tasks: [...mirror.tasks, native] }
  const [blue, door] = mirror.tasks
  expect(mirror.tasks.map(one => waitsOnYou(mirror, one))).toEqual([true, true, true])
  const settled = settleBoardAnswer(mirror, task => questionToken(task) === questionToken(blue!))
  expect(settled.tasks.map(one => waitsOnYou(settled, one))).toEqual([false, true, true])
  const all = settleBoardAnswer(mirror, () => true)
  expect(all.tasks.map(one => waitsOnYou(all, one))).toEqual([false, false, true])
  expect(settleBoardAnswer(mirror, () => false)).toBe(mirror)
  expect(questionToken(door!)).not.toBe(questionToken(blue!))
})

test('a reload presents its own connection, so it does not contest itself', async () => {
  const w = world()
  await w.receiver().tick()
  const first = w.get().kept
  expect(first?.connection).not.toBe('')
  // The module's own variables start over; what it kept does not.
  await w.receiver().tick()
  expect(of(w.sent, 'register').length).toBe(2)
  expect(of(w.sent, 'register').at(-1)?.body.connection).toBe(first?.connection)
  expect(of(w.sent, 'register').at(-1)?.body.secret).toBe(first?.secret)
})

test('a page that went away is registered with again, with nothing resent', async () => {
  const w = world()
  w.get().queue.push(MESSAGE)
  const r = w.receiver()
  await r.tick()
  await settle()
  await r.turnStarted(MESSAGE.prompt, 't1')
  await r.turnEnded('t1', `ACK ${NONCE}`, false)
  w.get().answers.set('poll', { status: 400, json: { error: 'CONNECTOR_NOT_CONNECTED' } })
  await r.tick()
  w.get().answers.delete('poll')
  w.get().at += 11_000
  const before = of(w.sent, 'register').length
  await r.tick()
  expect(of(w.sent, 'register').length).toBe(before + 1)
  expect(w.submitted.length).toBe(1)
})

test('no page, no connection: nothing is registered and a page that appears is found', async () => {
  const w = world()
  w.get().hasAddress = false
  const r = w.receiver()
  await r.tick()
  expect(w.sent.length).toBe(0)
  w.get().hasAddress = true
  w.get().at += 11_000
  await r.tick()
  expect(of(w.sent, 'register').length).toBe(1)
})

test('a new session id ends the old address and registers the new one', async () => {
  const w = world()
  const r = w.receiver()
  await r.tick()
  w.get().session = '99999999-2222-3333-4444-555555555555'
  await r.tick()
  expect(of(w.sent, 'disconnect').length).toBe(1)
  w.get().at += 11_000
  await r.tick()
  expect(of(w.sent, 'register').at(-1)?.body.session).toBe('99999999-2222-3333-4444-555555555555')
  expect(of(w.sent, 'register').at(-1)?.body.connection).toBeUndefined()
})

test('a board answer cut off by a new session id names no question when its old turn ends', async () => {
  const w = world()
  w.get().queue.push({ ...MESSAGE, answers: 'q1' })
  const r = w.receiver()
  await r.tick()
  await settle()
  expect(await r.turnStarted(MESSAGE.prompt, 't1')).toBe(true)
  w.get().session = '99999999-2222-3333-4444-555555555555'
  await r.tick()
  expect(await r.turnEnded('t1', `ACK ${NONCE}\nBlue it is.`, false)).toEqual({ isDelivery: false, answers: null })
})

test('the session ending disconnects', async () => {
  const w = world()
  const r = w.receiver()
  await r.tick()
  await r.end()
  expect(of(w.sent, 'disconnect').length).toBe(1)
  expect(w.get().kept?.connection).toBe('')
  // After a /clear the same receiver goes on under the new id, at once.
  w.get().session = '99999999-2222-3333-4444-555555555555'
  await r.tick()
  expect(of(w.sent, 'register').at(-1)?.body.session).toBe('99999999-2222-3333-4444-555555555555')
  expect(of(w.sent, 'register').at(-1)?.body.connection).toBeUndefined()
})

test('the address file is named as the page names it, and read only for its own board', () => {
  expect(addressKey('C:/Users/me/.claude/./progress.md')).toBe('C:\\Users\\me\\.claude\\progress.md')
  expect(addressKey('C:\\Users\\me\\x\\..\\.claude\\progress.md')).toBe('C:\\Users\\me\\.claude\\progress.md')
  expect(addressKey('/home/me//.claude/progress.md')).toBe('/home/me/.claude/progress.md')
  expect(addressKey('relative/progress.md')).toBe(null)
  expect(addressFileName('/home/me/.claude/progress.md')).toBe(`agent-board-${sha256('/home/me/.claude/progress.md').slice(0, 16)}.json`)
  const key = '/home/me/.claude/progress.md'
  const url = 'http://127.0.0.1:4100/?t=abc-1'
  expect(parseAddress(JSON.stringify({ url, path: key }), key)).toEqual({ origin: 'http://127.0.0.1:4100', token: 'abc-1' })
  expect(parseAddress(JSON.stringify({ url, path: '/other/progress.md' }), key)).toBe(null)
  expect(parseAddress(JSON.stringify({ url: 'http://evil.example:4100/?t=abc', path: key }), key)).toBe(null)
  expect(parseAddress('not json', key)).toBe(null)
})

test('the address folder is one this account can show is its own, or none', () => {
  expect(addressFolder(true, 'C:\\Users\\me', undefined, false)).toBe('C:\\Users\\me\\.cache\\agent-board')
  expect(addressFolder(true, 'C:\\Users\\me', 'D:\\run', true)).toBe(null)
  expect(addressFolder(false, '/home/me', '/run/user/1000', true)).toBe('/run/user/1000')
  expect(addressFolder(false, '/home/me', '/tmp/shared', false)).toBe('/home/me/.cache/agent-board')
  expect(addressFolder(false, '', undefined, false)).toBe(null)
  expect(emptyReceiver().connection).toBe('')
})

test('createReceiver defaults register surface to Claude Code when surface dep is omitted', async () => {
  const w = world()
  await w.receiver().tick()
  expect(of(w.sent, 'register')[0]?.body.surface).toBe('Claude Code')
})

test('createReceiver sends custom surface on initial, contested, and post-clear registrations', async () => {
  const w = world()
  const box = w.get()
  const r = createReceiver({
    session: async () => box.session,
    surface: () => 'Claude Desktop Code',
    address: async () => (box.hasAddress ? { origin: 'http://127.0.0.1:1', token: 't' } : null),
    call: async (_, action, body) => {
      box.sent.push({ action, body })
      const answer = box.answers.get(action)
      if (answer === null) throw new Error('unreachable')
      if (answer !== undefined) return answer
      if (action === 'register') return { status: 200, json: { id: `c${box.sent.length}`, secret: 's', leaseMs: 15000 } }
      if (action === 'poll') return { status: 200, json: { messages: [], leaseMs: 15000 } }
      return { status: 200, json: { ok: true } }
    },
    isBusy: () => box.busy,
    now: async () => box.at,
    submit: async () => ({}),
    load: async () => box.kept,
    save: async state => { box.kept = state },
  })
  await r.tick()
  const first = box.kept
  expect(of(w.sent, 'register')[0]?.body.surface).toBe('Claude Desktop Code')
  box.answers.set('poll', { status: 200, json: { messages: [], leaseMs: 15000, contested: true } })
  await r.tick()
  expect(of(w.sent, 'register').length).toBe(2)
  expect(of(w.sent, 'register')[1]?.body.surface).toBe('Claude Desktop Code')
  expect(of(w.sent, 'register')[1]?.body.connection).toBe(first?.connection)
  box.answers.delete('poll')
  await r.end()
  box.session = '99999999-2222-3333-4444-555555555555'
  await r.tick()
  expect(of(w.sent, 'register').length).toBe(3)
  expect(of(w.sent, 'register')[2]?.body.surface).toBe('Claude Desktop Code')
  expect(of(w.sent, 'register')[2]?.body.connection).toBeUndefined()
})

test('createReceiver re-reads surface dep on re-registration after disconnect or session change', async () => {
  const w = world()
  const box = w.get()
  let currentSurface = 'Claude Code'
  const r = createReceiver({
    session: async () => box.session,
    surface: async () => currentSurface,
    address: async () => (box.hasAddress ? { origin: 'http://127.0.0.1:1', token: 't' } : null),
    call: async (_, action, body) => {
      box.sent.push({ action, body })
      const answer = box.answers.get(action)
      if (answer === null) throw new Error('unreachable')
      if (answer !== undefined) return answer
      if (action === 'register') return { status: 200, json: { id: `c${box.sent.length}`, secret: 's', leaseMs: 15000 } }
      if (action === 'poll') return { status: 200, json: { messages: [], leaseMs: 15000 } }
      return { status: 200, json: { ok: true } }
    },
    isBusy: () => box.busy,
    now: async () => box.at,
    submit: async () => ({}),
    load: async () => box.kept,
    save: async state => { box.kept = state },
  })
  await r.tick()
  expect(of(w.sent, 'register')[0]?.body.surface).toBe('Claude Code')
  currentSurface = 'Claude Desktop Code'
  box.answers.set('poll', { status: 400, json: { error: 'CONNECTOR_NOT_CONNECTED' } })
  await r.tick()
  box.answers.delete('poll')
  box.at += 11_000
  await r.tick()
  expect(of(w.sent, 'register').at(-1)?.body.surface).toBe('Claude Desktop Code')
  box.session = '88888888-2222-3333-4444-555555555555'
  await r.tick()
  box.at += 11_000
  await r.tick()
  expect(of(w.sent, 'register').at(-1)?.body.surface).toBe('Claude Desktop Code')
})

// A final receipt the board could not save (#2649): its message stays "accepted" on the board and holds this session's next one,
// so the receipt is sent again until the board has answered it. The prompt never is.
const BUSY: HubAnswer = { status: 503, json: { error: 'MESSAGE_STORE_BUSY' } }
const refusal = (error: string): HubAnswer => ({ status: 409, json: { error } })
type W = ReturnType<typeof world>
const isFinal = (one: Record<string, unknown>): boolean => one.status !== 'accepted'
const finals = (w: W): Array<Record<string, unknown>> => receipts(w.sent).filter(isFinal)
const lose = (w: W, answer: HubAnswer | null): void => { w.get().says = body => (isFinal(body) ? answer : undefined) }
const save = (w: W): void => { w.get().says = null }
const received = (w: W): unknown => of(w.sent, 'poll').at(-1)?.body.receive
const delivering = async (w: W) => {
  w.get().queue.push(MESSAGE)
  const r = w.receiver()
  await r.tick()
  await settle()
  return r
}
const running = async (w: W) => {
  const r = await delivering(w)
  expect(await r.turnStarted(MESSAGE.prompt, 't1')).toBe(true)
  return r
}

test('an acknowledged receipt the board could not save is sent again at the next tick and then no more (#2649)', async () => {
  // Busy, no answer, a write that failed, and a page that was started again and does not know this key.
  for (const lost of [BUSY, null, refusal('ENOSPC: no space left on device, write'), { status: 403, json: {} }]) {
    const w = world()
    const r = await running(w)
    lose(w, lost)
    expect(await r.turnEnded('t1', `ACK ${NONCE}\nDone.`, false)).toEqual({ isDelivery: true, answers: null })
    expect(finals(w)).toMatchObject([{ id: 'AB-1', nonce: NONCE, status: 'acknowledged', reply: `ACK ${NONCE}` }])
    save(w)
    await r.tick()
    expect(w.sent.slice(-2).map(one => one.action)).toEqual(['poll', 'receipt'])
    expect(finals(w)).toHaveLength(2)
    expect(finals(w)[1]).toEqual(finals(w)[0])
    await r.tick()
    expect(finals(w)).toHaveLength(2)
    expect(w.submitted.length).toBe(1)
  }
})

test('an uncertain final receipt the board did not answer is sent again with the same error (#2649)', async () => {
  for (const [isAborted, error] of [[false, 'ACK_MISSING'], [true, 'TURN_ABORTED']] as const) {
    const w = world()
    const r = await running(w)
    lose(w, null)
    await r.turnEnded('t1', 'No ack here.', isAborted)
    save(w)
    await r.tick()
    expect(finals(w).map(one => [one.status, one.error])).toEqual([['uncertain', error], ['uncertain', error]])
    expect(JSON.stringify(w.sent)).not.toContain('No ack here')
  }
})

test('while a final receipt is owed no new message is taken, and the next one is taken once it is answered (#2649)', async () => {
  const w = world()
  const r = await running(w)
  lose(w, BUSY)
  await r.turnEnded('t1', `ACK ${NONCE}`, false)
  w.get().queue.push({ ...MESSAGE, id: 'AB-2', nonce: 'd4e5f6', prompt: MESSAGE.prompt.replaceAll(NONCE, 'd4e5f6') })
  await r.tick()
  expect(received(w)).toBe(false)
  // The person goes on typing meanwhile, and their turn is their own.
  expect(await r.turnStarted('carry on', 't2')).toBe(false)
  expect((await r.turnEnded('t2', 'Done.', false)).isDelivery).toBe(false)
  save(w)
  await r.tick()
  expect(received(w)).toBe(false)
  expect(w.submitted.length).toBe(1)
  await r.tick()
  expect(received(w)).toBe(true)
  expect(w.submitted.length).toBe(2)
  expect(receipts(w.sent).at(-1)).toMatchObject({ id: 'AB-2', status: 'accepted' })
})

test('a hand-over receipt the board did not save is sent again and a stopped session stays stopped (#2649)', async () => {
  const w = world()
  w.get().engine = async () => ({ drop: 'the session was stopped and nobody has sent input since' })
  lose(w, BUSY)
  const r = await delivering(w)
  save(w)
  await r.tick()
  expect(finals(w).map(one => [one.status, one.error])).toEqual([['rejected', 'STOPPED'], ['rejected', 'STOPPED']])
  await r.tick()
  expect(received(w)).toBe(false)
  await r.turnStarted('carry on', 't2')
  await r.tick()
  expect(received(w)).toBe(true)
  const thrown = world()
  thrown.get().engine = async () => { throw new Error('no') }
  lose(thrown, null)
  const again = await delivering(thrown)
  save(thrown)
  await again.tick()
  expect(finals(thrown).map(one => [one.status, one.error])).toEqual([['uncertain', 'DELIVERY_UNCERTAIN'], ['uncertain', 'DELIVERY_UNCERTAIN']])
  for (const one of [w, thrown]) expect(one.submitted.length).toBe(1)
})

test('a no-turn receipt the board did not save is sent again and the late ACK replaces it (#2649)', async () => {
  const w = world()
  const r = await delivering(w)
  lose(w, null)
  w.get().at += 30_000
  await r.tick()
  await r.tick()
  expect(await r.turnStarted(MESSAGE.prompt, 't9')).toBe(true)
  expect((await r.turnEnded('t9', `ACK ${NONCE}`, false)).isDelivery).toBe(true)
  save(w)
  await r.tick()
  await r.tick()
  expect(finals(w).map(one => one.status)).toEqual(['uncertain', 'uncertain', 'acknowledged', 'acknowledged'])
  expect(finals(w).at(-1)).toMatchObject({ reply: `ACK ${NONCE}` })
})

test('a late ACK the board could not save is sent again (#2649)', async () => {
  const w = world()
  const r = await delivering(w)
  w.get().at += 30_000
  await r.tick()
  await r.turnStarted(MESSAGE.prompt, 't9')
  lose(w, BUSY)
  await r.turnEnded('t9', `ACK ${NONCE}`, false)
  save(w)
  await r.tick()
  await r.tick()
  expect(finals(w).map(one => one.status)).toEqual(['uncertain', 'acknowledged', 'acknowledged'])
})

// AB-1 was handed over and no turn came for 30 seconds; its turn runs now, late. AB-2 was handed over after it.
const NEXT = { id: 'AB-2', nonce: 'd4e5f6', prompt: MESSAGE.prompt.replaceAll(NONCE, 'd4e5f6') }
const lateTurnRuns = async (w: W, next = NEXT) => {
  const r = await delivering(w)
  w.get().at += 30_000
  await r.tick()
  expect(await r.turnStarted(MESSAGE.prompt, 't9')).toBe(true)
  w.get().queue.push(next)
  return r
}

test('two receipts the board could not save are both sent again, whichever turn ended first (#2649)', async () => {
  const ends = [['t9', `ACK ${NONCE}`, NONCE], ['t2', 'ACK d4e5f6', 'd4e5f6']] as const
  // The board can give a pruned message's id again, with another nonce.
  for (const id of ['AB-2', 'AB-1']) for (const [first, second] of [ends, [ends[1], ends[0]]] as const) {
    const w = world()
    const r = await lateTurnRuns(w, { ...NEXT, id })
    await r.tick()
    await settle()
    expect(await r.turnStarted(NEXT.prompt, 't2')).toBe(true)
    lose(w, BUSY)
    await r.turnEnded(first[0], first[1], false)
    await r.turnEnded(second[0], second[1], false)
    // The earlier message was dismissed on the board meanwhile: that no settles its receipt and leaves the other's turn to come.
    w.get().says = body => (isFinal(body) && body.nonce === NONCE ? refusal(id === 'AB-1' ? 'TARGET_MISMATCH' : 'MESSAGE_DISMISSED') : undefined)
    const before = finals(w).length
    await r.tick()
    expect(finals(w).slice(before).map(one => [one.nonce, one.status])).toEqual([[first[2], 'acknowledged'], [second[2], 'acknowledged']])
    await r.tick()
    expect(finals(w)).toHaveLength(before + 2)
    expect(received(w)).toBe(true)
  }
})

test('a turn that ends while the board answers something else loses no receipt and hands nothing over twice (#2649)', async () => {
  // The turn's end falls on every step of the tick that runs beside it, in turn.
  for (let steps = 0; steps < 60; steps++) {
    // The delivery's own turn ends beside a poll.
    const w = world()
    const r = await running(w)
    const beside = r.tick()
    for (let i = 0; i < steps; i++) await Promise.resolve()
    await r.turnEnded('t1', `ACK ${NONCE}`, false)
    await beside
    await r.tick()
    await r.tick()
    expect([steps, finals(w).map(one => one.status)]).toEqual([steps, ['acknowledged']])
    expect([steps, received(w)]).toEqual([steps, true])
    // The late turn of an earlier message ends beside the hand-over of the next one.
    const two = world()
    const late = await lateTurnRuns(two)
    const handing = late.tick()
    for (let i = 0; i < steps; i++) await Promise.resolve()
    await late.turnEnded('t9', `ACK ${NONCE}`, false)
    await handing
    await late.tick()
    await late.tick()
    await settle()
    expect([steps, two.submitted.length]).toEqual([steps, 2])
    expect(finals(two).map(one => [one.id, one.status])).toEqual([['AB-1', 'uncertain'], ['AB-1', 'acknowledged']])
    expect(await late.turnStarted(NEXT.prompt, 't2')).toBe(true)
  }
})

test('a reload of the plugin still sends the final receipt it owes and submits nothing (#2649)', async () => {
  const w = world()
  const r = await running(w)
  const { connection } = w.get().kept ?? emptyReceiver()
  // The page is closed when the turn ends, and the plugin is reloaded before it is back.
  w.get().hasAddress = false
  w.get().answers.set('poll', null)
  w.get().at += 16_000
  await r.tick()
  await r.turnEnded('t1', `ACK ${NONCE}`, false)
  expect(finals(w)).toHaveLength(0)
  w.get().hasAddress = true
  w.get().answers.delete('poll')
  const next = w.receiver()
  await next.tick()
  expect(of(w.sent, 'register').at(-1)?.body.connection).toBe(connection)
  expect(finals(w)).toMatchObject([{ id: 'AB-1', nonce: NONCE, status: 'acknowledged', reply: `ACK ${NONCE}` }])
  await next.tick()
  expect(finals(w)).toHaveLength(1)
  expect(w.submitted.length).toBe(1)
})

test('a turn that ends while the reloaded plugin still reads its state keeps its receipt (#2649)', async () => {
  const w = world()
  await running(w)
  const next = w.receiver()
  // The poll's read of the stored state began before the turn ended and is answered after it.
  let answered = (): void => undefined
  w.get().onLoad = () => new Promise<void>(done => { answered = done })
  const beside = next.tick()
  await settle()
  expect((await next.turnEnded('t1', `ACK ${NONCE}`, false)).isDelivery).toBe(true)
  answered()
  await beside
  expect(finals(w)).toMatchObject([{ id: 'AB-1', nonce: NONCE, status: 'acknowledged', reply: `ACK ${NONCE}` }])
  await next.tick()
  expect(finals(w)).toHaveLength(1)
  expect(received(w)).toBe(true)
  expect(w.submitted.length).toBe(1)
})

test('an owed receipt is sent with the new connection after the board restarted (#2649)', async () => {
  for (const lost of [BUSY, refusal('CONNECTOR_NOT_CONNECTED')]) {
    const w = world()
    const r = await running(w)
    lose(w, lost)
    await r.turnEnded('t1', `ACK ${NONCE}`, false)
    save(w)
    w.get().answers.set('poll', refusal('CONNECTOR_NOT_CONNECTED'))
    await r.tick()
    expect(finals(w)).toHaveLength(1)
    w.get().answers.delete('poll')
    await r.tick()
    const fresh = w.get().kept?.connection
    expect(finals(w)).toHaveLength(2)
    expect(finals(w)[1]).toMatchObject({ connection: fresh, id: 'AB-1', nonce: NONCE, status: 'acknowledged' })
    expect(finals(w)[0]?.connection).not.toBe(fresh)
  }
})

test('an owed receipt the board refuses is dropped and the session receives again (#2649)', async () => {
  for (const code of ['MESSAGE_DISMISSED', 'MESSAGE_EXPIRED', 'RECEIPT_CONFLICT', 'TARGET_MISMATCH']) {
    const w = world()
    const r = await running(w)
    lose(w, BUSY)
    await r.turnEnded('t1', `ACK ${NONCE}`, false)
    lose(w, refusal(code))
    await r.tick()
    expect(finals(w)).toHaveLength(2)
    await r.tick()
    expect(finals(w)).toHaveLength(2)
    expect(received(w)).toBe(true)
  }
})

test('a receipt owed when the session is cleared or ends is not sent under the next session (#2649)', async () => {
  const w = world()
  const r = await running(w)
  lose(w, BUSY)
  await r.turnEnded('t1', `ACK ${NONCE}`, false)
  save(w)
  w.get().session = '66666666-2222-3333-4444-555555555555'
  await r.tick()
  await r.tick()
  expect(finals(w)).toHaveLength(1)
  expect(received(w)).toBe(true)
  // The same while the board does not know this connection any more.
  const away = world()
  const gone = await running(away)
  lose(away, BUSY)
  await gone.turnEnded('t1', `ACK ${NONCE}`, false)
  save(away)
  away.get().answers.set('poll', refusal('CONNECTOR_NOT_CONNECTED'))
  await gone.tick()
  away.get().answers.delete('poll')
  away.get().session = '88888888-2222-3333-4444-555555555555'
  await gone.tick()
  await gone.tick()
  expect(finals(away)).toHaveLength(1)
  expect(received(away)).toBe(true)
  const ended = world()
  const last = await running(ended)
  lose(ended, BUSY)
  await last.turnEnded('t1', `ACK ${NONCE}`, false)
  save(ended)
  await last.end()
  ended.get().session = '77777777-2222-3333-4444-555555555555'
  const next = ended.receiver()
  await next.tick()
  await next.tick()
  expect(finals(ended)).toHaveLength(1)
})

test('an owed receipt is not sent while the connection is contested (#2649)', async () => {
  const w = world()
  const r = await running(w)
  lose(w, BUSY)
  await r.turnEnded('t1', `ACK ${NONCE}`, false)
  save(w)
  w.get().answers.set('poll', { status: 200, json: { messages: [], leaseMs: 15000, contested: true } })
  await r.tick()
  await r.tick()
  expect(finals(w)).toHaveLength(1)
})

test('a turn that starts during the accepted receipt gets no prompt until it ends (#2667)', async () => {
  const w = world()
  w.get().queue.push(MESSAGE)
  w.get().onReceipt = async () => { w.get().busy = true }
  const r = w.receiver()
  await r.tick()
  await settle()
  expect(receipts(w.sent).map(one => one.status)).toEqual(['accepted'])
  expect(w.submitted).toHaveLength(0)

  // While still busy, the deferred message sends neither a duplicate receipt nor a prompt.
  await r.tick()
  await settle()
  expect(w.submitted).toHaveLength(0)
  expect(receipts(w.sent).map(one => one.status)).toEqual(['accepted'])

  // Once idle, a contested, rejected, or unreachable poll never submits the deferred claim.
  w.get().busy = false
  for (const unowned of [
    { status: 200, json: { messages: [], leaseMs: 15000, contested: true } },
    { status: 409, json: { error: 'CONNECTOR_NOT_CONNECTED' } },
    { status: 503, json: { error: 'MESSAGE_STORE_BUSY' } },
  ] as HubAnswer[]) {
    w.get().answers.set('poll', unowned)
    await r.tick()
    await settle()
    expect(w.submitted).toHaveLength(0)
  }
  w.get().answers.delete('poll')

  // A successful idle poll re-verifies accepted and submits once.
  await r.tick()
  await settle()
  expect(w.submitted).toHaveLength(1)
  expect(receipts(w.sent).map(one => one.status)).toEqual(['accepted', 'accepted'])

  await r.tick()
  await settle()
  expect(w.submitted).toHaveLength(1)

  // A turn that starts during the phase='submitted' save defers and restores claimed without submittedAt.
  const s1 = world()
  const box1 = s1.get()
  box1.queue.push(MESSAGE)
  let saveDeferred = false
  const save1 = createReceiver({
    session: async () => box1.session,
    address: async () => ({ origin: 'http://127.0.0.1:1', token: 't' }),
    call: async (_, action, body) => {
      box1.sent.push({ action, body })
      if (action === 'register') return { status: 200, json: { id: 'c1', secret: 's', leaseMs: 15000, takesTurnRunning: true } }
      if (action === 'poll') return { status: 200, json: { messages: body.receive === true ? box1.queue.splice(0, 1) : [], leaseMs: 15000 } }
      return { status: 200, json: { ok: true } }
    },
    isBusy: () => box1.busy,
    now: async () => box1.at,
    submit: (...args: unknown[]) => { box1.submitted.push(args); return box1.engine() },
    load: async () => box1.kept,
    save: async state => {
      box1.kept = state
      if (!saveDeferred && state.pending?.phase === 'submitted') {
        saveDeferred = true
        box1.busy = true
      }
    },
  })
  await save1.tick()
  await settle()
  expect(saveDeferred).toBe(true)
  expect(box1.submitted).toHaveLength(0)
  expect(box1.kept?.pending?.phase).toBe('claimed')
  expect(box1.kept?.pending?.submittedAt).toBeUndefined()
  box1.busy = false
  await save1.tick()
  await settle()
  expect(box1.submitted).toHaveLength(1)

  // A message dismissed while deferred is dropped on the next owned idle tick without submitting.
  const s2 = world()
  s2.get().queue.push(MESSAGE)
  s2.get().onReceipt = async () => { s2.get().busy = true }
  const r2 = s2.receiver()
  await r2.tick()
  await settle()
  expect(s2.submitted).toHaveLength(0)
  s2.get().busy = false
  s2.get().says = () => ({ status: 409, json: { error: 'MESSAGE_DISMISSED' } })
  await r2.tick()
  await settle()
  expect(s2.submitted).toHaveLength(0)
  expect(s2.get().kept?.pending).toBeNull()

  // A deferred message from session A is cleared on switch to session B even after a 409 poll cleared credentials.
  const s3 = world()
  s3.get().queue.push(MESSAGE)
  s3.get().onReceipt = async () => { s3.get().busy = true }
  const r3 = s3.receiver()
  await r3.tick()
  await settle()
  s3.get().answers.set('poll', { status: 409, json: { error: 'CONNECTOR_NOT_CONNECTED' } })
  await r3.tick()
  await settle()
  expect(s3.get().kept?.connection).toBe('')
  expect(s3.get().kept?.pending?.id).toBe(MESSAGE.id)
  s3.get().answers.delete('poll')
  s3.get().session = '22222222-2222-3333-4444-555555555555'
  s3.get().busy = false
  await r3.tick()
  await settle()
  expect(s3.submitted).toHaveLength(0)
  expect(s3.get().kept?.pending).toBeNull()

  // A transient receipt refusal (CONTESTED) between poll and repeated accepted keeps the claim and submits once after recovery.
  const s4 = world()
  s4.get().queue.push(MESSAGE)
  s4.get().onReceipt = async () => { s4.get().busy = true }
  const r4 = s4.receiver()
  await r4.tick()
  await settle()
  expect(s4.submitted).toHaveLength(0)
  s4.get().busy = false
  s4.get().says = () => ({ status: 409, json: { error: 'CONTESTED' } })
  await r4.tick()
  await settle()
  expect(s4.submitted).toHaveLength(0)
  expect(s4.get().kept?.pending?.id).toBe(MESSAGE.id)
  s4.get().says = null
  await r4.tick()
  await settle()
  expect(s4.submitted).toHaveLength(1)
  expect(s4.get().kept?.pending?.phase).toBe('submitted')

  // A session switch during the phase='submitted' save (while busy stays false) drops the prompt without submitting.
  const s5 = world()
  const box5 = s5.get()
  box5.queue.push(MESSAGE)
  let switchedInSave = false
  const save5 = createReceiver({
    session: async () => box5.session,
    address: async () => ({ origin: 'http://127.0.0.1:1', token: 't' }),
    call: async (_, action, body) => {
      box5.sent.push({ action, body })
      if (action === 'register') return { status: 200, json: { id: 'c1', secret: 's', leaseMs: 15000, takesTurnRunning: true } }
      if (action === 'poll') return { status: 200, json: { messages: body.receive === true ? box5.queue.splice(0, 1) : [], leaseMs: 15000 } }
      return { status: 200, json: { ok: true } }
    },
    isBusy: () => box5.busy,
    now: async () => box5.at,
    submit: (...args: unknown[]) => { box5.submitted.push(args); return box5.engine() },
    load: async () => box5.kept,
    save: async state => {
      box5.kept = state
      if (!switchedInSave && state.pending?.phase === 'submitted') {
        switchedInSave = true
        box5.session = '22222222-2222-3333-4444-555555555555'
      }
    },
  })
  await save5.tick()
  await settle()
  expect(switchedInSave).toBe(true)
  expect(box5.submitted).toHaveLength(0)
  expect(box5.kept?.pending).toBeNull()
  expect(receipts(box5.sent).at(-1)).toMatchObject({ id: MESSAGE.id, nonce: NONCE, status: 'rejected', error: 'STOPPED' })

  // A concurrent end() whose disconnect call is delayed still invalidates an in-flight deliver() synchronously.
  const s6 = world()
  const box6 = s6.get()
  box6.queue.push(MESSAGE)
  let releaseDisconnect!: () => void
  const disconnectWait = new Promise<void>(resolve => { releaseDisconnect = resolve })
  let ending: Promise<void> | null = null
  const save6 = createReceiver({
    session: async () => box6.session,
    address: async () => ({ origin: 'http://127.0.0.1:1', token: 't' }),
    call: async (_, action, body) => {
      box6.sent.push({ action, body })
      if (action === 'register') return { status: 200, json: { id: 'c1', secret: 's', leaseMs: 15000, takesTurnRunning: true } }
      if (action === 'poll') return { status: 200, json: { messages: body.receive === true ? box6.queue.splice(0, 1) : [], leaseMs: 15000 } }
      if (action === 'disconnect') {
        await disconnectWait
        return { status: 200, json: { ok: true } }
      }
      return { status: 200, json: { ok: true } }
    },
    isBusy: () => box6.busy,
    now: async () => box6.at,
    submit: (...args: unknown[]) => { box6.submitted.push(args); return box6.engine() },
    load: async () => box6.kept,
    save: async state => {
      box6.kept = state
      if (ending === null && state.pending?.phase === 'submitted') ending = save6.end()
    },
  })
  await save6.tick()
  await settle()
  expect(ending).not.toBeNull()
  expect(box6.submitted).toHaveLength(0)
  expect(receipts(box6.sent).at(-1)).toMatchObject({ id: MESSAGE.id, nonce: NONCE, status: 'rejected', error: 'STOPPED' })
  releaseDisconnect()
  await ending
  expect(box6.kept?.pending).toBeNull()

  // A transient deps.session() error after saving phase='submitted' reverts to claimed instead of reporting DELIVERY_UNCERTAIN.
  const s7 = world()
  const box7 = s7.get()
  box7.queue.push(MESSAGE)
  let savedSubmitted = false
  let threwSession = false
  const save7 = createReceiver({
    session: async () => {
      if (savedSubmitted && !threwSession) {
        threwSession = true
        throw new Error('session lookup failed')
      }
      return box7.session
    },
    address: async () => ({ origin: 'http://127.0.0.1:1', token: 't' }),
    call: async (_, action, body) => {
      box7.sent.push({ action, body })
      if (action === 'register') return { status: 200, json: { id: 'c1', secret: 's', leaseMs: 15000, takesTurnRunning: true } }
      if (action === 'poll') return { status: 200, json: { messages: body.receive === true ? box7.queue.splice(0, 1) : [], leaseMs: 15000 } }
      return { status: 200, json: { ok: true } }
    },
    isBusy: () => box7.busy,
    now: async () => box7.at,
    submit: (...args: unknown[]) => { box7.submitted.push(args); return box7.engine() },
    load: async () => box7.kept,
    save: async state => {
      box7.kept = state
      if (state.pending?.phase === 'submitted') savedSubmitted = true
    },
  })
  await save7.tick()
  await settle()
  expect(threwSession).toBe(true)
  expect(box7.submitted).toHaveLength(0)
  expect(box7.kept?.pending?.phase).toBe('claimed')
  expect(box7.kept?.pending?.submittedAt).toBeUndefined()
  box7.busy = true
  box7.at += 30_000
  await save7.tick()
  await settle()
  expect(box7.submitted).toHaveLength(0)
  expect(receipts(box7.sent).map(one => one.status)).toEqual(['accepted'])
  box7.busy = false
  await save7.tick()
  await settle()
  expect(box7.submitted).toHaveLength(1)
  expect(receipts(box7.sent).map(one => one.status)).toEqual(['accepted', 'accepted'])

  // A deferred message cleared by a session switch sends rejected/STOPPED before disconnect.
  const s8 = world()
  s8.get().queue.push(MESSAGE)
  s8.get().onReceipt = async () => { s8.get().busy = true }
  const r8 = s8.receiver()
  await r8.tick()
  await settle()
  expect(s8.submitted).toHaveLength(0)
  s8.get().session = '22222222-2222-3333-4444-555555555555'
  await r8.tick()
  await settle()
  expect(receipts(s8.sent).map(one => one.status)).toEqual(['accepted', 'rejected'])
  expect(receipts(s8.sent).at(-1)).toMatchObject({ id: MESSAGE.id, nonce: NONCE, status: 'rejected', error: 'STOPPED' })
  expect(s8.sent.findIndex(one => one.action === 'receipt' && one.body.status === 'rejected')).toBeLessThan(s8.sent.findIndex(one => one.action === 'disconnect'))
  expect(s8.submitted).toHaveLength(0)
  expect(s8.get().kept?.pending).toBeNull()

  // A deferred message dropped by end() sends rejected/STOPPED before disconnect.
  const s9 = world()
  s9.get().queue.push(MESSAGE)
  s9.get().onReceipt = async () => { s9.get().busy = true }
  const r9 = s9.receiver()
  await r9.tick()
  await settle()
  expect(s9.submitted).toHaveLength(0)
  await r9.end()
  expect(receipts(s9.sent).map(one => one.status)).toEqual(['accepted', 'rejected'])
  expect(receipts(s9.sent).at(-1)).toMatchObject({ id: MESSAGE.id, nonce: NONCE, status: 'rejected', error: 'STOPPED' })
  expect(s9.sent.findIndex(one => one.action === 'receipt' && one.body.status === 'rejected')).toBeLessThan(s9.sent.findIndex(one => one.action === 'disconnect'))
  expect(s9.submitted).toHaveLength(0)
  expect(s9.get().kept?.pending).toBeNull()

  // Post-save deps.session() resolving right before end() still preserves unhandedId so end() sends rejected/STOPPED before disconnect.
  const s10 = world()
  const box10 = s10.get()
  box10.queue.push(MESSAGE)
  let savedSubmitted10 = false
  let onSessionLookup!: () => void
  const atSessionLookup = new Promise<void>(resolve => { onSessionLookup = resolve })
  let resolveSessionLookup!: (id: string) => void
  const save10 = createReceiver({
    session: async () => {
      if (savedSubmitted10) {
        return new Promise<string>(resolve => {
          resolveSessionLookup = resolve
          onSessionLookup()
        })
      }
      return box10.session
    },
    address: async () => ({ origin: 'http://127.0.0.1:1', token: 't' }),
    call: async (_, action, body) => {
      box10.sent.push({ action, body })
      if (action === 'register') return { status: 200, json: { id: 'c1', secret: 's', leaseMs: 15000, takesTurnRunning: true } }
      if (action === 'poll') return { status: 200, json: { messages: body.receive === true ? box10.queue.splice(0, 1) : [], leaseMs: 15000 } }
      return { status: 200, json: { ok: true } }
    },
    isBusy: () => box10.busy,
    now: async () => box10.at,
    submit: (...args: unknown[]) => { box10.submitted.push(args); return box10.engine() },
    load: async () => box10.kept,
    save: async state => {
      box10.kept = state
      if (state.pending?.phase === 'submitted') savedSubmitted10 = true
    },
  })
  const tick10 = save10.tick()
  await atSessionLookup
  expect(savedSubmitted10).toBe(true)
  resolveSessionLookup(box10.session)
  const ending10 = save10.end()
  await Promise.all([tick10, ending10])
  expect(box10.submitted).toHaveLength(0)
  expect(receipts(box10.sent).map(one => one.status)).toEqual(['accepted', 'rejected'])
  expect(receipts(box10.sent).at(-1)).toMatchObject({ id: MESSAGE.id, nonce: NONCE, status: 'rejected', error: 'STOPPED' })
  expect(box10.sent.findIndex(one => one.action === 'receipt' && one.body.status === 'rejected')).toBeLessThan(box10.sent.findIndex(one => one.action === 'disconnect'))
  expect(box10.kept?.pending).toBeNull()

  // A 503 MESSAGE_STORE_BUSY on rejected/STOPPED defers disconnect and keeps the claim until the next tick succeeds.
  const s11 = world()
  s11.get().queue.push(MESSAGE)
  s11.get().onReceipt = async () => { s11.get().busy = true }
  const r11 = s11.receiver()
  await r11.tick()
  await settle()
  expect(s11.submitted).toHaveLength(0)
  s11.get().says = body => body.status === 'rejected' ? { status: 503, json: { error: 'MESSAGE_STORE_BUSY' } } : undefined
  await r11.end()
  expect(of(s11.sent, 'disconnect')).toHaveLength(0)
  expect(s11.get().kept?.pending?.id).toBe(MESSAGE.id)
  s11.get().session = '22222222-2222-3333-4444-555555555555'
  s11.get().says = body => body.status === 'rejected' ? { status: 409, json: { error: 'ENOSPC: no space left on device' } } : undefined
  await r11.tick()
  expect(of(s11.sent, 'disconnect')).toHaveLength(0)
  expect(s11.get().kept?.pending?.id).toBe(MESSAGE.id)
  s11.get().says = null
  await r11.tick()
  await settle()
  const lastRejIdx = s11.sent.map((one, idx) => one.action === 'receipt' && one.body.status === 'rejected' ? idx : -1).filter(idx => idx >= 0).at(-1) ?? -1
  const discIdx = s11.sent.findIndex(one => one.action === 'disconnect')
  const reg2Idx = s11.sent.findIndex(one => one.action === 'register' && one.body.session === '22222222-2222-3333-4444-555555555555')
  expect(lastRejIdx).toBeGreaterThanOrEqual(0)
  expect(s11.sent[discIdx - 1]).toMatchObject({ action: 'receipt', body: { id: MESSAGE.id, nonce: NONCE, status: 'rejected', error: 'STOPPED' } })
  expect(discIdx).toBeGreaterThan(lastRejIdx)
  expect(reg2Idx).toBeGreaterThan(discIdx)
  expect(s11.submitted).toHaveLength(0)
  expect(s11.get().kept?.pending).toBeNull()

  // A single transient 409 ENOSPC on rejected/STOPPED during end() retries immediately and cancels before disconnect.
  const s12 = world()
  s12.get().queue.push(MESSAGE)
  s12.get().onReceipt = async () => { s12.get().busy = true }
  const r12 = s12.receiver()
  await r12.tick()
  await settle()
  let failedOnce = false
  s12.get().says = body => {
    if (body.status === 'rejected' && !failedOnce) {
      failedOnce = true
      return { status: 409, json: { error: 'ENOSPC: no space left on device' } }
    }
    return undefined
  }
  await r12.end()
  expect(failedOnce).toBe(true)
  expect(receipts(s12.sent).map(one => one.status)).toEqual(['accepted', 'rejected', 'rejected'])
  const disc12Idx = s12.sent.findIndex(one => one.action === 'disconnect')
  expect(disc12Idx).toBeGreaterThan(0)
  expect(s12.sent[disc12Idx - 1]).toMatchObject({ action: 'receipt', body: { id: MESSAGE.id, nonce: NONCE, status: 'rejected', error: 'STOPPED' } })
  expect(s12.submitted).toHaveLength(0)
  expect(s12.get().kept?.pending).toBeNull()

  // Overlapping end() while deliver() awaits a deferred rejected/STOPPED receipt waits for that in-flight cancellation.
  const s13a = world()
  const box13a = s13a.get()
  box13a.queue.push(MESSAGE)
  let switched13a = false
  let rejectCalls13a = 0
  let onFirstReject13a!: () => void
  const atFirstReject13a = new Promise<void>(resolve => { onFirstReject13a = resolve })
  let resolveFirstReject13a!: (answer: HubAnswer) => void
  const save13a = createReceiver({
    session: async () => box13a.session,
    address: async () => ({ origin: 'http://127.0.0.1:1', token: 't' }),
    call: async (_, action, body) => {
      box13a.sent.push({ action, body })
      if (action === 'register') return { status: 200, json: { id: 'c1', secret: 's', leaseMs: 15000, takesTurnRunning: true } }
      if (action === 'poll') return { status: 200, json: { messages: body.receive === true ? box13a.queue.splice(0, 1) : [], leaseMs: 15000 } }
      if (action === 'receipt' && body.status === 'rejected') {
        rejectCalls13a += 1
        if (rejectCalls13a === 1) {
          return new Promise<HubAnswer>(resolve => {
            resolveFirstReject13a = resolve
            onFirstReject13a()
          })
        }
        return { status: 200, json: { ok: true } }
      }
      return { status: 200, json: { ok: true } }
    },
    isBusy: () => box13a.busy,
    now: async () => box13a.at,
    submit: (...args: unknown[]) => { box13a.submitted.push(args); return box13a.engine() },
    load: async () => box13a.kept,
    save: async state => {
      box13a.kept = state
      if (!switched13a && state.pending?.phase === 'submitted') {
        switched13a = true
        box13a.session = '22222222-2222-3333-4444-555555555555'
      }
    },
  })
  const tick13a = save13a.tick()
  await atFirstReject13a
  const ending13a = save13a.end()
  await settle()
  expect(of(box13a.sent, 'disconnect')).toHaveLength(0)
  resolveFirstReject13a({ status: 409, json: { error: 'ENOSPC: no space left on device' } })
  await Promise.all([tick13a, ending13a])
  expect(box13a.submitted).toHaveLength(0)
  expect(receipts(box13a.sent).map(one => one.status)).toEqual(['accepted', 'rejected', 'rejected'])
  const disc13aIdx = box13a.sent.findIndex(one => one.action === 'disconnect')
  const lastRej13aIdx = box13a.sent.map((one, idx) => one.action === 'receipt' && one.body.status === 'rejected' ? idx : -1).filter(idx => idx >= 0).at(-1) ?? -1
  expect(lastRej13aIdx).toBeGreaterThanOrEqual(0)
  expect(disc13aIdx).toBeGreaterThan(lastRej13aIdx)
  expect(box13a.kept?.pending).toBeNull()

  // Persistent 409 ENOSPC across all retries while end() overlaps never disconnects and preserves the claimed prompt.
  const s13b = world()
  const box13b = s13b.get()
  box13b.queue.push(MESSAGE)
  let switched13b = false
  let rejectCalls13b = 0
  let onFirstReject13b!: () => void
  const atFirstReject13b = new Promise<void>(resolve => { onFirstReject13b = resolve })
  let resolveFirstReject13b!: (answer: HubAnswer) => void
  const save13b = createReceiver({
    session: async () => box13b.session,
    address: async () => ({ origin: 'http://127.0.0.1:1', token: 't' }),
    call: async (_, action, body) => {
      box13b.sent.push({ action, body })
      if (action === 'register') return { status: 200, json: { id: 'c1', secret: 's', leaseMs: 15000, takesTurnRunning: true } }
      if (action === 'poll') return { status: 200, json: { messages: body.receive === true ? box13b.queue.splice(0, 1) : [], leaseMs: 15000 } }
      if (action === 'receipt' && body.status === 'rejected') {
        rejectCalls13b += 1
        if (rejectCalls13b === 1) {
          return new Promise<HubAnswer>(resolve => {
            resolveFirstReject13b = resolve
            onFirstReject13b()
          })
        }
        return { status: 409, json: { error: 'ENOSPC: no space left on device' } }
      }
      return { status: 200, json: { ok: true } }
    },
    isBusy: () => box13b.busy,
    now: async () => box13b.at,
    submit: (...args: unknown[]) => { box13b.submitted.push(args); return box13b.engine() },
    load: async () => box13b.kept,
    save: async state => {
      box13b.kept = state
      if (!switched13b && state.pending?.phase === 'submitted') {
        switched13b = true
        box13b.session = '22222222-2222-3333-4444-555555555555'
      }
    },
  })
  const tick13b = save13b.tick()
  await atFirstReject13b
  const ending13b = save13b.end()
  await settle()
  expect(of(box13b.sent, 'disconnect')).toHaveLength(0)
  resolveFirstReject13b({ status: 409, json: { error: 'ENOSPC: no space left on device' } })
  await Promise.all([tick13b, ending13b])
  expect(box13b.submitted).toHaveLength(0)
  expect(of(box13b.sent, 'disconnect')).toHaveLength(0)
  expect(box13b.kept?.pending?.id).toBe(MESSAGE.id)
  expect(box13b.kept?.pending?.phase).toBe('claimed')
})

test('a turn that ends during a poll is reported idle by the next poll (#2667)', async () => {
  const w = world()
  const box = w.get()
  box.busy = true
  box.answers.set('register', { status: 200, json: { id: 'c1', secret: 's', leaseMs: 15000, takesTurnRunning: true } })
  let polls = 0
  const r = createReceiver({
    session: async () => box.session,
    address: async () => ({ origin: 'http://127.0.0.1:1', token: 't' }),
    call: async (_, action, body) => {
      box.sent.push({ action, body })
      if (action === 'register') return { status: 200, json: { id: 'c1', secret: 's', leaseMs: 15000, takesTurnRunning: true } }
      if (action === 'poll') {
        polls += 1
        if (polls === 1) box.busy = false
        return { status: 200, json: { messages: [], leaseMs: 15000 } }
      }
      return { status: 200, json: { ok: true } }
    },
    isBusy: () => box.busy,
    now: async () => box.at,
    submit: (...args: unknown[]) => { box.submitted.push(args); return box.engine() },
    load: async () => box.kept,
    save: async state => { box.kept = state },
  })
  await r.tick()
  await r.tick()
  const pollBodies = of(box.sent, 'poll').map(one => one.body)
  expect(pollBodies).toHaveLength(2)
  expect(pollBodies[0]?.turnRunning).toBe(true)
  expect(pollBodies[0]?.receive).toBe(false)
  expect(pollBodies[1]?.turnRunning).toBe(false)
  expect(pollBodies[1]?.receive).toBe(true)
})

test('a receiver sends no turn word to a board that did not offer it (#2667)', async () => {
  const w = world()
  const r = w.receiver()
  await r.tick()
  w.get().busy = true
  await r.tick()
  const pollBodies = of(w.sent, 'poll').map(one => one.body)
  expect(pollBodies).toHaveLength(2)
  for (const body of pollBodies) expect('turnRunning' in body).toBe(false)
  expect(of(w.sent, 'register')).toHaveLength(1)
})
