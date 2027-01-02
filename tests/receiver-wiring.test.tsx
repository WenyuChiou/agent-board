import { parseQuestions, questionsJson, questionsPath } from '../hooks/questions'
import type { QuestionRecord } from '../hooks/questions'
import { queueMessage, SURFACE_IDS } from '../hooks/messaging'
import { addressFileName, addressKey } from '../hooks/receiver'
import { sha256 } from '../hooks/sha256'
import { engineBeneath, expect, FILE, installedBoard, LIVE_SCRIPT, outside, PANE, PROPS, SESSION, start, test } from './pane-helpers'
import type { World } from './pane-helpers'
import type { ProgressMirror } from '../types'

const NONCE = 'a1b2c3'
const WORDS = 'the message text from the board'
const PROMPT = `Agent Board message\nStart your reply with the line ACK ${NONCE}, then carry on.\n<<<AB-${NONCE}\n${WORDS}\nAB-${NONCE}>>>`
const ADDRESS = `/home/me/.cache/agent-board/${addressFileName(addressKey(FILE) ?? '')}`

const hub = (on: Parameters<Parameters<typeof test>[1]>[1], world: World, messages: unknown[] = [{ id: 'AB-1', nonce: NONCE, prompt: PROMPT }], isSaved: (body: Record<string, unknown>) => boolean = () => true) => {
  world.files.set(ADDRESS, JSON.stringify({ pid: 1, port: 4100, url: 'http://127.0.0.1:4100/?t=token1', path: FILE, built: '' }))
  const sent: Array<{ action: string; body: Record<string, unknown>; token: unknown }> = []
  const queue: unknown[] = [...messages]
  const submitted: Array<Record<string, unknown>> = []
  world.isAddressOwn ??= true
  on('http.fetch', ($, e) => {
    const action = e.url.split('/').at(-1) ?? ''
    const body = JSON.parse(String(e.init?.body)) as Record<string, unknown>
    sent.push({ action, body, token: (e.init?.headers as Record<string, string> | undefined)?.['x-board-token'] })
    if (action === 'receipt' && !isSaved(body)) return { value: { status: 503, ok: false, headers: {}, text: JSON.stringify({ error: 'MESSAGE_STORE_BUSY' }) } }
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

// An AI's message stands between marker lines with a number of their own, not the ACK's (#2910). The session has a summary row, so
// a turn taken for its own would be summed up into it.
test('a message of another AI runs as one turn whose words and reply stay out of the board, and its ACK goes back (#2910)', async ($, on) => {
  const frame = '0123456789abcdef0123456789abcdef'
  const prompt = `Agent Board message from another agent's session (codex), not from the person.\nReply first with this line alone: ACK ${NONCE}\n<<<AB-${frame}\nthe question of the other AI\nAB-${frame}>>>`
  const asked: string[] = []
  const world: World = { files: new Map(), mtime: 1, hasTasks: false, reply: text => { asked.push(text); return 'TITLE: Pick the pets\nCONTEXT: -\nDONE: Picked a fish name\nNEXT: -\nASK: -' } }
  const clock = engineBeneath(on, world)
  outside(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  const { sent, submitted } = hub(on, world, [{ id: 'AB-1', nonce: NONCE, prompt }])
  await start($, 'name the pets')
  await $.tool.call({ tool: 'Edit', file_path: '/synthetic/pets', old_string: 'a', new_string: 'b' })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(2100)
  expect(submitted.map(one => one.text)).toEqual([prompt])
  expect(world.files.get(FILE) ?? '').toContain('Picked a fish name')
  await $.turn.start({ text: prompt, turnId: 'd1' })
  await $.turn.complete({ answer: `ACK ${NONCE}\nThe answer to the other AI.`, durationMs: 1, isAborted: false, turnId: 'd1', reason: 'answer' })
  await clock.advance(2100)
  const board = [...world.files.entries()].filter(([path]) => path !== ADDRESS).map(([, text]) => text).join('\n')
  for (const leak of ['the question of the other AI', 'The answer to the other AI', NONCE, frame]) {
    expect(board).not.toContain(leak)
    expect(asked.join('\n')).not.toContain(leak)
  }
  expect(sent.filter(one => one.action === 'receipt').map(one => one.body.status)).toEqual(['accepted', 'acknowledged'])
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
const askedOnTheBoard = async ($: Engine, on: On, second: (question: string) => Record<string, unknown>, before?: (world: World, clock: ReturnType<typeof engineBeneath>) => Promise<void>, hasDoneList = false) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: hasDoneList, reply: () => 'TITLE: Pick a colour\nCONTEXT: -\nDONE: Ran the check\nNEXT: -\nASK: -' }
  const clock = engineBeneath(on, world)
  outside(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  const { sent, submitted, queue } = hub(on, world)
  await start($, 'pick a colour')
  await $.tool.call({ tool: 'Edit', file_path: '/synthetic/colour', old_string: 'a', new_string: 'b' })
  if (hasDoneList) {
    await $.tool.call({ tool: 'TaskCreate', subject: 'Mix the base', description: '' })
    await $.tool.call({ tool: 'TaskUpdate', taskId: '1', status: 'completed' })
  }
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

test('the next closing question after an answer from the board shows in its own words when the Task list is done (#2922)', async ($, on) => {
  const { world, clock } = await askedOnTheBoard($, on, question => answering(question)(), undefined, true)
  await $.turn.complete({ answer: `ACK ${SECOND}\nBlue it is. How large should it be?`, durationMs: 1, isAborted: false, turnId: 'd2', reason: 'answer' })
  await clock.advance(2100)
  expect((world.files.get(FILE) ?? '').split('\n').filter(line => /^- \[.\]/.test(line))).toEqual(['- [x] Mix the base', '- [?] How large should it be?'])
})

test('a question that the app’s question box asks in a turn of a board message stays when the summary of the turn before comes late (#2506)', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: false, reply: () => 'TITLE: Pick a colour\nCONTEXT: -\nDONE: Opened the file\nNEXT: -\nASK: -' }
  const clock = engineBeneath(on, world)
  outside(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  on('tool.call', { tool: 'mcp__ccd_turn__wrap_up' }, () => ({ result: 'The box shows your question.' }))
  hub(on, world)
  await start($, 'pick a colour')
  await $.tool.call({ tool: 'Edit', file_path: '/synthetic/colour', old_string: 'a', new_string: 'b' })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(2100)
  let release = (): void => undefined
  const reached = new Promise<void>(resolve => {
    world.holdComplete = { reached: resolve, release: new Promise<void>(letGo => { release = letGo }) }
  })
  await $.turn.start({ text: 'go on', turnId: 't2' })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
  await clock.advance(2100)
  await reached
  await $.turn.start({ text: PROMPT, turnId: 'd1' })
  await $.tool.call({ tool: 'mcp__ccd_turn__wrap_up', recap: 'SYNTHETIC-RECAP', ask: 'Blue or green?' } as never)
  await $.turn.complete({ answer: `ACK ${NONCE}\nI looked.`, durationMs: 1, isAborted: false, turnId: 'd1', reason: 'answer' })
  const lines = (): string[] => (world.files.get(FILE) ?? '').split('\n').filter(line => /^- \[\?\]/.test(line))
  const asked = lines()
  expect(asked.length).toBe(1)
  expect(asked[0]).toContain('Blue or green?')
  world.reply = () => 'TITLE: Pick a colour\nCONTEXT: -\nDONE: Ran the check\nNEXT: -\nASK: Which shop?'
  release()
  await clock.advance(2100)
  expect(lines()).toEqual(asked)
  expect(world.files.get(FILE) ?? '').toContain('- [x] Ran the check')
})

test('a question box in a turn of a board message leaves the first summary of a session without a card its question (#2506, guard)', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: false, reply: () => 'TITLE: Pick a colour\nCONTEXT: -\nDONE: Opened the file\nNEXT: -\nASK: -' }
  const clock = engineBeneath(on, world)
  outside(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  on('tool.call', { tool: 'mcp__ccd_turn__wrap_up' }, () => ({ result: 'The box shows your question.' }))
  hub(on, world)
  await start($, 'pick a colour')
  let release = (): void => undefined
  const reached = new Promise<void>(resolve => {
    world.holdComplete = { reached: resolve, release: new Promise<void>(letGo => { release = letGo }) }
  })
  await $.tool.call({ tool: 'Edit', file_path: '/synthetic/colour', old_string: 'a', new_string: 'b' })
  await $.turn.complete({ answer: 'Opened it. Blue or green?', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(2100)
  await reached
  await $.turn.start({ text: PROMPT, turnId: 'd1' })
  await $.tool.call({ tool: 'mcp__ccd_turn__wrap_up', recap: 'SYNTHETIC-RECAP', ask: 'Which shop?' } as never)
  await $.turn.complete({ answer: `ACK ${NONCE}\nI looked.`, durationMs: 1, isAborted: false, turnId: 'd1', reason: 'answer' })
  release()
  await clock.advance(2100)
  const lines = (world.files.get(FILE) ?? '').split('\n').filter(line => /^- \[.\]/.test(line))
  expect(lines).toContain('- [x] Opened the file')
  const asks = lines.filter(line => line.startsWith('- [?]'))
  expect(asks).toHaveLength(1)
  expect(asks[0]).toContain('Blue or green?')
})

// #2302: the board's message store says which question an answer was sent for, and the pane reads it every 5 s. Claude
// takes the answer within 2 s, so for a while the pane still offered a question that was being worked on.
const STORE = `/home/me/.cache/agent-board/agent-board-${sha256(FILE).slice(0, 16)}-messages/messages.json`
const storeWith = (question: string, change: { status: 'accepted' | 'uncertain'; error?: string }): string => {
  const at = Date.parse('2026-10-16T12:00:00.000Z')
  const to = { id: 'c1', agent: 'claude', session: SESSION, surface: SURFACE_IDS.claude, turn: 'session' as const, scope: 'session' as const, expires: at + 24 * 3_600_000 }
  const { state } = queueMessage({ messages: [] }, { id: 'AB-2', text: 'Blue', target: to.id, turn: 'session', answers: question }, 'board', to, at)
  return JSON.stringify({ version: 2, ...state, messages: state.messages.map(one => ({ ...one, claimed: 1, hasAccepted: true, ...change })) })
}
const offered = async ($: Engine): Promise<string[]> => {
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop', props: PROPS })
  try {
    return [...await ui.findAll({ type: 'Button' }), ...await ui.findAll({ type: 'Input' })].map(one => String(one.key ?? '')).filter(key => key.startsWith('mine::'))
  } finally { await ui.unmount() }
}
const ANSWERS = ['mine::auto-question::Blue', 'mine::auto-question::green', 'mine::auto-question::hide', 'mine::auto-question::reply']

test('the pane stops offering a question as soon as Claude works on its board answer, and offers it again when that turn does not settle it', async ($, on) => {
  let before: string[] = []
  let asked = ''
  const { world, clock } = await askedOnTheBoard($, on, question => {
    asked = question
    return answering(question)()
  }, async (held, time) => {
    // A look at the store is just over (one each 5 s, the last at 5.0 s), so the next one is almost 5 s away.
    await time.advance(1000)
    before = await offered($)
    const waiting = parseQuestions(held.files.get(questionsPath(FILE)) ?? '')?.records.find(one => one.isUnresolved === true)
    held.files.set(STORE, storeWith(waiting?.id ?? '', { status: 'accepted' }))
  })
  expect(before).toEqual(ANSWERS)
  await clock.advance(10)
  expect(await offered($)).toEqual([])
  world.files.set(STORE, storeWith(asked, { status: 'uncertain', error: 'ACK_MISSING' }))
  world.mtime += 1
  await $.turn.complete({ answer: 'Blue it is.', durationMs: 1, isAborted: false, turnId: 'd2', reason: 'answer' })
  await clock.advance(5100)
  expect(await offered($)).toEqual(ANSWERS)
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

// Rows 3, 4 and 8 to 11 of the case table: the ledger record a board answer names, as the session reads it when the
// turn ends. A record this session's last pass has not held is made here: the waiting record under a new incarnation,
// changed as the test needs, written to disk only once the answer's turn is running, after the last pass.
const FIRST_UNHELD = 900
type Unheld = { id: string; write: () => void }
const unheld = (world: World, change: (own: QuestionRecord) => QuestionRecord): Unheld => {
  const ledger = parseQuestions(world.files.get(questionsPath(FILE)) ?? '')
  const own = ledger?.records.find(one => one.isUnresolved === true)
  if (own === undefined) throw new Error('no waiting record')
  const record = change({ ...own, incarnation: 'synthetic-unheld' })
  const id = `question:${sha256(JSON.stringify([record.scope, record.words, record.occurrence, record.copies, record.incarnation]))}:${FIRST_UNHELD}`
  return {
    id,
    write: () => {
      const now = parseQuestions(world.files.get(questionsPath(FILE)) ?? '')
      if (now === null) throw new Error('no ledger')
      world.files.set(questionsPath(FILE), questionsJson({ ...now, next: Math.max(now.next, FIRST_UNHELD + 1), records: [...now.records, { ...record, id }] }))
    },
  }
}
const askedWithUnheld = async ($: Engine, on: On, change: (own: QuestionRecord) => QuestionRecord) => {
  const held: { plan?: Unheld } = {}
  const asked = await askedOnTheBoard($, on, () => ({ id: 'AB-2', nonce: SECOND, prompt: ANSWER, answers: held.plan?.id ?? '' }), async world => { held.plan = unheld(world, change) })
  held.plan?.write()
  return asked
}
const blockNaming = (own: QuestionRecord, resume: string | null): QuestionRecord => ({
  ...own,
  source: { ...own.source!, kind: 'block', data: JSON.stringify({ auto: { session: own.source!.session, agent: 'claude', state: 'waiting', updated: 1, resume, dir: null, pr: null, ci: null }, steps: ['waiting'] }) },
})
const OTHER_SESSION = '2be48af2-ffff-4fff-8fff-ffffffffffff'
const ACKED = `ACK ${SECOND}\nBlue it is.`
const finish = async ($: Engine, clock: ReturnType<typeof engineBeneath>, answer = ACKED) => {
  await $.turn.complete({ answer, durationMs: 1, isAborted: false, turnId: 'd2', reason: 'answer' })
  await clock.advance(1)
}
const isSettled = (world: World): boolean => !(world.files.get(FILE) ?? '').includes('- [?] Blue or green?') && (world.files.get(FILE) ?? '').includes('- [x] Blue or green?')

test('a board answer settles its question after a peer\'s pass rewrote the record\'s source as a block', async ($, on) => {
  const { world, clock } = await askedWithUnheld($, on, own => blockNaming(own, SESSION))
  await finish($, clock)
  expect(isSettled(world)).toBe(true)
})

test('a board answer naming a record of a session with the same first eight characters settles nothing here', async ($, on) => {
  const { world, clock } = await askedWithUnheld($, on, own => ({ ...own, source: { ...own.source!, data: JSON.stringify({ ...JSON.parse(own.source!.data) as Record<string, unknown>, sessionId: OTHER_SESSION, resume: OTHER_SESSION }) } }))
  await finish($, clock)
  await clock.advance(2100)
  expect(world.files.get(FILE) ?? '').toContain('- [?] Blue or green?')
})

// #2015 review (codex_894), rows 7 to 9: the disk ledger cannot be used when the acknowledged answer's turn ends. This
// session's last pass holds the record, so the question settles at that turn end, with nothing held for a later poll.
test('a board answer whose ledger cannot be read when its turn ends settles its question from the ledger this session last passed', async ($, on) => {
  const { world, clock } = await askedOnTheBoard($, on, question => answering(question)())
  world.unreadable = new Set([questionsPath(FILE)])
  await finish($, clock)
  expect(isSettled(world)).toBe(true)
})

test('a board answer whose ledger file is missing when its turn ends still settles its question', async ($, on) => {
  const { world, clock } = await askedOnTheBoard($, on, question => answering(question)())
  world.files.delete(questionsPath(FILE))
  await finish($, clock)
  expect(isSettled(world)).toBe(true)
})

// An engine starts once per test, so the two shapes of a ledger that does not parse are two tests.
const settlesFromMemory = (text: string) => async ($: Engine, on: On) => {
  const { world, clock } = await askedOnTheBoard($, on, question => answering(question)())
  world.files.set(questionsPath(FILE), text)
  await finish($, clock)
  expect(isSettled(world)).toBe(true)
}
test('a board answer whose ledger is empty or torn when its turn ends still settles its question', settlesFromMemory('{"version":1,"next":'))
test('a board answer whose ledger is empty when its turn ends still settles its question', settlesFromMemory(''))

test('a board answer whose record this session has not passed settles once a retried read finds it', async ($, on) => {
  const { world, clock } = await askedWithUnheld($, on, own => own)
  const ledgerPath = questionsPath(FILE)
  // The first read of the ledger fails and the next one reads.
  let reads = 0
  world.beforeRead = path => {
    if (path !== ledgerPath) return
    reads += 1
    world.unreadable = reads === 1 ? new Set([ledgerPath]) : new Set()
  }
  await finish($, clock)
  expect(reads).toBeGreaterThan(1)
  expect(isSettled(world)).toBe(true)
})

test('a board answer whose record cannot be read at all leaves its question waiting and is not tried again', async ($, on) => {
  const { world, clock } = await askedWithUnheld($, on, own => own)
  world.unreadable = new Set([questionsPath(FILE)])
  await finish($, clock)
  expect(world.files.get(FILE) ?? '').toContain('- [?] Blue or green?')
  world.unreadable = new Set()
  await clock.advance(2100)
  await clock.advance(2100)
  expect(world.files.get(FILE) ?? '').toContain('- [?] Blue or green?')
  expect(world.files.get(FILE) ?? '').not.toContain('- [x] Blue or green?')
})

test('a board answer whose ledger cannot be read still records the follow-up question its reply asks', async ($, on) => {
  const { world, clock } = await askedOnTheBoard($, on, question => answering(question)())
  world.unreadable = new Set([questionsPath(FILE)])
  await finish($, clock, `ACK ${SECOND}\nBlue it is. Light or dark blue?`)
  const board = world.files.get(FILE) ?? ''
  expect(board).not.toContain('- [?] Blue or green?')
  expect(board).toContain('- [?] Light or dark blue?')
})

// Row 15 (#2015 review, codex_894): the board answer to A is queued while a turn runs. The person types a reply, Claude
// reports it and asks B on the same task (a newer revision), and only then is the queued answer delivered and acknowledged.
// A's record names the older asking, so B keeps waiting.
test('a queued board answer to an older asking of the same task leaves the newer question waiting', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: true }
  const clock = engineBeneath(on, world)
  outside(on, world)
  const { sent, submitted, queue } = hub(on, world, [])
  await start($, 'pick a colour')
  await $.tool.call({ tool: 'TaskCreate', subject: 'Blue or green?', description: '', metadata: { waiting: 'you', why: 'Pick one' } })
  await $.turn.complete({ answer: 'Waiting for your pick.', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(2100)
  expect(world.files.get(FILE) ?? '').toContain('- [?] Blue or green?')
  const first = parseQuestions(world.files.get(questionsPath(FILE)) ?? '')?.records.filter(one => one.isUnresolved === true) ?? []
  expect(first.length).toBe(1)
  // A turn runs, the board answer to A is queued, and only then does the person type a reply.
  await $.turn.start({ text: 'keep going', turnId: 't2' })
  queue.push({ id: 'AB-2', nonce: SECOND, prompt: ANSWER, answers: first[0]?.id })
  await $.prompt.submit({ text: 'green', origin: { kind: 'composer' }, wait: false })
  await $.tool.call({ tool: 'TaskUpdate', taskId: '1', subject: 'Light or dark green?', metadata: { waiting: 'you', why: 'Pick a shade' } })
  await $.turn.complete({ answer: 'Green noted.', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
  await clock.advance(2100)
  expect(world.files.get(FILE) ?? '').toContain('- [?] Light or dark green?')
  expect(submitted.length).toBe(2)
  await $.turn.start({ text: ANSWER, turnId: 'd2' })
  await $.turn.complete({ answer: `ACK ${SECOND}\nNoted.`, durationMs: 1, isAborted: false, turnId: 'd2', reason: 'answer' })
  await clock.advance(2100)
  expect(sent.filter(one => one.action === 'receipt' && one.body.id === 'AB-2').map(one => one.body.status)).toEqual(['accepted', 'acknowledged'])
  expect(world.files.get(FILE) ?? '').toContain('- [?] Light or dark green?')
  const records = parseQuestions(world.files.get(questionsPath(FILE)) ?? '')?.records ?? []
  expect(records.find(one => one.id === first[0]?.id)?.producer).not.toBe(records.find(one => one.isUnresolved === true)?.producer)
})

test('a queued board answer to a task rewritten to a new question with no new waiting leaves the new question waiting', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: true }
  const clock = engineBeneath(on, world)
  outside(on, world)
  const { sent, submitted, queue } = hub(on, world, [])
  await start($, 'pick a colour')
  await $.tool.call({ tool: 'TaskCreate', subject: 'Blue or green?', description: '', metadata: { waiting: 'you', why: 'Pick one' } })
  await $.turn.complete({ answer: 'Waiting for your pick.', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(2100)
  expect(world.files.get(FILE) ?? '').toContain('- [?] Blue or green?')
  const first = parseQuestions(world.files.get(questionsPath(FILE)) ?? '')?.records.filter(one => one.isUnresolved === true) ?? []
  expect(first.length).toBe(1)
  // The board answer to A is queued; then Claude rewrites the task to B without setting waiting again.
  await $.turn.start({ text: 'keep going', turnId: 't2' })
  queue.push({ id: 'AB-2', nonce: SECOND, prompt: ANSWER, answers: first[0]?.id })
  await $.prompt.submit({ text: 'green', origin: { kind: 'composer' }, wait: false })
  await $.tool.call({ tool: 'TaskUpdate', taskId: '1', subject: 'Light or dark green?', metadata: { why: 'Pick a shade' } })
  await $.turn.complete({ answer: 'Green noted.', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
  await clock.advance(2100)
  expect(world.files.get(FILE) ?? '').toContain('- [?] Light or dark green?')
  expect(submitted.length).toBe(2)
  await $.turn.start({ text: ANSWER, turnId: 'd2' })
  await $.turn.complete({ answer: `ACK ${SECOND}\nNoted.`, durationMs: 1, isAborted: false, turnId: 'd2', reason: 'answer' })
  await clock.advance(2100)
  expect(sent.filter(one => one.action === 'receipt' && one.body.id === 'AB-2').map(one => one.body.status)).toEqual(['accepted', 'acknowledged'])
  expect(world.files.get(FILE) ?? '').toContain('- [?] Light or dark green?')
  const records = parseQuestions(world.files.get(questionsPath(FILE)) ?? '')?.records ?? []
  expect(records.find(one => one.id === first[0]?.id)?.producer).not.toBe(records.find(one => one.isUnresolved === true)?.producer)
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

// Row 21: a question a turn summary made carries a revision of its own (#2106), so a board answer naming it settles it,
// as it does a question Claude asked through its Task list.
test('a board answer to a question a turn summary made settles it (#2106)', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: false, reply: () => 'TITLE: Pick a colour\nCONTEXT: -\nDONE: Ran the check\nNEXT: -\nASK: Blue or green?' }
  const clock = engineBeneath(on, world)
  outside(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  const { submitted, queue } = hub(on, world, [])
  await start($, 'pick a colour')
  await $.tool.call({ tool: 'Edit', file_path: '/synthetic/colour', old_string: 'a', new_string: 'b' })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(2100)
  expect(world.files.get(FILE) ?? '').toContain('- [?] Blue or green?')
  const waiting = parseQuestions(world.files.get(questionsPath(FILE)) ?? '')?.records.filter(one => one.isUnresolved === true) ?? []
  expect(waiting.length).toBe(1)
  queue.push({ id: 'AB-2', nonce: SECOND, prompt: ANSWER, answers: waiting[0]?.id })
  await clock.advance(2100)
  expect(submitted.length).toBe(1)
  await $.turn.start({ text: ANSWER, turnId: 'd2' })
  await $.turn.complete({ answer: `ACK ${SECOND}\nNoted.`, durationMs: 1, isAborted: false, turnId: 'd2', reason: 'answer' })
  await clock.advance(2100)
  expect(world.files.get(FILE) ?? '').toContain('- [x] Blue or green?')
  expect(world.files.get(FILE) ?? '').not.toContain('- [?] Blue or green?')
})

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

test('a plain -p session without desktop surface keeps isRun true, writes no block, and never registers', async ($, on) => {
  const shared: Record<string, unknown> = { autoConnectOff: true }
  const world: World = { files: new Map(), mtime: 1, hasTasks: false, surfaces: ['terminal'], shared }
  const clock = engineBeneath(on, world)
  outside(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  const { sent } = hub(on, world)
  await $.session.start({ cwd: '/w/api-gateway', surface: null, isInteractive: false })
  await $.turn.start({ text: 'Run check', turnId: 'p1' })
  await $.tool.call({ tool: 'Edit', file_path: '/w/api-gateway/a', old_string: '1', new_string: '2' })
  await clock.advance(5000)
  await $.turn.complete({ answer: 'Checked. Ship now?', durationMs: 1, isAborted: false, turnId: 'p1', reason: 'answer' })
  await clock.advance(6100)
  await $.session.end({ reason: 'prompt_input_exit', sessionId: SESSION, resume: { sessionId: SESSION } as never })
  expect((shared[`mirror:${SESSION}`] as ProgressMirror).isRun).toBe(true)
  expect(world.files.get(FILE) ?? '').toBe('')
  expect(sent.length).toBe(0)
})

test('an interactive terminal session still registers as Claude Code', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: false, surfaces: ['terminal'] }
  const clock = engineBeneath(on, world)
  outside(on, world)
  const { sent } = hub(on, world)
  await $.session.start({ cwd: '/w/api-gateway', surface: 'terminal', isInteractive: true })
  await clock.advance(2100)
  expect(sent.find(one => one.action === 'register')?.body.surface).toBe('Claude Code')
})

test('a Code tab desktop session starts the receiver as Claude Desktop Code and writes no-Task-list questions to the board', async ($, on) => {
  const shared: Record<string, unknown> = { autoConnectOff: true }
  const world: World = { files: new Map(), mtime: 1, hasTasks: false, surfaces: ['desktop'], shared, reply: () => 'TITLE: Code tab task\nCONTEXT: -\nDONE: Checked code\nNEXT: -\nASK: Ship now?' }
  const clock = engineBeneath(on, world)
  outside(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  const { sent } = hub(on, world)
  await $.session.start({ cwd: '/w/api-gateway', surface: 'desktop', isInteractive: false })
  await clock.advance(2100)
  expect(sent.find(one => one.action === 'register')?.body.surface).toBe('Claude Desktop Code')
  await $.turn.start({ text: 'Check the code', turnId: 't1' })
  expect((shared[`mirror:${SESSION}`] as ProgressMirror).isRun).toBeUndefined()
  await $.tool.call({ tool: 'Edit', file_path: '/w/api-gateway/a', old_string: '1', new_string: '2' })
  await $.turn.complete({ answer: 'Done editing. Ship now?', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(2100)
  const board = world.files.get(FILE) ?? ''
  expect(board).toContain('Checked code')
  expect(board).toContain('- [?] Ship now?')
})

test('a Code tab session the app marks only by its entry point registers as Claude Desktop Code and writes its question, though no surface says desktop (#1842)', async ($, on) => {
  const shared: Record<string, unknown> = { autoConnectOff: true }
  const world: World = {
    files: new Map(), mtime: 1, hasTasks: false, surfaces: [], shared,
    env: { HOME: '/home/me', LANG: 'en_US.UTF-8', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' },
    reply: () => 'TITLE: Code tab task\nCONTEXT: -\nDONE: Checked code\nNEXT: -\nASK: Ship now?',
  }
  const clock = engineBeneath(on, world)
  outside(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  const { sent } = hub(on, world, [])
  await $.session.start({ cwd: '/w/api-gateway', surface: null, isInteractive: false })
  await clock.advance(2100)
  expect(sent.find(one => one.action === 'register')?.body.surface).toBe('Claude Desktop Code')
  await $.turn.start({ text: 'Check the code', turnId: 't1' })
  expect((shared[`mirror:${SESSION}`] as ProgressMirror).isRun).toBeUndefined()
  await $.tool.call({ tool: 'Edit', file_path: '/w/api-gateway/a', old_string: '1', new_string: '2' })
  await $.turn.complete({ answer: 'Done editing. Ship now?', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(2100)
  expect(world.files.get(FILE) ?? '').toContain('- [?] Ship now?')
})

test('a claude -p run started from a Code tab shell, which inherits its entry point, stays a run with no receiver and no block (#1842 guard)', async ($, on) => {
  const world: World = {
    files: new Map(), mtime: 1, hasTasks: false, surfaces: ['terminal'],
    env: { HOME: '/home/me', LANG: 'en_US.UTF-8', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDECODE: '1', CLAUDE_CODE_CHILD_SESSION: '1' },
    reply: () => 'TITLE: Nested run\nCONTEXT: -\nDONE: Checked code\nNEXT: -\nASK: Ship now?',
  }
  const clock = engineBeneath(on, world)
  outside(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  const { sent } = hub(on, world, [])
  await $.session.start({ cwd: '/w/api-gateway', surface: null, isInteractive: false })
  await $.turn.start({ text: 'Check the code', turnId: 't1' })
  await $.tool.call({ tool: 'Edit', file_path: '/w/api-gateway/a', old_string: '1', new_string: '2' })
  await $.turn.complete({ answer: 'Done editing. Ship now?', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(6100)
  expect(sent.length).toBe(0)
  expect(world.files.get(FILE) ?? '').toBe('')
})

test('a claude -p run from a Code tab shell that reports the desktop surface, at the start or later, stays a run with no receiver and no block (#1842 guard)', async ($, on) => {
  const world: World = {
    files: new Map(), mtime: 1, hasTasks: false, surfaces: ['desktop'],
    env: { HOME: '/home/me', LANG: 'en_US.UTF-8', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDECODE: '1', CLAUDE_CODE_CHILD_SESSION: '1' },
    reply: () => 'TITLE: Nested run\nCONTEXT: -\nDONE: Checked code\nNEXT: -\nASK: Ship now?',
  }
  const clock = engineBeneath(on, world)
  outside(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  const { sent } = hub(on, world, [])
  await $.session.start({ cwd: '/w/api-gateway', surface: 'desktop', isInteractive: false })
  await clock.advance(2100)
  await $.turn.start({ text: 'Check the code', turnId: 't1' })
  await $.tool.call({ tool: 'Edit', file_path: '/w/api-gateway/a', old_string: '1', new_string: '2' })
  await $.turn.complete({ answer: 'Done editing. Ship now?', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(6100)
  expect(sent.length).toBe(0)
  expect(world.files.get(FILE) ?? '').toBe('')
})

test('a Code tab desktop session delivers a board message and keeps only its trailing question on a no-Task-list board', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: false, surfaces: ['desktop'], reply: () => 'TITLE: Code tab delivery\nCONTEXT: -\nDONE: Built module\nNEXT: -\nASK: -' }
  const clock = engineBeneath(on, world)
  outside(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  const { sent, submitted } = hub(on, world)
  await $.session.start({ cwd: '/w/api-gateway', surface: 'desktop', isInteractive: false })
  await $.turn.start({ text: 'Start module', turnId: 't1' })
  await $.tool.call({ tool: 'Edit', file_path: '/w/api-gateway/a', old_string: '1', new_string: '2' })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(2100)
  expect(submitted.length).toBe(1)
  expect(sent.find(one => one.action === 'register')?.body.surface).toBe('Claude Desktop Code')
  expect(sent.find(one => one.action === 'receipt')?.body.status).toBe('accepted')
  await $.turn.start({ text: PROMPT, turnId: 'd1' })
  await $.turn.complete({ answer: `ACK ${NONCE}\nFinished. Blue or green?`, durationMs: 1, isAborted: false, turnId: 'd1', reason: 'answer' })
  await clock.advance(2100)
  expect(sent.filter(one => one.action === 'receipt').map(one => one.body.status)).toEqual(['accepted', 'acknowledged'])
  expect(sent.find(one => one.body.status === 'acknowledged')?.body.reply).toBe(`ACK ${NONCE}`)
  const board = world.files.get(FILE) ?? ''
  expect(board).toContain('- [?] Blue or green?')
  for (const leak of [WORDS, NONCE, 'ACK']) expect(board).not.toContain(leak)
})

test('late desktop surface attachment before a turn promotes the session, clears isRun, and registers as Claude Desktop Code', async ($, on) => {
  const shared: Record<string, unknown> = { autoConnectOff: true }
  const world: World = { files: new Map(), mtime: 1, hasTasks: false, surfaces: [], shared, reply: () => 'TITLE: Promoted task\nCONTEXT: -\nDONE: Applied change\nNEXT: -\nASK: Ship it?' }
  const clock = engineBeneath(on, world)
  outside(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  const { sent } = hub(on, world)
  await $.session.start({ cwd: '/w/api-gateway', surface: null, isInteractive: false })
  await clock.advance(2100)
  expect((shared[`mirror:${SESSION}`] as ProgressMirror | undefined)?.isRun).not.toBe(false)
  expect(sent.length).toBe(0)
  world.surfaces = ['desktop']
  await clock.advance(5100)
  expect(sent.find(one => one.action === 'register')?.body.surface).toBe('Claude Desktop Code')
  // The promotion changes the held mirror only (#2109): the next turn that ends on a question writes its block.
  await $.turn.start({ text: 'Edit file', turnId: 't1' })
  await $.tool.call({ tool: 'Edit', file_path: '/w/api-gateway/a', old_string: '1', new_string: '2' })
  await $.turn.complete({ answer: 'Applied. Ship it?', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(2100)
  expect(world.files.get(FILE) ?? '').toContain('- [?] Ship it?')
})

test('late desktop surface attachment during a turn clears isRun without delivering mid-turn and delivers after turn.complete', async ($, on) => {
  const shared: Record<string, unknown> = { autoConnectOff: true }
  const world: World = { files: new Map(), mtime: 1, hasTasks: false, surfaces: [], shared }
  const clock = engineBeneath(on, world)
  outside(on, world)
  const { sent, submitted } = hub(on, world)
  await $.session.start({ cwd: '/w/api-gateway', surface: null, isInteractive: false })
  await $.turn.start({ text: 'Work in progress', turnId: 't1' })
  world.surfaces = ['desktop']
  await clock.advance(5100)
  expect(sent.find(one => one.action === 'register')?.body.surface).toBe('Claude Desktop Code')
  expect(sent.filter(one => one.action === 'poll').at(-1)?.body.receive).toBe(false)
  expect(submitted.length).toBe(0)
  await $.turn.complete({ answer: 'Done.', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(2100)
  expect(submitted.length).toBe(1)
})

test('late desktop surface attachment at turn.complete clears isRun so the completed no-Task-list turn writes to the board', async ($, on) => {
  const shared: Record<string, unknown> = { autoConnectOff: true }
  const world: World = { files: new Map(), mtime: 1, hasTasks: false, surfaces: [], shared, reply: () => 'TITLE: Late desktop task\nCONTEXT: -\nDONE: Applied change\nNEXT: -\nASK: Continue?' }
  const clock = engineBeneath(on, world)
  outside(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  const { sent } = hub(on, world)
  await $.session.start({ cwd: '/w/api-gateway', surface: null, isInteractive: false })
  await $.turn.start({ text: 'Edit file', turnId: 't1' })
  await $.tool.call({ tool: 'Edit', file_path: '/w/api-gateway/a', old_string: '1', new_string: '2' })
  world.surfaces = ['desktop']
  await $.turn.complete({ answer: 'Updated. Continue?', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(2100)
  expect(sent.find(one => one.action === 'register')?.body.surface).toBe('Claude Desktop Code')
  const board = world.files.get(FILE) ?? ''
  expect(board).toContain('Applied change')
  expect(board).toContain('- [?] Continue?')
})

test('repeated desktop surface checks never start a second receiver or double-register', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: false, surfaces: ['desktop'] }
  const clock = engineBeneath(on, world)
  outside(on, world)
  const { sent } = hub(on, world)
  await $.session.start({ cwd: '/w/api-gateway', surface: 'desktop', isInteractive: false })
  await clock.advance(2100)
  expect(sent.filter(one => one.action === 'register').length).toBe(1)
  await $.turn.start({ text: 'Turn 1', turnId: 't1' })
  await $.turn.complete({ answer: 'Ok.', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(6100)
  expect(sent.filter(one => one.action === 'register').length).toBe(1)
  expect(sent.filter(one => one.action === 'poll').length).toBeGreaterThan(1)
})

test('after a /clear a Code tab desktop session re-registers as Claude Desktop Code, and stops after exit', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: false, surfaces: ['desktop'] }
  const clock = engineBeneath(on, world)
  outside(on, world)
  const { sent } = hub(on, world)
  await $.session.start({ cwd: '/w/api-gateway', surface: 'desktop', isInteractive: false })
  await clock.advance(2100)
  expect(sent.filter(one => one.action === 'register').map(one => one.body.surface)).toEqual(['Claude Desktop Code'])
  await $.session.end({ reason: 'clear', sessionId: SESSION, resume: { sessionId: SESSION } as never })
  await clock.advance(2100)
  expect(sent.filter(one => one.action === 'disconnect').length).toBe(1)
  expect(sent.filter(one => one.action === 'register').map(one => one.body.surface)).toEqual(['Claude Desktop Code', 'Claude Desktop Code'])
  await $.session.end({ reason: 'prompt_input_exit', sessionId: SESSION, resume: { sessionId: SESSION } as never })
  const count = sent.length
  await clock.advance(6100)
  expect(sent.filter(one => one.action === 'disconnect').length).toBe(2)
  expect(sent.length - count).toBe(0)
})

test('a mirror save that fails once after a late desktop promotion still registers as Claude Desktop Code and writes the next question', async ($, on) => {
  let failNextSave = false
  const store: Record<string, unknown> = { autoConnectOff: true }
  const world: World = {
    files: new Map(), mtime: 1, hasTasks: false, surfaces: [], store,
    failStore: (op, key) => {
      if (!failNextSave || op !== 'set' || key !== `mirror:${SESSION}`) return false
      failNextSave = false
      return true
    },
    reply: () => 'TITLE: Retried desktop task\nCONTEXT: -\nDONE: Recovered\nNEXT: -\nASK: Next step?',
  }
  const clock = engineBeneath(on, world)
  outside(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  const { sent } = hub(on, world)
  await $.session.start({ cwd: '/w/api-gateway', surface: null, isInteractive: false })
  await $.turn.start({ text: 'First turn', turnId: 't1' })
  await $.turn.complete({ answer: 'Ok.', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  // The promotion changes the held mirror only (#2109), so it saves nothing. The second turn's summary save fails once
  // and that summary is lost, as on main; the session stays promoted and the next turn's question reaches the board.
  world.surfaces = ['desktop']
  await clock.advance(2100)
  await clock.advance(3100)
  expect(sent.find(one => one.action === 'register')?.body.surface).toBe('Claude Desktop Code')
  await $.turn.start({ text: 'Second turn', turnId: 't2' })
  await $.tool.call({ tool: 'Edit', file_path: '/w/api-gateway/a', old_string: '1', new_string: '2' })
  failNextSave = true
  await $.turn.complete({ answer: 'Done. Ship it?', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
  await clock.advance(2100)
  await $.turn.start({ text: 'Third turn', turnId: 't3' })
  await $.tool.call({ tool: 'Edit', file_path: '/w/api-gateway/b', old_string: '1', new_string: '2' })
  await $.turn.complete({ answer: 'Done. Next step?', durationMs: 1, isAborted: false, turnId: 't3', reason: 'answer' })
  await clock.advance(2100)
  expect(sent.filter(one => one.action === 'register').map(one => one.body.surface)).toEqual(['Claude Desktop Code'])
  expect(world.files.get(FILE) ?? '').toContain('- [?] Next step?')
})

// A board message whose turn asks the board what needs the person (#884).
const readsTheBoard = async ($: Engine, on: On, second: (question: string) => Record<string, unknown>) => {
  const asked = await askedOnTheBoard($, on, second, async world => {
    world.files.set(LIVE_SCRIPT, installedBoard())
    world.boardJson = { stdout: '{"schemaVersion":1,"counts":{},"needs":[]}' }
  })
  await $.tool.call({ tool: 'mcp__plugin_synthetic__agent-board', read: 'now' })
  return asked
}

test('a board message that reads the board does not record a quoted question as its own (#884)', async ($, on) => {
  const { world, clock } = await readsTheBoard($, on, question => answering(question)())
  await $.turn.complete({ answer: `ACK ${SECOND}\nBlue it is. The site session asks: ship it now?`, durationMs: 1, isAborted: false, turnId: 'd2', reason: 'answer' })
  await clock.advance(2100)
  const board = world.files.get(FILE) ?? ''
  expect(board).toContain('- [x] Blue or green?')
  expect(board).not.toContain('ship it now?')
})

test('a board message that reads the board keeps the reply the person typed (#884)', async ($, on) => {
  const { world, clock } = await readsTheBoard($, on, () => ({ id: 'AB-2', nonce: SECOND, prompt: ANSWER }))
  await clock.advance(1000)
  await $.prompt.submit({ text: 'blue, please', origin: { kind: 'composer' }, wait: false })
  await $.turn.complete({ answer: `ACK ${SECOND}\nOne session waits for you.`, durationMs: 1, isAborted: false, turnId: 'd2', reason: 'answer' })
  await clock.advance(2100)
  expect(world.files.get(FILE) ?? '').toContain('replied=')
  await $.turn.start({ text: 'blue, please', turnId: 't3' })
  await $.tool.call({ tool: 'Edit', file_path: '/synthetic/colour', old_string: 'b', new_string: 'c' })
  await $.turn.complete({ answer: 'Painted it blue.', durationMs: 1, isAborted: false, turnId: 't3', reason: 'answer' })
  await clock.advance(2100)
  expect(world.files.get(FILE) ?? '').not.toContain('- [?] Blue or green?')
})

test('a board message whose ACK the board could not save is acknowledged at the next poll (#2649)', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: false }
  const clock = engineBeneath(on, world)
  outside(on, world)
  let lost = 1
  const { sent, submitted } = hub(on, world, undefined, body => body.status !== 'acknowledged' || lost-- <= 0)
  await start($, 'first task')
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(2100)
  expect(submitted.length).toBe(1)
  await $.turn.start({ text: PROMPT, turnId: 'd1' })
  await $.turn.complete({ answer: `ACK ${NONCE}\nDone.`, durationMs: 1, isAborted: false, turnId: 'd1', reason: 'answer' })
  const statuses = () => sent.filter(one => one.action === 'receipt').map(one => one.body.status)
  expect(statuses()).toEqual(['accepted', 'acknowledged'])
  await clock.advance(2100)
  expect(statuses()).toEqual(['accepted', 'acknowledged', 'acknowledged'])
  await clock.advance(2100)
  expect(statuses()).toHaveLength(3)
  expect(sent.at(-1)?.body.receive).toBe(true)
  expect(submitted.length).toBe(1)
})

const hubWithTurn = (on: Parameters<Parameters<typeof test>[1]>[1], world: World) => {
  world.files.set(ADDRESS, JSON.stringify({ pid: 1, port: 4100, url: 'http://127.0.0.1:4100/?t=token1', path: FILE, built: '' }))
  const sent: Array<{ action: string; body: Record<string, unknown> }> = []
  world.isAddressOwn ??= true
  on('http.fetch', ($, e) => {
    const action = e.url.split('/').at(-1) ?? ''
    const body = JSON.parse(String(e.init?.body)) as Record<string, unknown>
    sent.push({ action, body })
    const json = action === 'register' ? { id: 'c1', secret: 's1', leaseMs: 15000, takesTurnRunning: true }
      : action === 'poll' ? { messages: [], leaseMs: 15000 }
      : { ok: true }
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(json) } }
  })
  return sent
}

test('a running background subagent does not make the session read as in a turn (#2667)', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: true }
  const clock = engineBeneath(on, world)
  outside(on, world)
  const sent = hubWithTurn(on, world)
  await start($, 'parent task')
  await $.tool.call({ tool: 'TaskCreate', subject: 'Wait for child', description: '' })
  await $.tool.call({ tool: 'TaskUpdate', taskId: '1', status: 'completed' })
  await $.turn.complete({ answer: 'Done.', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  const beforeSubagent = sent.filter(one => one.action === 'poll').length
  await $.turn.start({ text: 'child work', turnId: 'sub1', agentId: 'synthetic-subagent' } as never)
  await clock.advance(2100)
  const polls = sent.filter(one => one.action === 'poll')
  expect(polls.length).toBeGreaterThan(beforeSubagent)
  expect(polls.at(-1)?.body.turnRunning).toBe(false)
})

test('a turn started by a finished subagent is reported as running (#2667)', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: true }
  const clock = engineBeneath(on, world)
  outside(on, world)
  on('prompt.submit', ($, e) => ({ text: e.text }))
  const sent = hubWithTurn(on, world)
  await start($, 'parent task')
  await $.tool.call({ tool: 'TaskCreate', subject: 'Wait for child', description: '' })
  await $.tool.call({ tool: 'TaskUpdate', taskId: '1', status: 'completed' })
  await $.turn.complete({ answer: 'Done.', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(2100)
  const polls = () => sent.filter(one => one.action === 'poll')
  expect(polls().at(-1)?.body.turnRunning).toBe(false)

  const notice = '<task-notification><tool-use-id>sub-1</tool-use-id><status>completed</status></task-notification>'
  await $.prompt.submit({ text: notice, origin: { kind: 'task-notification' }, turnId: 't2', wait: false })
  await $.turn.start({ text: notice, turnId: 't2' })
  await clock.advance(2100)
  expect(polls().at(-1)?.body.turnRunning).toBe(true)
  expect(polls().at(-1)?.body.receive).toBe(false)
})

test('a turn whose end cannot be saved still reads as ended (#2667)', async ($, on) => {
  const world: World = { files: new Map(), mtime: 1, hasTasks: true }
  const clock = engineBeneath(on, world)
  outside(on, world)
  const sent = hubWithTurn(on, world)
  await start($, 'parent task')
  await $.tool.call({ tool: 'TaskCreate', subject: 'Write the report', description: '' })
  await $.tool.call({ tool: 'TaskUpdate', taskId: '1', status: 'completed' })
  await clock.advance(2100)
  const polls = () => sent.filter(one => one.action === 'poll')
  expect(polls().at(-1)?.body.turnRunning).toBe(true)

  let storeFailed = false
  world.beforeStoreSet = () => { storeFailed = true; throw new Error('store unavailable') }
  await $.turn.complete({ answer: 'Done.', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' }).catch(() => undefined)
  world.beforeStoreSet = undefined
  expect(storeFailed).toBe(true)
  await clock.advance(2100)
  expect(polls().at(-1)?.body.turnRunning).toBe(false)
})
