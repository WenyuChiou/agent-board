import { parseQuestions, questionsJson, questionsPath } from '../hooks/questions'
import { addressFileName, addressKey } from '../hooks/receiver'
import { sha256 } from '../hooks/sha256'
import { engineBeneath, expect, FILE, outside, SESSION, start, test } from './pane-helpers'
import type { World } from './pane-helpers'

const NONCE = 'a1b2c3'
const WORDS = 'the message text from the board'
const PROMPT = `Agent Board message\nStart your reply with the line ACK ${NONCE}, then carry on.\n<<<AB-${NONCE}\n${WORDS}\nAB-${NONCE}>>>`
const ADDRESS = `/home/me/.cache/agent-board/${addressFileName(addressKey(FILE) ?? '')}`

const hub = (on: Parameters<Parameters<typeof test>[1]>[1], world: World, messages: unknown[] = [{ id: 'AB-1', nonce: NONCE, prompt: PROMPT }]) => {
  world.files.set(ADDRESS, JSON.stringify({ pid: 1, port: 4100, url: 'http://127.0.0.1:4100/?t=token1', path: FILE, built: '' }))
  const sent: Array<{ action: string; body: Record<string, unknown>; token: unknown }> = []
  const queue: unknown[] = [...messages]
  const submitted: Array<Record<string, unknown>> = []
  world.isAddressOwn ??= true
  on('http.fetch', ($, e) => {
    const action = e.url.split('/').at(-1) ?? ''
    const body = JSON.parse(String(e.init?.body)) as Record<string, unknown>
    sent.push({ action, body, token: (e.init?.headers as Record<string, string> | undefined)?.['x-board-token'] })
    const json = action === 'register' ? { id: 'c1', secret: 's1', leaseMs: 15000 }
      : action === 'poll' ? { messages: body.receive === true ? queue.splice(0, 1) : [], leaseMs: 15000 }
      : { ok: true }
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(json) } }
  })
  on('prompt.submit', ($, e) => {
    submitted.push({ ...e })
    return { text: e.text }
  })
  return { sent, submitted, queue }
}

test('a board message runs as one turn whose words and reply stay out of the board', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: false, reply: () => 'TITLE: x\nCONTEXT: -\nDONE: leaked\nNEXT: -\nASK: -' }
  const clock = engineBeneath(on, world)
  outside(on, world)
  const { sent, submitted } = hub(on, world)
  await start($, 'first task')
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(2100)
  expect(sent[0]?.action).toBe('register')
  expect(sent[0]?.token).toBe('token1')
  expect(sent[0]?.body).toMatchObject({ agent: 'claude', session: SESSION, scope: 'session', turn: 'session' })
  expect(submitted.length).toBe(1)
  expect(submitted[0]?.text).toBe(PROMPT)
  expect(submitted[0]?.asUser).toBeUndefined()
  await $.turn.start({ text: PROMPT, turnId: 'd1' })
  await $.turn.complete({ answer: `ACK ${NONCE}\nThe reply body. Which one do you want?`, durationMs: 1, isAborted: false, turnId: 'd1', reason: 'answer' })
  await clock.advance(10)
  expect(sent.filter(one => one.action === 'receipt').map(one => one.body.status)).toEqual(['accepted', 'acknowledged'])
  expect(sent.find(one => one.body.status === 'acknowledged')?.body.reply).toBe(`ACK ${NONCE}`)
  const board = [...world.files.entries()].filter(([path]) => path !== ADDRESS).map(([, text]) => text).join('\n')
  for (const leak of [WORDS, 'The reply body', 'Which one do you want', NONCE]) expect(board).not.toContain(leak)
  expect(JSON.stringify(sent)).not.toContain('The reply body')
})

test('a board message whose reply ends on a question waits on you in a session with a Task list, without the ACK or the message words', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: true }
  const clock = engineBeneath(on, world)
  outside(on, world)
  const { submitted } = hub(on, world)
  await start($, 'name the pets')
  await $.tool.call({ tool: 'TaskCreate', subject: 'Pick a fish name', description: '' })
  await $.tool.call({ tool: 'TaskUpdate', taskId: '1', status: 'completed' })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(2100)
  expect(submitted.length).toBe(1)
  await $.turn.start({ text: PROMPT, turnId: 'd1' })
  await $.turn.complete({ answer: `ACK ${NONCE}\nShould I pick a third name?`, durationMs: 1, isAborted: false, turnId: 'd1', reason: 'answer' })
  await clock.advance(2100)
  const board = world.files.get(FILE) ?? ''
  expect(board).toContain('- [?] Should I pick a third name?')
  for (const leak of [WORDS, NONCE, 'ACK']) expect(board).not.toContain(leak)
})

