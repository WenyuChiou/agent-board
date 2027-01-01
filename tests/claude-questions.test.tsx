import { EN, FILE, LIVE_SCRIPT, PANE, PROPS, SESSION, buildView, engineBeneath, expect, installedBoard, parseProgress, serveModel, start, test, TIDY, type Engine, type On, type ProgressMirror, type World } from './pane-helpers'
import { boardText } from '../hooks/board'
import { emptyQuestions, observeQuestions, parseQuestions, questionsJson } from '../hooks/questions'
import { closeApproval, markApproval } from '../hooks/digest'
import { applyTaskCreate, emptyMirror } from '../hooks/mirror'
import { renderAutoBlock } from '../hooks/blocks'

const worldOf = (): World => ({ files: new Map(), mtime: 1, hasTasks: false, store: { lang: 'en', autoConnectOff: true }, reply: () => 'TITLE: Update colors\nCONTEXT: -\nDONE: Checked the palette and updated colors\nNEXT: -\nASK: -' })

const visibleQuestion = (world: World, question: string): void => {
  const projects = parseProgress(world.files.get(FILE) ?? '')
  const ledger = parseQuestions(world.files.get(FILE.replace('.md', '-questions.json')) ?? '') ?? emptyQuestions()
  const view = buildView(projects, [], null, Date.parse('2026-10-16T12:00:00Z'), 0, {}, EN, [], {}, ledger)
  expect(view.waiting.some(one => one.text.includes(question) || one.note.includes(question))).toBe(true)
  expect(boardText(view, [], EN)).toContain(question)
  expect(JSON.stringify(serveModel(view, [], EN))).toContain(question)
}