test('a board message whose reply ends on a question waits on you in a session without a Task list, on an existing summary row', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: false, reply: () => 'TITLE: Pick the pets\nCONTEXT: -\nDONE: Picked a fish name\nNEXT: -\nASK: -' }
  const clock = engineBeneath(on, world)
  outside(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  const { sent, submitted } = hub(on, world)
  await start($, 'name the pets')
  await $.tool.call({ tool: 'Edit', file_path: '/synthetic/pets', old_string: 'a', new_string: 'b' })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(2100)
  expect(submitted.length).toBe(1)
  expect(world.files.get(FILE) ?? '').toContain('Picked a fish name')
  await $.turn.start({ text: PROMPT, turnId: 'd1' })
  await $.turn.complete({ answer: `ACK ${NONCE}\nShould I pick a third name?`, durationMs: 1, isAborted: false, turnId: 'd1', reason: 'answer' })
  await clock.advance(2100)
  expect(sent.filter(one => one.action === 'receipt').map(one => one.body.status)).toEqual(['accepted', 'acknowledged'])
  expect(sent.find(one => one.body.status === 'acknowledged')?.body.reply).toBe(`ACK ${NONCE}`)
  const board = world.files.get(FILE) ?? ''
  expect(board).toContain('Picked a fish name')
  expect(board).toContain('- [?] Should I pick a third name?')
  for (const leak of [WORDS, NONCE, 'ACK']) expect(board).not.toContain(leak)
  const ledger = parseQuestions(world.files.get(questionsPath(FILE)) ?? '')
  const unresolved = ledger?.records.filter(one => one.isUnresolved) ?? []
  expect(unresolved).toHaveLength(1)
  expect(unresolved[0]?.words).toBe('Should I pick a third name?')
})

// #2015: an answer pressed on the board names its question (the ledger record the page answered), and only that
// question settles once Claude acknowledges it, as a reply typed in the session settles it. A board message that
// names no waiting question, an unacknowledged answer or a stopped turn leaves the question waiting.
const SECOND = 'd4e5f6'
const ANSWER = `Agent Board message\nStart your reply with the line ACK ${SECOND}, then carry on.\n<<<AB-${SECOND}\nBlue\nAB-${SECOND}>>>`
type Engine = Parameters<Parameters<typeof test>[1]>[0]
type On = Parameters<Parameters<typeof test>[1]>[1]
const askedOnTheBoard = async ($: Engine, on: On, second: (question: string) => Record<string, unknown>, before?: (world: World, clock: ReturnType<typeof engineBeneath>) => Promise<void>) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: false, reply: () => 'TITLE: Pick a colour\nCONTEXT: -\nDONE: Ran the check\nNEXT: -\nASK: -' }
  const clock = engineBeneath(on, world)
  outside(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  const { sent, submitted, queue } = hub(on, world)
  await start($, 'pick a colour')
  await $.tool.call({ tool: 'Edit', file_path: '/synthetic/colour', old_string: 'a', new_string: 'b' })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(2100)
  await $.turn.start({ text: PROMPT, turnId: 'd1' })
  await $.turn.complete({ answer: `ACK ${NONCE}\nBlue or green?`, durationMs: 1, isAborted: false, turnId: 'd1', reason: 'answer' })
  await clock.advance(2100)
  expect(world.files.get(FILE) ?? '').toContain('- [?] Blue or green?')
  const waiting = parseQuestions(world.files.get(questionsPath(FILE)) ?? '')?.records.filter(one => one.isUnresolved === true) ?? []
  expect(waiting.length).toBe(1)
  if (before !== undefined) await before(world, clock)
  queue.push(second(waiting[0]?.id ?? ''))
  await clock.advance(2100)
  expect(submitted.length).toBe(2)
  await $.turn.start({ text: ANSWER, turnId: 'd2' })
  return { world, clock, sent }
}
const answering = (answers: string) => (): Record<string, unknown> => ({ id: 'AB-2', nonce: SECOND, prompt: ANSWER, answers })

test('a board answer Claude acknowledges settles the question it answers, as a typed reply does', async ($, on) => {
  const { world, clock, sent } = await askedOnTheBoard($, on, question => ({ id: 'AB-2', nonce: SECOND, prompt: ANSWER, answers: question }))
  await $.turn.complete({ answer: `ACK ${SECOND}\nBlue it is.`, durationMs: 1, isAborted: false, turnId: 'd2', reason: 'answer' })
  await clock.advance(2100)
  expect(sent.filter(one => one.action === 'receipt' && one.body.id === 'AB-2').map(one => one.body.status)).toEqual(['accepted', 'acknowledged'])
  const board = world.files.get(FILE) ?? ''
  expect(board).not.toContain('- [?] Blue or green?')
  expect(board).toContain('- [x] Blue or green?')
  for (const leak of ['Blue it is', SECOND, 'ACK']) expect(board).not.toContain(leak)
})

// #2015 review (codex_894): a board answer can name another session's ledger record whose question token matches this
// session's task (both task 1, same revision). Only this session's own record settles its question.
test('a board answer naming another session\'s question with the same token settles nothing here', async ($, on) => {
  let other = ''
  let producer = ''
  const { world, clock } = await askedOnTheBoard($, on, () => answering(other)(), async world => {
    const ledger = parseQuestions(world.files.get(questionsPath(FILE)) ?? '')
    const own = ledger?.records.find(one => one.isUnresolved === true)
    expect(own?.source?.kind).toBe('own')
    if (ledger === null || own === undefined || own.source === undefined) return
    // Another session's record: its own scope, session and id, the same question token.
    const session = 'feedf00d'
    const scope = own.scope.replace(JSON.stringify(own.source.session), JSON.stringify(session))
    other = `question:${sha256(JSON.stringify([scope, own.words, own.occurrence, own.copies, own.incarnation]))}:${ledger.next}`
    producer = own.producer ?? ''
    const data = { ...JSON.parse(own.source.data) as Record<string, unknown>, sessionId: 'synthetic-other-session' }
    const theirs = { ...own, id: other, scope, source: { ...own.source, session, data: JSON.stringify(data) } }
    world.files.set(questionsPath(FILE), questionsJson({ ...ledger, next: ledger.next + 1, records: [...ledger.records, theirs] }))
  })
  await $.turn.complete({ answer: `ACK ${SECOND}\nBlue it is.`, durationMs: 1, isAborted: false, turnId: 'd2', reason: 'answer' })
  await clock.advance(2100)
  const theirs = parseQuestions(world.files.get(questionsPath(FILE)) ?? '')?.records.find(one => one.id === other)
  expect(theirs?.isUnresolved).toBe(true)
  expect(theirs?.producer).toBe(producer)
  expect(producer).not.toBe('')
  expect(world.files.get(FILE) ?? '').toContain('- [?] Blue or green?')
})

// #2015 review (codex_894): the ledger is there but cannot be read when the acknowledged answer's turn ends. The answer is
// held, and the question settles at a later poll once the ledger reads.
test('a board answer whose ledger cannot be read when its turn ends settles its question once the ledger reads again', async ($, on) => {
  const { world, clock } = await askedOnTheBoard($, on, question => answering(question)())
  world.unreadable = new Set([questionsPath(FILE)])
  await $.turn.complete({ answer: `ACK ${SECOND}\nBlue it is.`, durationMs: 1, isAborted: false, turnId: 'd2', reason: 'answer' })
  await clock.advance(2100)
  expect(world.files.get(FILE) ?? '').toContain('- [?] Blue or green?')
  world.unreadable = new Set()
  await clock.advance(2100)
  const board = world.files.get(FILE) ?? ''
  expect(board).not.toContain('- [?] Blue or green?')
  expect(board).toContain('- [x] Blue or green?')
})