test('a Claude Code turn that ends on a question shows it in Needs you without Task tools', async ($, on) => {
  const world = worldOf()
  const clock = engineBeneath(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  await start($, 'Check the palette and update colors')
  await $.tool.call({ tool: 'Edit', file_path: '/synthetic/colors', old_string: 'red', new_string: 'blue' })
  await $.turn.complete({ answer: 'Checked the palette and updated colors. Blue or green?', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(10)
  visibleQuestion(world, 'Blue or green?')
  expect(world.files.get(FILE) ?? '').toContain('- [x] Checked the palette and updated colors')
  expect(world.messageReads ?? 0).toBe(0)
})

// Claude Code's mod worker has no `process` object, so a session names its process from Claude Code's own
// record of it, `sessions/<pid>.json` in the config folder (#2550): without it the board never sees a closed window.
const RECORD = '/home/me/.claude/sessions/4242.json'
const recordOf = (over: Record<string, unknown> = {}): string => JSON.stringify({ pid: 4242, sessionId: SESSION, startedAt: 1797492698803, procStart: '134419662973748432', kind: 'interactive', entrypoint: 'cli', pidDomain: 'win32:synthetic-pc', ...over })

test('a Claude Code session whose own record names its process writes that process into its block (#2550)', async ($, on) => {
  const world = worldOf()
  world.files.set(RECORD, recordOf())
  world.files.set('/home/me/.claude/sessions/9999.json', recordOf({ pid: 9999, sessionId: 'ffffffff-6193-5040-aacc-e0546d6784f1' }))
  const clock = engineBeneath(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  await start($, 'Check the palette and update colors')
  await $.tool.call({ tool: 'Edit', file_path: '/synthetic/colors', old_string: 'red', new_string: 'blue' })
  await $.turn.complete({ answer: 'Checked the palette. Blue or green?', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(10)
  const written = world.files.get(FILE) ?? ''
  expect(written).toContain('agentpid=4242')
  expect(written).toContain('agentstarted=')
  expect(written).toMatch(/host=[0-9a-f]{64}/)
  expect(written).not.toContain('agentpid=9999')
})

test('a session whose record appears after it loaded gets its process at the next turn (#2550)', async ($, on) => {
  const world = worldOf()
  const clock = engineBeneath(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  await start($, 'Check the palette and update colors')
  world.files.set(RECORD, recordOf())
  await $.turn.complete({ answer: 'Checked the palette.', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await $.turn.start({ text: 'Now ask me something', turnId: 't2' })
  await $.tool.call({ tool: 'Edit', file_path: '/synthetic/colors', old_string: 'red', new_string: 'blue' })
  await $.turn.complete({ answer: 'Done. Blue or green?', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
  await clock.advance(10)
  expect(world.files.get(FILE) ?? '').toContain('agentpid=4242')
})

// A turn that edits and ends on a question writes the session's block.
const askTurn = async ($: Engine, turnId: string, begins: boolean): Promise<void> => {
  if (begins) await $.turn.start({ text: 'Go on', turnId })
  await $.tool.call({ tool: 'Edit', file_path: '/synthetic/colors', old_string: 'red', new_string: 'blue' })
  await $.turn.complete({ answer: 'Checked the palette. Blue or green?', durationMs: 1, isAborted: false, turnId, reason: 'answer' })
}

test('a resumed session whose old process record was there at load and whose new record came later moves to the new process (#2550)', async ($, on) => {
  const world = worldOf()
  world.files.set(RECORD, recordOf({ startedAt: 1000 }))
  const clock = engineBeneath(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  await start($, 'Check the palette and update colors')
  await askTurn($, 't1', false)
  await clock.advance(10)
  expect(world.files.get(FILE) ?? '').toContain('agentpid=4242')
  // The resumed process writes its own record beside the old one; the next turn takes it.
  world.files.set('/home/me/.claude/sessions/5252.json', recordOf({ pid: 5252, startedAt: 2000 }))
  await askTurn($, 't2', true)
  await clock.advance(10)
  const written = world.files.get(FILE) ?? ''
  expect(written).toContain('agentpid=5252')
  expect(written).not.toContain('agentpid=4242')
})

test('a session whose own process record is gone at the next turn takes the record that is left (#2550)', async ($, on) => {
  const world = worldOf()
  world.files.set(RECORD, recordOf({ startedAt: 1000 }))
  world.files.set('/home/me/.claude/sessions/5252.json', recordOf({ pid: 5252, startedAt: 2000 }))
  const clock = engineBeneath(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  await start($, 'Check the palette and update colors')
  await askTurn($, 't1', false)
  await clock.advance(10)
  expect(world.files.get(FILE) ?? '').toContain('agentpid=5252')
  world.files.delete('/home/me/.claude/sessions/5252.json')
  await askTurn($, 't2', true)
  await clock.advance(10)
  expect(world.files.get(FILE) ?? '').toContain('agentpid=4242')
})

// A record that cannot be read at a later turn is no reason to put anything else in its place (#2550). The kit's worker has no
// `process`, like Claude Code's, so this guards the wiring; the rule for a worker that has one is turnClaim's Node test.
test('a session whose record cannot be read at a later turn keeps the process its block names (#2550)', async ($, on) => {
  const world = worldOf()
  world.files.set(RECORD, recordOf())
  const clock = engineBeneath(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  await start($, 'Check the palette and update colors')
  await askTurn($, 't1', false)
  await clock.advance(10)
  expect(world.files.get(FILE) ?? '').toContain('agentpid=4242')
  world.files.delete(RECORD)
  await askTurn($, 't2', true)
  await clock.advance(10)
  expect(world.files.get(FILE) ?? '').toContain('agentpid=4242')
})

// Claude Code keeps one process after /clear and names the new session id in the same record.
test('the same process after /clear under a new session id keeps its process, and another session\'s record is not taken (#2550)', async ($, on) => {
  const world = worldOf()
  world.files.set(RECORD, recordOf())
  const cleared = 'aaaaaaaa-6193-5040-aacc-e0546d6784f1'
  const current = { id: SESSION }
  const clock = engineBeneath(((...args: Parameters<On>) => args[0] === 'session.id' ? on('session.id', () => ({ value: current.id })) : Reflect.apply(on, undefined, args)) as On, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  await start($, 'Check the palette and update colors')
  await askTurn($, 't1', false)
  await clock.advance(10)
  expect(world.files.get(FILE) ?? '').toContain('agentpid=4242')
  current.id = cleared
  await $.session.end({ reason: 'clear', sessionId: SESSION, resume: { sessionId: cleared } as never })
  world.files.set(RECORD, recordOf({ sessionId: cleared }))
  world.files.set('/home/me/.claude/sessions/9999.json', recordOf({ pid: 9999, sessionId: 'ffffffff-6193-5040-aacc-e0546d6784f1', startedAt: 1797492698999 }))
  await askTurn($, 't2', true)
  await clock.advance(10)
  const written = world.files.get(FILE) ?? ''
  expect(written).toContain('agentpid=4242')
  expect(written).not.toContain('agentpid=9999')
})

// Regression guards: these pass without the record reading, as no process is written from a record that is not read.
const SIZE_LIMIT_TEXT = (): string => recordOf({ pid: 7777, note: 'x'.repeat(17000) })
for (const [name, arrange] of [
  ['the sessions folder is missing', (_world: World) => undefined],
  ['the sessions folder cannot be listed', (world: World) => { world.files.set(RECORD, recordOf({ pid: 7777 })); world.unlistable = new Set(['/home/me/.claude/sessions']) }],
  ['its record is over 16 KB', (world: World) => { world.files.set('/home/me/.claude/sessions/7777.json', SIZE_LIMIT_TEXT()) }],
  ['its record is a link', (world: World) => { world.files.set('/home/me/.claude/sessions/7777.json', recordOf({ pid: 7777 })); world.linkFiles = new Set(['/home/me/.claude/sessions/7777.json']) }],
] as const) {
  test(`a session writes no process from a record it cannot use, and its question still shows: ${name} (#2550)`, async ($, on) => {
    const world = worldOf()
    arrange(world)
    const clock = engineBeneath(on, world)
    on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
    await start($, 'Check the palette and update colors')
    await $.tool.call({ tool: 'Edit', file_path: '/synthetic/colors', old_string: 'red', new_string: 'blue' })
    await $.turn.complete({ answer: 'Checked the palette. Blue or green?', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
    await $.turn.start({ text: 'Again', turnId: 't2' })
    await clock.advance(10)
    expect(world.files.get(FILE) ?? '').not.toContain('agentpid=7777')
    visibleQuestion(world, 'Blue or green?')
  })
}

// The Claude desktop app's Code tab starts its sessions with isInteractive: false, as a `claude -p` run does,
// and its plan tool is the app's own task list, not TaskCreate (#1833, found in the 0.25.1 sitting).
const CODE_TAB_PLAN = 'mcp__ccd_turn__update_plan'

const codeTabTurn = async ($: Engine, on: On, surface: 'desktop' | null): Promise<void> => {
  on('tool.call', { tool: CODE_TAB_PLAN }, () => ({ result: 'Plan shown (2 steps).' }))
  await $.session.start({ cwd: '/work/persona_framework', surface, isInteractive: false })
  await $.turn.start({ text: 'Keep a two-step plan with your plan tool, then end with: Blue or green?', turnId: 't1' })
  await $.tool.call({ tool: CODE_TAB_PLAN, items: [{ content: 'Check the palette', status: 'in_progress' }, { content: 'Ask about colors', status: 'pending' }] })
  await $.tool.call({ tool: CODE_TAB_PLAN, advance: true })
  await $.turn.complete({ answer: 'Checked the palette. Blue or green?', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
}

test('a turn with no Task list that ends on a question writes its block', async ($, on) => {
  // A Code tab session that says it is on the desktop surface when it starts.
  const world: World = { ...worldOf(), surfaces: ['desktop'] }
  const clock = engineBeneath(on, world)
  await codeTabTurn($, on, 'desktop')
  await clock.advance(10)
  expect((world.store?.[`mirror:${SESSION}`] as ProgressMirror).isRun).not.toBe(true)
  expect(world.files.get(FILE) ?? '').toContain('- [?] Blue or green?')
  visibleQuestion(world, 'Blue or green?')
})

test('a Code tab session whose desktop surface shows only in its surface list still writes its question block (#1833)', async ($, on) => {
  // session.start names no surface; the session's surface list says desktop.
  const world: World = { ...worldOf(), surfaces: ['desktop'] }
  const clock = engineBeneath(on, world)
  await codeTabTurn($, on, null)
  await clock.advance(10)
  expect((world.store?.[`mirror:${SESSION}`] as ProgressMirror).isRun).not.toBe(true)
  expect(world.files.get(FILE) ?? '').toContain('- [?] Blue or green?')
  visibleQuestion(world, 'Blue or green?')
})

test('a Code tab session whose desktop surface shows only after its first turn writes its block at the next turn end (#1833)', async ($, on) => {
  const world: World = { ...worldOf(), surfaces: [] }
  const clock = engineBeneath(on, world)
  on('tool.call', { tool: CODE_TAB_PLAN }, () => ({ result: 'Plan shown (2 steps).' }))
  await $.session.start({ cwd: '/work/persona_framework', surface: null, isInteractive: false })
  await $.turn.start({ text: 'Keep a two-step plan with your plan tool', turnId: 't0' })
  await $.tool.call({ tool: CODE_TAB_PLAN, items: [{ content: 'Check the palette', status: 'in_progress' }] })
  await $.tool.call({ tool: CODE_TAB_PLAN, advance: true })
  await $.turn.complete({ answer: 'Checked the palette.', durationMs: 1, isAborted: false, turnId: 't0', reason: 'answer' })
  await clock.advance(10)
  expect(world.files.get(FILE) ?? '').toBe('')
  // The Code tab's pane attaches; the next turn ends on a question.
  world.surfaces = ['desktop']
  await $.turn.start({ text: 'Now ask me about colors', turnId: 't1' })
  await $.tool.call({ tool: CODE_TAB_PLAN, items: [{ content: 'Ask about colors', status: 'in_progress' }] })
  await $.tool.call({ tool: CODE_TAB_PLAN, advance: true })
  await $.turn.complete({ answer: 'Blue or green?', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(10)
  expect((world.store?.[`mirror:${SESSION}`] as ProgressMirror).isRun).not.toBe(true)
  expect(world.files.get(FILE) ?? '').toContain('- [?] Blue or green?')
})

test('a -p run with no desktop surface still writes no block, though its turn ends on a question (#1833 guard)', async ($, on) => {
  const world: World = { ...worldOf(), surfaces: ['terminal'] }
  const clock = engineBeneath(on, world)
  await codeTabTurn($, on, null)
  await clock.advance(10)
  expect((world.store?.[`mirror:${SESSION}`] as ProgressMirror).isRun).toBe(true)
  expect(world.files.get(FILE) ?? '').toBe('')
})

test('a default Claude Code turn reports steps before returning without Task tools or history', async ($, on) => {
  const world = worldOf()
  const clock = engineBeneath(on, world)
  on('tool.call', { tool: 'Read' }, () => ({ result: 'synthetic palette' }))
  await start($, 'Check both palettes')
  await $.tool.call({ tool: 'Read', file_path: '/synthetic/light' })
  await $.tool.call({ tool: 'Read', file_path: '/synthetic/dark' })
  await $.turn.complete({ answer: 'Checked the palette and updated colors.', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(10)
  expect(world.files.get(FILE) ?? '').toContain('- [x] Checked the palette and updated colors')
  expect(world.files.get(FILE) ?? '').toContain('state=done')
  expect(world.messageReads ?? 0).toBe(0)
})

test('AskUserQuestion is in Needs you while Claude waits and leaves when the native tool returns', async ($, on) => {
  const world = worldOf()
  const clock = engineBeneath(on, world)
  let release!: () => void
  const answered = new Promise<void>(resolve => { release = resolve })
  let entered!: () => void
  const waiting = new Promise<void>(resolve => { entered = resolve })
  on('tool.call', { tool: 'AskUserQuestion' }, async () => {
    entered()
    await answered
    return { result: { answers: { 'Blue or green?': 'Blue' } } }
  })
  await start($, 'Choose the colors')
  const call = $.tool.call({ tool: 'AskUserQuestion', tool_use_id: 'synthetic-choice', questions: [{ question: 'Blue or green?', header: 'Color', options: [{ label: 'Blue', description: 'Blue palette' }, { label: 'Green', description: 'Green palette' }], multiSelect: false }] })
  await waiting
  try {
    visibleQuestion(world, 'Blue or green?')
    expect(world.files.get(FILE) ?? '').toContain('Blue')
  } finally {
    release()
    await call
  }
  expect(world.files.get(FILE) ?? '').not.toContain('- [?]')
  const ledger = parseQuestions(world.files.get(FILE.replace('.md', '-questions.json')) ?? '')
  expect(ledger?.records.some(record => record.isUnresolved)).toBe(false)
  await $.turn.complete({ answer: 'Checked the palette and updated colors.', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(10)
  expect(world.files.get(FILE) ?? '').toContain('- [x] Checked the palette and updated colors')
})

test('a Claude Code closing question preserves completed Task steps', async ($, on) => {
  const world = { ...worldOf(), hasTasks: true }
  const clock = engineBeneath(on, world)
  on('prompt.submit', ($, e) => ({ text: e.text }))
  await start($, 'Update colors')
  await $.tool.call({ tool: 'TaskCreate', subject: 'Check palette', description: '' })
  await $.tool.call({ tool: 'TaskUpdate', taskId: '1', status: 'completed' })
  await $.turn.complete({ answer: 'Blue or green?', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(10)
  expect(world.files.get(FILE) ?? '').toContain('- [x] Check palette')
  visibleQuestion(world, 'Blue or green?')
  expect(world.store?.[`mirror:${SESSION}`]).toBeDefined()
  const records = () => parseQuestions(world.files.get(FILE.replace('.md', '-questions.json')) ?? '')?.records
  const id = records()?.find(record => record.isUnresolved)?.id
  expect(id).toBeDefined()
  await clock.advance(1)
  await $.prompt.submit({ text: 'Blue', origin: { kind: 'composer' }, wait: false })
  await $.turn.start({ text: 'Blue', turnId: 't2' })
  await clock.advance(10)
  expect(records()?.find(record => record.id === id)?.isUnresolved).toBe(true)
  expect(world.files.get(FILE)).toContain('replied=')
  expect(world.files.get(FILE)).toContain('- [?]')
  await $.turn.complete({ answer: 'Updated the palette.', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
  await clock.advance(10)
  expect(records()?.find(record => record.id === id)?.isUnresolved).toBe(false)
  expect(world.files.get(FILE)).toContain('- [x] Check palette')
})

test('a Claude Code closing question survives an empty summary without Task tools', async ($, on) => {
  const world = { ...worldOf(), reply: () => '' }
  const clock = engineBeneath(on, world)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  await start($, 'Update colors')
  await $.tool.call({ tool: 'Edit', file_path: '/synthetic/colors', old_string: 'red', new_string: 'blue' })
  await $.turn.complete({ answer: 'Blue or green?', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(10)
  visibleQuestion(world, 'Blue or green?')
  expect(world.messageReads ?? 0).toBe(0)
})

test('AskUserQuestion leaves a Task list session when the native tool returns, and its step finishes', async ($, on) => {
  const world = { ...worldOf(), hasTasks: true }
  const clock = engineBeneath(on, world)
  on('tool.call', { tool: 'AskUserQuestion' }, () => ({ result: { answers: { 'Blue or green?': 'Blue' } } }))
  await start($, 'Update colors')
  await $.tool.call({ tool: 'TaskCreate', subject: 'Check palette', description: '' })
  await $.tool.call({ tool: 'AskUserQuestion', tool_use_id: 'synthetic-list', questions: [{ question: 'Blue or green?', header: 'Color', options: [{ label: 'Blue', description: 'Blue palette' }, { label: 'Green', description: 'Green palette' }] }] })
  await $.tool.call({ tool: 'TaskUpdate', taskId: '1', status: 'completed' })
  await $.turn.complete({ answer: 'Updated colors.', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(10)
  const written = world.files.get(FILE) ?? ''
  expect(written).not.toContain('- [?]')
  expect(written).not.toContain('- [ ]')
  expect(written).toContain('state=done')
})

test('AskUserQuestion that fails does not leave its question waiting in Needs you', async ($, on) => {
  const world = worldOf()
  const clock = engineBeneath(on, world)
  on('tool.call', { tool: 'AskUserQuestion' }, () => ({ isError: true, result: 'declined' }))
  await start($, 'Choose the colors')
  await $.tool.call({ tool: 'AskUserQuestion', tool_use_id: 'synthetic-fail', questions: [{ question: 'Blue or green?', header: 'Color', options: [{ label: 'Blue', description: 'Blue palette' }] }] })
  await clock.advance(10)
  expect(world.files.get(FILE) ?? '').not.toContain('- [?]')
  const ledger = parseQuestions(world.files.get(FILE.replace('.md', '-questions.json')) ?? '')
  expect(ledger?.records.some(record => record.isUnresolved) ?? false).toBe(false)
})

test('AskUserQuestion writes its question once with the options on a native line, and no repeated note', async ($, on) => {
  const world = worldOf()
  const clock = engineBeneath(on, world)
  let release!: () => void
  const answered = new Promise<void>(resolve => { release = resolve })
  let entered!: () => void
  const waiting = new Promise<void>(resolve => { entered = resolve })
  on('tool.call', { tool: 'AskUserQuestion' }, async () => {
    entered()
    await answered
    return { result: { answers: { 'Blue or green?': 'Blue' } } }
  })
  await start($, 'Choose the colors')
  const call = $.tool.call({ tool: 'AskUserQuestion', tool_use_id: 'synthetic-native', questions: [{ question: 'Blue or green?', header: 'Color', options: [{ label: 'Blue', description: 'Blue palette' }, { label: 'Green', description: 'Green palette' }], multiSelect: false }] })
  await waiting
  try {
    const written = world.files.get(FILE) ?? ''
    expect(written.split('- [?] Blue or green?\n').length).toBe(2)
    expect(written).not.toContain('Blue or green? —')
    expect(written).toContain('<!-- native=claude options=["Blue","Green"] -->')
    const projects = parseProgress(written)
    const ledger = parseQuestions(world.files.get(FILE.replace('.md', '-questions.json')) ?? '') ?? emptyQuestions()
    const view = buildView(projects, [], null, Date.parse('2026-10-16T12:00:00Z'), 0, {}, EN, [], {}, ledger)
    const ask = serveModel(view, [], EN).asks.find(one => one.text.includes('Blue or green?'))
    expect(ask?.native?.options).toEqual(['Blue', 'Green'])
    expect(ask?.native?.line).toBe("Answer in Claude Code's window.")
    expect(ask?.answers).toEqual([])
  } finally {
    release()
    await call
  }
  await clock.advance(10)
  expect(world.files.get(FILE) ?? '').not.toContain('native=')
})

const approval = { tool: 'Bash', input: { command: 'synthetic' }, approver: 'person' } as never
// The dialog of the call that a test names as the person's. A newer host also checks each call the test itself makes, with
// nobody to ask, and an ask there would refuse the call (#1135).
// `answers` stands for the settings hooks that Claude Code asks beneath the board's.
const asksPerson = (on: On, answers: () => object | Promise<object> = () => ({})): void => {
  on('tool.check', ($, e) => ({ decision: e.approver === 'person' ? 'ask' as const : 'allow' as const }))
  on('classic.PermissionRequest', () => answers() as never)
}
// What Claude Code raises when it is about to ask a person. For the same check, auto mode asks its classifier and raises
// none (#2505). It names no call, and a main session's has the key `agent_id` with no value.
const asked = ($: Engine, over: Record<string, unknown> = {}) =>
  $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'synthetic' }, permission_mode: 'default', agent_id: undefined, ...over } as never)

test('a tool approval the person has waited on for 3 seconds shows a waiting step with a native line, and the tool finishing takes it back', async ($, on) => {
  const world: World = { ...worldOf(), hasTasks: true }
  const clock = engineBeneath(on, world)
  asksPerson(on)
  let release!: () => void
  const answered = new Promise<void>(resolve => { release = resolve })
  on('tool.call', { tool: 'Bash' }, async () => {
    await answered
    return { result: 'done' }
  })
  await start($, 'Update colors')
  await $.tool.call({ tool: 'TaskCreate', subject: 'Check palette', description: '' })
  await $.tool.check({ ...(approval as object), tool_use_id: 'synthetic-approval' } as never)
  await asked($)
  const call = $.tool.call({ tool: 'Bash', tool_use_id: 'synthetic-approval', command: 'synthetic' })
  await clock.advance(2000)
  expect(world.files.get(FILE) ?? '').not.toContain('- [?]')
  await clock.advance(1500)
  const written = world.files.get(FILE) ?? ''
  expect(written).toContain('- [?] Claude asks to run Bash\n<!-- question=')
  expect(written).toContain('<!-- native=claude -->')
  release()
  await call
  await clock.advance(10)
  expect(world.files.get(FILE) ?? '').not.toContain('- [?]')
  expect(world.files.get(FILE) ?? '').not.toContain('native=')
})

test('a tool approval that waits behind an open question goes up once that question is answered (#1106)', async ($, on) => {
  const world: World = { ...worldOf(), hasTasks: true }
  const clock = engineBeneath(on, world)
  asksPerson(on)
  let answer!: () => void
  const answered = new Promise<void>(resolve => { answer = resolve })
  let entered!: () => void
  const asking = new Promise<void>(resolve => { entered = resolve })
  on('tool.call', { tool: 'AskUserQuestion' }, async () => {
    entered()
    await answered
    return { result: { answers: { 'Blue or green?': 'Blue' } } }
  })
  let approve!: () => void
  const approved = new Promise<void>(resolve => { approve = resolve })
  on('tool.call', { tool: 'Bash' }, async () => {
    await approved
    return { result: 'done' }
  })
  await start($, 'Update colors')
  await $.tool.call({ tool: 'TaskCreate', subject: 'Check palette', description: '' })
  const ask = $.tool.call({ tool: 'AskUserQuestion', tool_use_id: 'synthetic-held', questions: [{ question: 'Blue or green?', header: 'Color', options: [{ label: 'Blue', description: 'Blue palette' }, { label: 'Green', description: 'Green palette' }], multiSelect: false }] })
  await asking
  await $.tool.check({ ...(approval as object), tool_use_id: 'synthetic-behind' } as never)
  await asked($)
  const call = $.tool.call({ tool: 'Bash', tool_use_id: 'synthetic-behind', command: 'synthetic' })
  try {
    await clock.advance(3500)
    // The open question keeps the board; the approval waits behind it.
    expect(world.files.get(FILE) ?? '').toContain('- [?] Blue or green?')
    expect(world.files.get(FILE) ?? '').not.toContain('Claude asks to run Bash')
    answer()
    await ask
    await clock.advance(10)
    const written = world.files.get(FILE) ?? ''
    expect(written).not.toContain('- [?] Blue or green?')
    expect(written).toContain('- [?] Claude asks to run Bash\n<!-- question=')
    expect(written).toContain('<!-- native=claude -->')
    // Later saves leave the raised step and its question token as they are.
    const token = /<!-- question=([^ ]+) -->/.exec(written)?.[1]
    await $.tool.call({ tool: 'TaskCreate', subject: 'Check contrast', description: '' })
    await clock.advance(10)
    const later = world.files.get(FILE) ?? ''
    expect(later.split('Claude asks to run Bash').length).toBe(2)
    expect(/<!-- question=([^ ]+) -->/.exec(later)?.[1]).toBe(token)
  } finally {
    answer()
    approve()
    await ask
    await call
  }
  await clock.advance(10)
  expect(world.files.get(FILE) ?? '').not.toContain('- [?]')
})

test('a tool approval answered within 3 seconds never reaches the board', async ($, on) => {
  const world: World = { ...worldOf(), hasTasks: true }
  const clock = engineBeneath(on, world)
  asksPerson(on)
  on('tool.call', { tool: 'Bash' }, () => ({ result: 'done' }))
  await start($, 'Update colors')
  await $.tool.call({ tool: 'TaskCreate', subject: 'Check palette', description: '' })
  await $.tool.check({ ...(approval as object), tool_use_id: 'synthetic-quick' } as never)
  await asked($)
  await $.tool.call({ tool: 'Bash', tool_use_id: 'synthetic-quick', command: 'synthetic' })
  await clock.advance(5000)
  expect(world.files.get(FILE) ?? '').not.toContain('- [?]')
})

test('a tool approval in a subagent or for AskUserQuestion shows no approval step', async ($, on) => {
  const world: World = { ...worldOf(), hasTasks: true }
  const clock = engineBeneath(on, world)
  asksPerson(on)
  await start($, 'Update colors')
  await $.tool.call({ tool: 'TaskCreate', subject: 'Check palette', description: '' })
  await $.tool.check({ ...(approval as object), tool_use_id: 'synthetic-sub', agentId: 'synthetic-agent' } as never)
  await $.tool.check({ tool: 'AskUserQuestion', input: {}, approver: 'person', tool_use_id: 'synthetic-ask' } as never)
  await asked($, { agent_id: 'synthetic-agent' })
  await asked($, { tool_name: 'AskUserQuestion', tool_input: {} })
  await clock.advance(5000)
  expect(world.files.get(FILE) ?? '').not.toContain('- [?]')
})

// A session with a Task list whose Bash calls run until the test ends them.
const asking = async ($: Engine, on: On, answers?: () => object | Promise<object>) => {
  const world: World = { ...worldOf(), hasTasks: true }
  const clock = engineBeneath(on, world)
  asksPerson(on, answers)
  const ends = new Map<string, () => void>()
  for (const tool of ['Bash', 'Write'] as const) on('tool.call', { tool }, async ($, e) => {
    await new Promise<void>(resolve => { ends.set(e.tool_use_id ?? '', resolve) })
    return { result: 'done' } as never
  })
  await start($, 'Update colors')
  await $.tool.call({ tool: 'TaskCreate', subject: 'Check palette', description: '' })
  return {
    clock,
    world,
    steps: () => (world.files.get(FILE) ?? '').split('- [?] Claude asks to run Bash').length - 1,
    // The tools the board says Claude asks to run.
    shown: () => [...(world.files.get(FILE) ?? '').matchAll(/- \[\?\] Claude asks to run (\w+)/g)].map(found => found[1]),
    // The approvals the question ledger holds, in the order they were written.
    records: () => (parseQuestions(world.files.get(FILE.replace('.md', '-questions.json')) ?? '')?.records ?? [])
      .filter(record => record.words.startsWith('Claude asks to run')),
    // Checked as `ask`, by a person or a classifier, and still running. Answers how to end it.
    begin: async (id: string, command: string | { command: string; description: string } = 'synthetic', tool = 'Bash') => {
      const input = typeof command === 'string' ? { command } : command
      await $.tool.check({ tool, input, approver: 'person', tool_use_id: id } as never)
      const call = $.tool.call({ tool, tool_use_id: id, ...input } as never)
      await clock.advance(1)
      return async () => {
        ends.get(id)!()
        await call
        await clock.advance(10)
      }
    },
  }
}

test('a command that auto mode decides about by itself shows no approval step while it runs (#2505)', async ($, on) => {
  const { clock, steps, begin } = await asking($, on)
  const end = await begin('one')
  for (let second = 1; second <= 6; second += 1) {
    await clock.advance(1000)
    expect(steps()).toBe(0)
  }
  await end()
  expect(steps()).toBe(0)
})

test('a person who is asked five seconds after the check sees the approval step three seconds after being asked (#2505)', async ($, on) => {
  const { clock, steps, begin } = await asking($, on)
  const end = await begin('one')
  await clock.advance(5000)
  await asked($)
  await clock.advance(10)
  expect(steps()).toBe(0)
  await clock.advance(2890)
  expect(steps()).toBe(0)
  await clock.advance(200)
  expect(steps()).toBe(1)
  await end()
  expect(steps()).toBe(0)
})

test('a request of a subagent for the same command shows no approval step (#2505)', async ($, on) => {
  const { clock, steps, begin } = await asking($, on)
  const end = await begin('one')
  await asked($, { agent_id: 'synthetic-agent', agent_type: 'general-purpose' })
  await clock.advance(5000)
  expect(steps()).toBe(0)
  await end()
})

test('a request of the main session leaves a subagent call with the same command alone (#2505)', async ($, on) => {
  const { clock, steps, begin } = await asking($, on)
  await $.tool.check({ tool: 'Bash', input: { command: 'synthetic' }, approver: 'person', tool_use_id: 'sub', agentId: 'synthetic-agent' } as never)
  const end = await begin('one')
  await asked($)
  await clock.advance(1000)
  await end()
  await clock.advance(5000)
  expect(steps()).toBe(0)
})

test('a request that names the keys of its command in another order is still about that command alone (#2505)', async ($, on) => {
  const { clock, steps, begin } = await asking($, on)
  const first = await begin('one', 'first')
  const second = await begin('two', { command: 'second', description: 'demo' })
  await asked($, { tool_input: { description: 'demo', command: 'second' } })
  await clock.advance(1000)
  await second()
  await clock.advance(5000)
  expect(steps()).toBe(0)
  await first()
})

test('of two commands that run at once the approval step belongs to the one the person was asked about (#2505)', async ($, on) => {
  const { clock, steps, begin } = await asking($, on)
  const endFirst = await begin('one', 'first')
  const endSecond = await begin('two', 'second')
  await asked($, { tool_input: { command: 'second' } })
  await clock.advance(3500)
  expect(steps()).toBe(1)
  await endSecond()
  expect(steps()).toBe(0)
  await endFirst()
  expect(steps()).toBe(0)
})

test('of two tools that wait at once the approval step names the one the person was asked about last (#2505)', async ($, on) => {
  const { clock, shown, records, begin } = await asking($, on)
  const endBash = await begin('one')
  const endWrite = await begin('two', 'synthetic', 'Write')
  await clock.advance(1000)
  await asked($, { tool_name: 'Write' })
  await clock.advance(2900)
  expect(shown()).toEqual([])
  await clock.advance(200)
  expect(shown()).toEqual(['Write'])
  await clock.advance(900)
  await asked($)
  await clock.advance(2900)
  expect(shown()).toEqual(['Write'])
  await clock.advance(200)
  expect(shown()).toEqual(['Bash'])
  await endWrite()
  expect(shown()).toEqual(['Bash'])
  await endBash()
  await clock.advance(5000)
  expect(shown()).toEqual([])
  expect(records().map(record => [record.words, record.isUnresolved])).toEqual([['Claude asks to run Write', false], ['Claude asks to run Bash', false]])
})

test('a tool nobody was asked about yet does not hold the step of one that ended (#2505)', async ($, on) => {
  const { clock, shown, begin } = await asking($, on)
  const endBash = await begin('one')
  const endWrite = await begin('two', 'synthetic', 'Write')
  await asked($)
  await clock.advance(4500)
  expect(shown()).toEqual(['Bash'])
  await endBash()
  expect(shown()).toEqual([])
  await clock.advance(500)
  await asked($, { tool_name: 'Write' })
  await clock.advance(2900)
  expect(shown()).toEqual([])
  await clock.advance(200)
  expect(shown()).toEqual(['Write'])
  await endWrite()
  expect(shown()).toEqual([])
})

test('an equal command that is checked after the request takes no approval step from the first (#2505)', async ($, on) => {
  const { clock, steps, begin } = await asking($, on)
  const endFirst = await begin('one')
  await asked($)
  await clock.advance(2000)
  const endSecond = await begin('two')
  await clock.advance(500)
  await endFirst()
  for (let second = 1; second <= 6; second += 1) {
    await clock.advance(1000)
    expect(steps()).toBe(0)
  }
  await endSecond()
  expect(steps()).toBe(0)
})

test('of two equal commands the approval step stays when the first ends before it is due (#2505)', async ($, on) => {
  const { clock, steps, begin } = await asking($, on)
  const endFirst = await begin('one')
  const endSecond = await begin('two')
  await asked($)
  await clock.advance(1000)
  await endFirst()
  await clock.advance(1890)
  expect(steps()).toBe(0)
  await clock.advance(200)
  expect(steps()).toBe(1)
  await endSecond()
  expect(steps()).toBe(0)
})

test('of two equal commands the approval step stays when the second ends while it shows (#2505)', async ($, on) => {
  const { clock, steps, begin } = await asking($, on)
  const endFirst = await begin('one')
  const endSecond = await begin('two')
  await asked($)
  await clock.advance(2900)
  expect(steps()).toBe(0)
  await clock.advance(200)
  expect(steps()).toBe(1)
  await clock.advance(900)
  expect(steps()).toBe(1)
  await endSecond()
  expect(steps()).toBe(1)
  await endFirst()
  expect(steps()).toBe(0)
})

test('a request for another tool shows no approval step for a command that runs beside it (#2505)', async ($, on) => {
  const { clock, steps, begin } = await asking($, on)
  const end = await begin('one')
  // A plan is asked about too, and has a step of its own.
  await asked($, { tool_name: 'ExitPlanMode', tool_input: { plan: 'synthetic' } })
  await clock.advance(5000)
  expect(steps()).toBe(0)
  await end()
})

test('a request whose command another plugin rewrote still shows its approval step (#2505)', async ($, on) => {
  const { clock, steps, begin } = await asking($, on)
  const end = await begin('one')
  await asked($, { tool_input: { command: 'rewritten' } })
  await clock.advance(3500)
  expect(steps()).toBe(1)
  await end()
  expect(steps()).toBe(0)
})

for (const [name, isFirstEarly] of [['first', true], ['second', false]] as const) test(`a rewritten request with two commands it can be about shows its approval step when the ${name} one ends early (#2505)`, async ($, on) => {
  const { clock, steps, begin } = await asking($, on)
  const first = await begin('one', 'first')
  const second = await begin('two', 'second')
  await asked($, { tool_input: { command: 'rewritten' } })
  await clock.advance(1000)
  await (isFirstEarly ? first : second)()
  await clock.advance(1890)
  expect(steps()).toBe(0)
  await clock.advance(200)
  expect(steps()).toBe(1)
  await clock.advance(2400)
  expect(steps()).toBe(1)
  await (isFirstEarly ? second : first)()
  expect(steps()).toBe(0)
})

test('a request that comes twice for one command makes one approval record (#2505)', async ($, on) => {
  const { clock, steps, records, begin } = await asking($, on)
  const end = await begin('one')
  await asked($)
  await clock.advance(2000)
  await asked($)
  await clock.advance(1100)
  expect(steps()).toBe(1)
  await clock.advance(2400)
  expect(steps()).toBe(1)
  expect(records().length).toBe(1)
  await end()
  expect(steps()).toBe(0)
})

test('a request that comes after its command ended shows no approval step (#2505)', async ($, on) => {
  const { clock, steps, begin } = await asking($, on)
  const end = await begin('one')
  await end()
  await asked($)
  await clock.advance(5000)
  expect(steps()).toBe(0)
})

const stopTurn = ($: Engine) => $.turn.complete({ answer: 'Stopped.', durationMs: 1, isAborted: true, turnId: 't1', reason: 'answer' })
for (const [name, stop] of [
  ['turn', stopTurn],
  ['session', ($: Engine) => $.session.end({ reason: 'other', sessionId: SESSION, resume: { id: SESSION } as never })],
] as const) test(`a ${name} that ends before the three seconds are over leaves no approval step (#2505)`, async ($, on) => {
  const { clock, steps, begin } = await asking($, on)
  const end = await begin('one')
  await asked($)
  await clock.advance(1000)
  await stop($)
  await clock.advance(5000)
  expect(steps()).toBe(0)
  await end()
  expect(steps()).toBe(0)
})

test('a command that was still running when its turn ended takes no request that comes later (#2505)', async ($, on) => {
  const { clock, steps, begin } = await asking($, on)
  const end = await begin('one')
  await stopTurn($)
  await asked($)
  await clock.advance(5000)
  expect(steps()).toBe(0)
  await end()
})

for (const answer of [{ decision: { behavior: 'deny' as const, message: 'synthetic' } }, {}]) {
  test(`the answer to a permission request passes the board unchanged, and its step does not wait for one: ${Object.keys(answer)[0] ?? 'no decision'} (#2505)`, async ($, on) => {
    let release!: () => void
    const answered = new Promise<void>(resolve => { release = resolve })
    const { clock, steps, begin } = await asking($, on, async () => { await answered; return answer })
    const end = await begin('one')
    const request = asked($)
    await clock.advance(3500)
    expect(steps()).toBe(1)
    release()
    expect(await request).toEqual(answer)
    await end()
    expect(steps()).toBe(0)
  })
}

for (const fault of ['capture', 'mirror'] as const) test(`a failed approval ${fault} write preserves its evidence until a later successful pass`, async ($, on) => {
  const world: World = { ...worldOf(), hasTasks: true }
  const clock = engineBeneath(on, world)
  on('tool.call', { tool: 'TodoWrite' }, () => ({ result: {} }))
  asksPerson(on)
  let release!: () => void
  const answered = new Promise<void>(resolve => { release = resolve })
  on('tool.call', { tool: 'Bash' }, async () => { await answered; return { result: 'done' } })
  await start($, 'Update synthetic colors')
  await $.tool.call({ tool: 'TaskCreate', subject: 'Check synthetic palette', description: '' })
  await $.tool.check({ ...(approval as object), tool_use_id: 'synthetic-approval-fault' } as never)
  await asked($)
  const call = $.tool.call({ tool: 'Bash', tool_use_id: 'synthetic-approval-fault', command: 'synthetic' })
  await clock.advance(3500)
  const ledgerPath = FILE.replace('.md', '-questions.json')
  const open = parseQuestions(world.files.get(ledgerPath) ?? '')!
  expect(open.records.some(record => record.isUnresolved)).toBe(true)
  if (fault === 'capture') world.failQuestionCapture = 'write'
  else world.failStore = (operation, key) => operation === 'set' && key === `mirror:${SESSION}`
  release()
  await call
  await clock.advance(10)
  expect(world.files.get(FILE) ?? '').toContain('Claude asks to run Bash')
  expect(parseQuestions(world.files.get(ledgerPath) ?? '')?.records.some(record => record.isUnresolved)).toBe(true)
  await $.tool.call({ tool: 'TodoWrite', todos: [{ content: 'Continue synthetic work', status: 'in_progress', activeForm: 'Continuing synthetic work' }] })
  // A task-list refresh must not drop the pending closure either.
  expect(world.files.get(FILE) ?? '').toContain('Claude asks to run Bash')
  // A missing mutable index must still recover the unanswered capture while writes fail.
  world.files.delete(ledgerPath)
  await clock.advance(2100)
  expect(world.files.get(FILE) ?? '').toContain('Claude asks to run Bash')
  world.failQuestionCapture = undefined
  world.failStore = undefined
  await clock.advance(4100)
  const recovered = parseQuestions(world.files.get(ledgerPath) ?? '') ?? emptyQuestions()
  expect(recovered.records.some(record => record.isUnresolved)).toBe(false)
  expect(world.files.get(FILE) ?? '').not.toContain('Claude asks to run Bash')
  const view = buildView(parseProgress(world.files.get(FILE) ?? ''), [], null, Date.parse('2026-10-16T12:00:10Z'), 0, {}, EN, [], {}, recovered)
  expect(view.waiting).toEqual([])
  // The durable terminal capture also prevents resurrection if the index is lost again.
  world.files.delete(ledgerPath)
  await clock.advance(4100)
  expect(parseQuestions(world.files.get(ledgerPath) ?? '')?.records.some(record => record.isUnresolved)).toBe(false)
})

test('a delayed completion does not clear an approval opened during closure persistence', async ($, on) => {
  const world: World = { ...worldOf(), hasTasks: true }
  const clock = engineBeneath(on, world)
  on('tool.call', { tool: 'TodoWrite' }, () => ({ result: {} }))
  asksPerson(on)
  let releaseFirst!: () => void
  let releaseSecond!: () => void
  const firstAnswer = new Promise<void>(resolve => { releaseFirst = resolve })
  const secondAnswer = new Promise<void>(resolve => { releaseSecond = resolve })
  on('tool.call', { tool: 'Bash' }, async ($, e) => {
    await (e.tool_use_id === 'synthetic-first' ? firstAnswer : secondAnswer)
    return { result: 'done' }
  })
  await start($, 'Update synthetic colors')
  await $.tool.call({ tool: 'TaskCreate', subject: 'Check synthetic palette', description: '' })
  await $.tool.check({ ...(approval as object), tool_use_id: 'synthetic-first' } as never)
  await asked($)
  const firstCall = $.tool.call({ tool: 'Bash', tool_use_id: 'synthetic-first', command: 'synthetic' })
  await clock.advance(3500)
  const ledgerPath = FILE.replace('.md', '-questions.json')
  const firstId = parseQuestions(world.files.get(ledgerPath) ?? '')!.records.find(record => record.isUnresolved)!.id
  let reached!: () => void
  let releaseStore!: () => void
  const held = new Promise<void>(resolve => { reached = resolve })
  world.holdStore = { key: `mirror:${SESSION}`, reached, release: new Promise<void>(resolve => { releaseStore = resolve }) }
  releaseFirst()
  await held
  await $.tool.check({ ...(approval as object), tool_use_id: 'synthetic-second' } as never)
  await asked($)
  const secondCall = $.tool.call({ tool: 'Bash', tool_use_id: 'synthetic-second', command: 'synthetic' })
  await clock.advance(3500)
  try {
    releaseStore()
    await firstCall
    await clock.advance(2100)
    expect(world.files.get(FILE) ?? '').toContain('- [?] Claude asks to run Bash')
    const ledger = parseQuestions(world.files.get(ledgerPath) ?? '')!
    const current = ledger.records.filter(record => record.isUnresolved)
    expect(current).toHaveLength(1)
    expect(current[0]!.id === firstId).toBe(false)
  } finally {
    releaseStore()
    releaseSecond()
    await secondCall
  }
  await clock.advance(2100)
  expect(parseQuestions(world.files.get(ledgerPath) ?? '')?.records.some(record => record.isUnresolved)).toBe(false)
})

test('a restarted session retries a stored approval closure before a task refresh can drop it', async ($, on) => {
  const at = Date.parse('2026-10-16T12:00:00Z')
  const task = applyTaskCreate(emptyMirror(SESSION, 'demo', at), { subject: 'Check synthetic palette' }, '1', at)
  const waiting = markApproval(task, EN.claudeApprovalStep('Bash'))
  const source = `## demo\n${renderAutoBlock(waiting, EN).join('\n')}\n`
  const open = observeQuestions(emptyQuestions(), parseProgress(source), waiting, [], at, true).ledger
  const ledgerPath = FILE.replace('.md', '-questions.json')
  const world: World = {
    ...worldOf(), hasTasks: true, failQuestionCapture: 'write',
    files: new Map([[FILE, source], [ledgerPath, questionsJson(open)]]),
    store: { lang: 'en', autoConnectOff: true, [`mirror:${SESSION}`]: closeApproval(waiting) },
  }
  const clock = engineBeneath(on, world)
  on('tool.call', { tool: 'TodoWrite' }, () => ({ result: {} }))
  await start($, 'Continue synthetic colors')
  await $.tool.call({ tool: 'TodoWrite', todos: [{ content: 'Continue synthetic work', status: 'in_progress', activeForm: 'Continuing synthetic work' }] })
  expect(world.files.get(FILE) ?? '').toContain('Claude asks to run Bash')
  world.failQuestionCapture = undefined
  await clock.advance(4100)
  const closed = parseQuestions(world.files.get(ledgerPath) ?? '')!
  expect(closed.records.some(record => record.isUnresolved)).toBe(false)
  expect(world.files.get(FILE) ?? '').not.toContain('Claude asks to run Bash')
})

// A conversation that ended its turn on a question, with a Task list or without one. `reads` holds what each read of the
// board answered, and whether progress.md was the same before and after it.
const READ = { tool: 'mcp__plugin_synthetic__agent-board', read: 'now' }
const waitingOnColors = async ($: Engine, on: On, hasTasks: boolean) => {
  const reads: Array<{ result: string; isError: boolean; isUntouched: boolean }> = []
  const world: World = { ...worldOf(), hasTasks, jsonCalls: [], liveCalls: [], boardJson: { stdout: '{"schemaVersion":1,"counts":{},"needs":[]}' } }
  world.files.set(LIVE_SCRIPT, installedBoard())
  const clock = engineBeneath(on, world)
  // As in the host, a prompt that starts a turn is let through while the hooks of that turn's start still run.
  let enters: (() => Promise<{ drop: string } | void>) | null = null
  on('prompt.submit', async ($, e) => {
    const enter = enters
    enters = null
    return (await enter?.()) ?? { text: e.text }
  })
  const submits = async (text: string, enter: () => Promise<{ drop: string } | void>, turnId?: string): Promise<void> => {
    enters = enter
    await $.prompt.submit({ text, origin: { kind: 'composer' }, wait: false, ...(turnId === undefined ? {} : { turnId }) } as never)
  }
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }))
  on('tool.call', { tool: 'ToolSearch' }, () => ({ result: 'found' }))
  on('tool.call', { tool: 'AskUserQuestion' }, () => ({ result: { answers: { 'Which blue?': 'Light' } } }))
  await start($, 'Update colors')
  if (hasTasks) await $.tool.call({ tool: 'TaskCreate', subject: 'Check palette', description: '' })
  else await $.tool.call({ tool: 'Edit', file_path: '/synthetic/colors', old_string: 'red', new_string: 'blue' })
  await $.turn.complete({ answer: 'Checked the palette and updated colors. Blue or green?', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(10)
  visibleQuestion(world, 'Blue or green?')
  const board = (): string => world.files.get(FILE) ?? ''
  const says = async (text: string, turnId: string): Promise<void> => {
    await clock.advance(1000)
    let started: Promise<unknown> | null = null
    await submits(text, async () => { started = $.turn.start({ text, turnId }) })
    await started
  }
  const asksBoard = async (more: Record<string, unknown> = {}): Promise<void> => {
    // A tool that the host lists by name only is looked up first.
    if (more.agentId === undefined) await $.tool.call({ tool: 'ToolSearch', query: 'select:agent-board' })
    const before = board()
    const { result, isError } = await $.tool.call({ ...READ, ...more })
    reads.push({ result: String(result), isError: isError === true, isUntouched: board() === before })
  }
  const edits = async (): Promise<void> => { await $.tool.call({ tool: 'Edit', file_path: '/synthetic/colors', old_string: 'red', new_string: 'blue' }) }
  const ends = async (answer: string, turnId: string, isAborted = false): Promise<void> => {
    await $.turn.complete({ answer, durationMs: 1, isAborted, turnId, reason: isAborted ? 'aborted' : 'answer' })
    await clock.advance(10)
  }
  const waits = (): void => {
    visibleQuestion(world, 'Blue or green?')
    expect(board()).not.toContain('replied=')
  }
  return { world, clock, reads, board, submits, says, asksBoard, edits, ends, waits }
}

const asksOnly = (hasTasks: boolean) => async ($: Engine, on: On): Promise<void> => {
  const { reads, board, says, asksBoard, edits, ends, waits } = await waitingOnColors($, on, hasTasks)
  for (const turn of ['t2', 't3']) {
    await says('What needs me?', turn)
    await asksBoard()
    // The question is off the board for now, so the answer says that one was left out.
    expect(reads.at(-1)).toMatchObject({ isError: false, isUntouched: true })
    expect(reads.at(-1)?.result.split('\n')[0]).toBe(EN.boardReadOwnQuestion)
    await ends('This conversation waits for a color.', turn)
    waits()
  }
  // The answer, when it comes, settles it as before.
  await says('Blue', 't4')
  await edits()
  await ends('Updated the palette.', 't4')
  expect(board()).not.toContain('- [?]')
}
test('asking the board what needs you writes nothing and leaves the question of this conversation waiting, with a Task list (#884)', asksOnly(true))
test('asking the board what needs you writes nothing and leaves the question of this conversation waiting, without a Task list (#884)', asksOnly(false))

const startsFirst = (hasTasks: boolean) => async ($: Engine, on: On): Promise<void> => {
  const { clock, board, says, asksBoard, ends, waits } = await waitingOnColors($, on, hasTasks)
  await says('What needs me?', 't2')
  // The card is saved again after the message is noted, which gives the note a new time.
  await clock.advance(1000)
  expect(board()).toContain('replied=')
  await $.command.run({ ...TIDY, args: 'sync' })
  await asksBoard()
  await ends('This conversation waits for a color.', 't2')
  waits()
}
test('the question still waits when the turn starts before the message is noted, with a Task list (#884)', startsFirst(true))
test('the question still waits when the turn starts before the message is noted, without a Task list (#884)', startsFirst(false))

const quotes = (hasTasks: boolean) => async ($: Engine, on: On): Promise<void> => {
  const { world, clock, board, says, asksBoard, edits, ends } = await waitingOnColors($, on, hasTasks)
  await says('Blue', 't2')
  await edits()
  await ends('Updated the palette.', 't2')
  expect(board()).not.toContain('- [?]')
  const steps = board().split('\n').filter(line => line.startsWith('- ['))
  let asked = 0
  world.reply = () => { asked += 1; return 'TITLE: Update colors\nCONTEXT: -\nDONE: Read the board\nNEXT: -\nASK: Ship the site now?' }
  await says('What needs me?', 't3')
  await asksBoard()
  await ends('The site session needs a choice. Ship the site now?', 't3')
  await clock.advance(1000)
  expect(asked).toBe(0)
  expect(board().split('\n').filter(line => line.startsWith('- ['))).toEqual(steps)
  expect(world.files.get(FILE.replace('.md', '-questions.json')) ?? '').not.toContain('Ship the site now?')
}
test('a turn that only read the board records no question from its closing words, with a Task list (#884)', quotes(true))
test('a turn that only read the board records no question from its closing words, without a Task list (#884)', quotes(false))

const stopped = (hasTasks: boolean) => async ($: Engine, on: On): Promise<void> => {
  const { says, asksBoard, ends, waits } = await waitingOnColors($, on, hasTasks)
  await says('What needs me?', 't2')
  await asksBoard()
  await ends('', 't2', true)
  waits()
}
test('stopping a turn that only read the board leaves the question waiting, with a Task list (#884)', stopped(true))
test('stopping a turn that only read the board leaves the question waiting, without a Task list (#884)', stopped(false))

test('a failed board read writes nothing and leaves the question waiting (#884)', async ($, on) => {
  const { world, reads, says, asksBoard, ends, waits } = await waitingOnColors($, on, true)
  world.boardJson = { stdout: 'Error: SYNTHETIC', exitCode: 1 }
  await says('What needs me?', 't2')
  await asksBoard()
  expect(reads).toEqual([{ result: EN.boardReadFailed('EXIT_1'), isError: true, isUntouched: true }])
  await ends('The board could not be read.', 't2')
  waits()
})

const answersToo = (hasTasks: boolean) => async ($: Engine, on: On): Promise<void> => {
  const { board, says, asksBoard, edits, ends } = await waitingOnColors($, on, hasTasks)
  await says('Blue. And what else needs me?', 't2')
  await asksBoard()
  await edits()
  await ends('Updated the palette. Nothing else needs you.', 't2')
  expect(board()).not.toContain('- [?]')
}
test('an answer that also asks the board settles the question once the turn goes on to work, with a Task list (#884)', answersToo(true))
test('an answer that also asks the board settles the question once the turn goes on to work, without a Task list (#884)', answersToo(false))

const repliesLater = (hasTasks: boolean) => async ($: Engine, on: On): Promise<void> => {
  const { clock, board, says, asksBoard, ends } = await waitingOnColors($, on, hasTasks)
  await says('What needs me?', 't2')
  await asksBoard()
  await clock.advance(1000)
  await $.prompt.submit({ text: 'Blue', origin: { kind: 'composer' }, wait: false, turnId: 't2' } as never)
  await ends('Blue it is. Nothing else needs you.', 't2')
  expect(board()).not.toContain('- [?]')
}
test('a reply typed while the board is read still answers the question, with a Task list (#884)', repliesLater(true))
test('a reply typed while the board is read still answers the question, without a Task list (#884)', repliesLater(false))

const dropped = (hasTasks: boolean) => async ($: Engine, on: On): Promise<void> => {
  const { clock, submits, says, asksBoard, ends, waits } = await waitingOnColors($, on, hasTasks)
  await says('What needs me?', 't2')
  await asksBoard()
  await clock.advance(1000)
  await submits('Blue', async () => ({ drop: 'Stopped by a hook' }), 't2')
  await ends('This conversation waits for a color.', 't2')
  waits()
}
test('a message that a hook drops while the board is read answers nothing, with a Task list (#884)', dropped(true))
test('a message that a hook drops while the board is read answers nothing, without a Task list (#884)', dropped(false))

test('asking the board in a message that waited for the turn before it answers nothing (#884)', async ($, on) => {
  const { clock, submits, asksBoard, ends, waits } = await waitingOnColors($, on, true)
  await $.turn.start({ text: 'A task ended', turnId: 't2' })
  await clock.advance(1000)
  // Typed while t2 runs, it enters with a turn of its own.
  await submits('What needs me?', async () => {
    await ends('Nothing new.', 't2')
    await $.turn.start({ text: 'What needs me?', turnId: 't3' })
  }, 't2')
  await asksBoard()
  await ends('This conversation waits for a color.', 't3')
  waits()
})

const dialogThenQuote = (hasTasks: boolean) => async ($: Engine, on: On): Promise<void> => {
  const { world, clock, board, says, asksBoard, ends } = await waitingOnColors($, on, hasTasks)
  let asked = 0
  world.reply = () => { asked += 1; return 'TITLE: Update colors\nCONTEXT: -\nDONE: Read the board\nNEXT: -\nASK: Ship the site now?' }
  await says('Blue. What else?', 't2')
  await asksBoard()
  await $.tool.call({ tool: 'AskUserQuestion', tool_use_id: 'synthetic-choice', questions: [{ question: 'Which blue?', header: 'Blue', options: [{ label: 'Light', description: 'Light blue' }, { label: 'Dark', description: 'Dark blue' }], multiSelect: false }] } as never)
  await ends('Light blue it is. The site session needs a choice. Ship the site now?', 't2')
  await clock.advance(1000)
  expect(asked).toBe(0)
  expect(board()).not.toContain('- [?]')
  expect(board()).not.toContain('Ship the site now?')
}
test('a turn that read the board and asked in a dialog records no question from its closing words, with a Task list (#884)', dialogThenQuote(true))
test('a turn that read the board and asked in a dialog records no question from its closing words, without a Task list (#884)', dialogThenQuote(false))

test('a question answered in a dialog after a board read is settled (#884)', async ($, on) => {
  const { board, says, asksBoard, ends } = await waitingOnColors($, on, true)
  await says('Blue. What else?', 't2')
  await asksBoard()
  await $.tool.call({ tool: 'AskUserQuestion', tool_use_id: 'synthetic-choice', questions: [{ question: 'Which blue?', header: 'Blue', options: [{ label: 'Light', description: 'Light blue' }, { label: 'Dark', description: 'Dark blue' }], multiSelect: false }] })
  await ends('Light blue it is.', 't2')
  expect(board()).not.toContain('- [?]')
})

test('a subagent that reads the board does not hold back the reply (#884)', async ($, on) => {
  const { board, says, asksBoard, ends } = await waitingOnColors($, on, true)
  await says('Blue', 't2')
  await asksBoard({ agentId: 'synthetic-subagent' })
  await ends('Blue it is.', 't2')
  expect(board()).not.toContain('- [?]')
})

test('the read mentions a left-out question only when one still waits (#884)', async ($, on) => {
  const { reads, says, asksBoard, edits, ends } = await waitingOnColors($, on, true)
  // No message since the question: the board itself lists it.
  await $.turn.start({ text: 'A task ended', turnId: 't2' })
  await asksBoard()
  await ends('Nothing new.', 't2')
  await says('Blue', 't3')
  await edits()
  await ends('Updated the palette.', 't3')
  await says('What needs me?', 't4')
  await asksBoard()
  expect(reads.map(one => one.result.split('\n')[0])).toEqual([EN.dataNote, EN.dataNote])
})

test('a session that only asked the board gets no card (#884)', async ($, on) => {
  const world: World = { ...worldOf(), jsonCalls: [], boardJson: { stdout: '{"schemaVersion":1,"counts":{},"needs":[]}' } }
  world.files.set(LIVE_SCRIPT, installedBoard())
  const clock = engineBeneath(on, world)
  on('tool.call', { tool: 'ToolSearch' }, () => ({ result: 'found' }))
  await start($, 'What needs me?')
  await $.tool.call({ tool: 'ToolSearch', query: 'select:agent-board' })
  await $.tool.call(READ)
  await $.turn.complete({ answer: 'One session asks: ship it now?', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(1000)
  expect(world.jsonCalls).toHaveLength(1)
  expect(world.files.get(FILE) ?? '').not.toContain('auto session=')
})

// A closing question that comes when every step of the Task list is done stands on a step of its own (#2922).
const doneList = async ($: Engine, on: On, question = 'Which color comes first?', isDone = true): Promise<{ world: World; clock: ReturnType<typeof engineBeneath>; lines: () => string[]; turn: (id: string, text: string, answer: string, work?: () => Promise<unknown>) => Promise<void> }> => {
  const world: World = { ...worldOf(), hasTasks: true }
  const clock = engineBeneath(on, world)
  on('tool.call', { tool: 'AskUserQuestion' }, () => ({ result: 'Gloss' }) as never)
  on('prompt.submit', ($, e) => ({ text: e.text }) as never)
  await start($, 'Mix the base')
  await $.tool.call({ tool: 'TaskCreate', subject: 'Mix the base', description: '' })
  if (isDone) await $.tool.call({ tool: 'TaskUpdate', taskId: '1', status: 'completed' })
  await $.turn.complete({ answer: `Mixed. ${question}`, durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(10)
  const turn = async (turnId: string, text: string, answer: string, work = async (): Promise<unknown> => undefined): Promise<void> => {
    await clock.advance(1000)
    await $.prompt.submit({ text, origin: { kind: 'composer' }, turnId, wait: false } as never)
    await $.turn.start({ text, turnId })
    await work()
    await $.turn.complete({ answer, durationMs: 1, isAborted: false, turnId, reason: 'answer' })
    await clock.advance(10)
  }
  const lines = (): string[] => (world.files.get(FILE) ?? '').split('\n').filter(line => /^- \[.\]/.test(line))
  expect(lines()).toEqual(isDone ? ['- [x] Mix the base', `- [?] ${question}`] : [`- [?] Mix the base — ${question}`])
  return { world, clock, lines, turn }
}
const openQuestions = (world: World): string[] =>
  buildView(parseProgress(world.files.get(FILE) ?? ''), [], null, Date.parse('2026-10-16T12:10:00Z'), 0, {}, EN, [], {}, parseQuestions(world.files.get(FILE.replace('.md', '-questions.json')) ?? '') ?? emptyQuestions()).waiting.map(one => one.text)

test('a second closing question after a done Task list shows in its own words (#2922)', async ($, on) => {
  const { world, lines, turn } = await doneList($, on)
  await turn('t2', 'Blue', 'Noted. How large should it be?')
  expect(lines()).toEqual(['- [x] Mix the base', '- [?] How large should it be?'])
  expect(openQuestions(world)).toEqual(['How large should it be?'])
  await turn('t3', 'Small', 'Noted. Who signs it?')
  expect(lines()).toEqual(['- [x] Mix the base', '- [?] Who signs it?'])
  expect(openQuestions(world)).toEqual(['Who signs it?'])
})

test('a second closing question after an answer in the pane shows in its own words, with no buttons of the first (#2922)', async ($, on) => {
  const { world, clock, lines } = await doneList($, on, 'Blue or green?')
  const inPane = async (press?: string): Promise<string[]> => {
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop', props: PROPS })
    try {
      if (press !== undefined) await ui.press({ key: press })
      return (await ui.findAll({ type: 'Button' })).map(one => String(one.key ?? '')).filter(key => /::(Blue|green)$/.test(key))
    } finally { await ui.unmount() }
  }
  expect(await inPane()).toEqual(['mine::auto-question::Blue', 'mine::auto-question::green'])
  await inPane('mine::auto-question::Blue')
  await $.turn.start({ text: EN.answerText('Blue or green?', 'Blue'), turnId: 't2' })
  await $.turn.complete({ answer: 'Noted. How large should it be?', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
  await clock.advance(10)
  expect(lines()).toEqual(['- [x] Mix the base', '- [?] How large should it be?'])
  expect(await inPane()).toEqual([])
  expect(openQuestions(world)).toEqual(['How large should it be?'])
})

test('a closing question after a done Task list keeps its own words beside a new step that is blocked (#2922)', async ($, on) => {
  const { world, lines, turn } = await doneList($, on)
  await turn('t2', 'Blue', 'I lack the key. Shall I go on without it?', async () => {
    await $.tool.call({ tool: 'TaskCreate', subject: 'Paint it blue', description: '' })
    await $.tool.call({ tool: 'TaskUpdate', taskId: '2', metadata: { blocked: 'The key is missing' } })
  })
  expect(lines()).toEqual(['- [x] Mix the base', '- [?] Shall I go on without it?', '- [!] Paint it blue — The key is missing'])
  expect(openQuestions(world)).toEqual(['Shall I go on without it?'])
})

test('a closing question on a step that Claude works on leaves the answered one where it was (#2922, guard)', async ($, on) => {
  const { lines, turn } = await doneList($, on)
  await turn('t2', 'Blue', 'Started. Shall I go on?', async () => {
    await $.tool.call({ tool: 'TaskCreate', subject: 'Paint it blue', description: '' })
    await $.tool.call({ tool: 'TaskUpdate', taskId: '2', status: 'in_progress' })
  })
  expect(lines()).toEqual(['- [x] Mix the base', `- [ ] Which color comes first? — ${EN.answeredNote}`, '- [?] Paint it blue — Shall I go on?'])
})

test('the same closing question asked again after a done Task list stands once on the card (#2922, guard)', async ($, on) => {
  const { world, lines, turn } = await doneList($, on)
  await turn('t2', 'Which ones are there?', 'Blue and green. Which color comes first?')
  expect(lines()).toEqual(['- [x] Mix the base', '- [?] Which color comes first?'])
  expect(openQuestions(world)).toEqual(['Which color comes first?'])
})

test('a closing question on an open step of Claude’s own list leaves that step to Claude once it is answered (#2922, guard)', async ($, on) => {
  const { lines, turn } = await doneList($, on, 'Shall I go on?', false)
  await turn('t2', 'Yes', 'Going on.')
  expect(lines()).toEqual([`- [ ] Mix the base — ${EN.answeredNote}`])
  await turn('t3', 'How far are you?', 'Nearly there. Which color comes first?')
  expect(lines()).toEqual(['- [?] Mix the base — Which color comes first?'])
})