// #2015 review (codex_894), case row 15: the person answers A by typing, Claude then asks B, and only then a board answer
// to A, queued meanwhile, is delivered and acknowledged. A's record no longer waits, so B stays waiting.
test('a queued board answer to a question a typed reply already settled leaves the newer question waiting', async ($, on) => {
  const { world, clock } = await askedOnTheBoard($, on, question => answering(question)(), async (world, clock) => {
    world.reply = () => 'TITLE: Pick a colour\nCONTEXT: -\nDONE: Painted it green\nNEXT: -\nASK: Light or dark green?'
    await $.turn.start({ text: 'green', turnId: 't2' })
    await $.tool.call({ tool: 'Edit', file_path: '/synthetic/colour', old_string: 'b', new_string: 'c' })
    await $.turn.complete({ answer: 'Green it is. Light or dark green?', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
    await clock.advance(2100)
    const board = world.files.get(FILE) ?? ''
    expect(board).not.toContain('- [?] Blue or green?')
    expect(board).toContain('- [?] Light or dark green?')
  })
  await $.turn.complete({ answer: `ACK ${SECOND}\nNoted.`, durationMs: 1, isAborted: false, turnId: 'd2', reason: 'answer' })
  await clock.advance(2100)
  expect(world.files.get(FILE) ?? '').toContain('- [?] Light or dark green?')
})

test('a board answer whose reply asks a new question settles the old one and leaves the new one waiting', async ($, on) => {
  const { world, clock } = await askedOnTheBoard($, on, question => ({ id: 'AB-2', nonce: SECOND, prompt: ANSWER, answers: question }))
  await $.turn.complete({ answer: `ACK ${SECOND}\nBlue it is. Light or dark blue?`, durationMs: 1, isAborted: false, turnId: 'd2', reason: 'answer' })
  await clock.advance(2100)
  const board = world.files.get(FILE) ?? ''
  expect(board).not.toContain('- [?] Blue or green?')
  expect(board).toContain('- [?] Light or dark blue?')
})

test('a reply typed during a board answer\'s turn and its ACK settle the question once', async ($, on) => {
  const { world, clock } = await askedOnTheBoard($, on, question => answering(question)())
  await $.prompt.submit({ text: 'blue, please', origin: { kind: 'composer' }, wait: false })
  await $.turn.complete({ answer: `ACK ${SECOND}\nBlue it is.`, durationMs: 1, isAborted: false, turnId: 'd2', reason: 'answer' })
  await clock.advance(2100)
  const board = world.files.get(FILE) ?? ''
  expect(board).not.toContain('- [?] Blue or green?')
  expect(board.split('- [x] Blue or green?').length).toBe(2)
})

test('a reply typed during an unacknowledged board answer settles the question at the next report', async ($, on) => {
  const { world, clock } = await askedOnTheBoard($, on, question => answering(question)())
  await $.prompt.submit({ text: 'blue, please', origin: { kind: 'composer' }, wait: false })
  await $.turn.complete({ answer: 'Blue it is.', durationMs: 1, isAborted: false, turnId: 'd2', reason: 'answer' })
  await clock.advance(2100)
  expect(world.files.get(FILE) ?? '').toContain('- [?] Blue or green?')
  await $.turn.start({ text: 'blue, please', turnId: 't3' })
  await $.tool.call({ tool: 'Edit', file_path: '/synthetic/colour', old_string: 'b', new_string: 'c' })
  await $.turn.complete({ answer: 'Painted it blue.', durationMs: 1, isAborted: false, turnId: 't3', reason: 'answer' })
  await clock.advance(2100)
  expect(world.files.get(FILE) ?? '').not.toContain('- [?] Blue or green?')
})

// Each title is written out in its `test` call, so the case table and fail-first find it by name.
const staysWaiting = (second: (question: string) => Record<string, unknown>, answer: string, isAborted: boolean) =>
  async ($: Engine, on: On) => {
    const { world, clock } = await askedOnTheBoard($, on, second)
    await $.turn.complete({ answer, durationMs: 1, isAborted, turnId: 'd2', reason: 'answer' })
    await clock.advance(2100)
    expect(world.files.get(FILE) ?? '').toContain('- [?] Blue or green?')
  }
test('a board message that answers no question leaves the question waiting after Claude acknowledges it', staysWaiting(() => ({ id: 'AB-2', nonce: SECOND, prompt: ANSWER }), `ACK ${SECOND}\nNoted.`, false))
test('a board answer naming a question the ledger does not hold settles nothing', staysWaiting(answering(`question:${'0'.repeat(64)}:9`), `ACK ${SECOND}\nNoted.`, false))
test('a board answer whose turn is stopped leaves the question waiting', staysWaiting(question => answering(question)(), `ACK ${SECOND}\nBlue`, true))
test('a board answer Claude does not acknowledge leaves the question waiting', staysWaiting(question => answering(question)(), 'Blue it is.', false))

test('a busy session keeps its address and does not take a message until its turn ends', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: false }
  const clock = engineBeneath(on, world)
  outside(on, world)
  const { sent, submitted } = hub(on, world)
  await start($, 'long task')
  await clock.advance(2100)
  expect(sent.filter(one => one.action === 'poll').at(-1)?.body.receive).toBe(false)
  expect(submitted.length).toBe(0)
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(2100)
  expect(submitted.length).toBe(1)
})

test('an address folder this account cannot show is its own gives no connection', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: false, isAddressOwn: false }
  const clock = engineBeneath(on, world)
  outside(on, world)
  const { sent } = hub(on, world)
  await start($, 'task')
  await clock.advance(2100)
  expect(sent.length).toBe(0)
})

test('the ACK of a main step counts when the turn ends on other words, and a subagent step does not', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: false }
  const clock = engineBeneath(on, world)
  outside(on, world)
  const { sent } = hub(on, world)
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: `ACK ${NONCE}`, toolUses: [], stopReason: 'tool_use', usage: null } as never
  })
  const step = async (agentId?: string): Promise<void> => {
    const stream = $.turn.step({ turnId: 'd1', index: 0, model: 'm', messageCount: 1, ...(agentId === undefined ? {} : { agentId }) })
    while (!(await stream.next()).done);
  }
  await start($, 'first task')
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(2100)
  await $.turn.start({ text: PROMPT, turnId: 'd1' })
  await step('a subagent')
  await step()
  await $.turn.complete({ answer: 'All the tests pass.', durationMs: 1, isAborted: false, turnId: 'd1', reason: 'answer' })
  await clock.advance(10)
  expect(sent.find(one => one.body.status === 'acknowledged')?.body.reply).toBe(`ACK ${NONCE}`)
})

test('a subagent step alone does not acknowledge a delivery', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: false }
  const clock = engineBeneath(on, world)
  outside(on, world)
  const { sent } = hub(on, world)
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: `ACK ${NONCE}`, toolUses: [], stopReason: 'tool_use', usage: null } as never
  })
  await start($, 'first task')
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(2100)
  await $.turn.start({ text: PROMPT, turnId: 'd1' })
  const stream = $.turn.step({ turnId: 'd1', index: 0, model: 'm', messageCount: 1, agentId: 'a subagent' })
  while (!(await stream.next()).done);
  await $.turn.complete({ answer: 'All the tests pass.', durationMs: 1, isAborted: false, turnId: 'd1', reason: 'answer' })
  await clock.advance(10)
  expect(sent.find(one => one.body.status === 'uncertain')?.body.error).toBe('ACK_MISSING')
})

test('after a /clear the session goes on receiving, and after an exit it does not', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: false }
  const clock = engineBeneath(on, world)
  outside(on, world)
  const { sent } = hub(on, world)
  await start($, 'task')
  await clock.advance(2100)
  expect(sent.filter(one => one.action === 'register').length).toBe(1)
  await $.session.end({ reason: 'clear', sessionId: SESSION, resume: { sessionId: SESSION } as never })
  await clock.advance(2100)
  expect(sent.filter(one => one.action === 'disconnect').length).toBe(1)
  expect(sent.filter(one => one.action === 'register').length).toBe(2)
  await $.session.end({ reason: 'prompt_input_exit', sessionId: SESSION, resume: { sessionId: SESSION } as never })
  const count = sent.length
  await clock.advance(6100)
  expect(sent.filter(one => one.action === 'disconnect').length).toBe(2)
  expect(sent.length - count).toBe(0)
})

test('a print-mode session does not register with the board', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: false }
  const clock = engineBeneath(on, world)
  outside(on, world)
  const { sent } = hub(on, world)
  await $.session.start({ cwd: '/w/api-gateway', surface: null, isInteractive: false })
  await clock.advance(6100)
  expect(sent.length).toBe(0)
})
