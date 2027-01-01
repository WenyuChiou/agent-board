import { FILE, SESSION, engineBeneath, expect, test, type Engine, type On, type ProgressMirror, type World } from './pane-helpers'

// The Claude desktop app's Code tab starts its sessions with isInteractive: false, as a `claude -p` run does, and its
// plan tool is the app's own task list, not TaskCreate (#1833). Each test below marks the session as the Code tab's
// one way only: by session.start's surface, by the surface list at the start, at a turn's end, between turns, or by a
// second session.start, also while a run turn's summary is still being saved.
const CODE_TAB_PLAN = 'mcp__ccd_turn__update_plan'
const QUESTION = '- [?] Blue or green?'

const worldOf = (surfaces: readonly string[]): World => ({
  files: new Map(), mtime: 1, hasTasks: false, surfaces,
  store: { lang: 'en', autoConnectOff: true },
  reply: () => 'TITLE: Pick colors\nCONTEXT: -\nDONE: Checked the palette\nNEXT: -\nASK: -',
})

// Registered beneath the plugins before the test first calls $, as the kit requires.
const planTool = (on: On): void => {
  on('tool.call', { tool: CODE_TAB_PLAN }, () => ({ result: 'Plan shown (2 steps).' }))
}

const isRun = (world: World): boolean | undefined => (world.store?.[`mirror:${SESSION}`] as ProgressMirror | undefined)?.isRun

const begin = ($: Engine, surface: 'desktop' | null): Promise<unknown> =>
  $.session.start({ cwd: '/work/persona_framework', surface, isInteractive: false })

// A turn with no Task list that keeps a plan with the app's own tool and ends on a question.
const planTurn = async ($: Engine, turnId: string, answer: string): Promise<void> => {
  await $.turn.start({ text: 'Keep a two-step plan with your plan tool, then ask me about colors', turnId })
  await $.tool.call({ tool: CODE_TAB_PLAN, items: [{ content: 'Check the palette', status: 'in_progress' }, { content: 'Ask about colors', status: 'pending' }] })
  await $.tool.call({ tool: CODE_TAB_PLAN, advance: true })
  await $.turn.complete({ answer, durationMs: 1, isAborted: false, turnId, reason: 'answer' })
}

test('a Code tab session that session.start names desktop writes its question block, though its surface list says terminal (#1833)', async ($, on) => {
  const world = worldOf(['terminal'])
  const clock = engineBeneath(on, world)
  planTool(on)
  await begin($, 'desktop')
  await planTurn($, 't1', 'Checked the palette. Blue or green?')
  await clock.advance(10)
  expect(isRun(world)).not.toBe(true)
  expect(world.files.get(FILE) ?? '').toContain(QUESTION)
})

test('a Code tab session whose surface list says desktop at the start writes its question block, though session.start names no surface (#1833)', async ($, on) => {
  const world = worldOf(['desktop'])
  const clock = engineBeneath(on, world)
  planTool(on)
  await begin($, null)
  // Gone again before the turn: only the start saw it, so neither the turn's end nor a poll marks the session.
  world.surfaces = []
  await planTurn($, 't1', 'Checked the palette. Blue or green?')
  await clock.advance(10)
  expect(isRun(world)).not.toBe(true)
  expect(world.files.get(FILE) ?? '').toContain(QUESTION)
})

test('a Code tab session whose desktop surface shows during a turn writes its question block at that turn\'s end, before any poll (#1833)', async ($, on) => {
  const world = worldOf([])
  const clock = engineBeneath(on, world)
  planTool(on)
  await begin($, null)
  await $.turn.start({ text: 'Keep a two-step plan with your plan tool, then ask me about colors', turnId: 't1' })
  await $.tool.call({ tool: CODE_TAB_PLAN, items: [{ content: 'Check the palette', status: 'in_progress' }, { content: 'Ask about colors', status: 'pending' }] })
  world.surfaces = ['desktop']
  await $.tool.call({ tool: CODE_TAB_PLAN, advance: true })
  await $.turn.complete({ answer: 'Checked the palette. Blue or green?', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  // Less than one poll (2 s): only the turn's end has looked at the surface list.
  await clock.advance(10)
  expect(isRun(world)).not.toBe(true)
  expect(world.files.get(FILE) ?? '').toContain(QUESTION)
})

test('a Code tab session whose desktop surface shows after a turn ended on a question writes that question at the next poll, with no new turn (#1833)', async ($, on) => {
  const world = worldOf([])
  const clock = engineBeneath(on, world)
  planTool(on)
  await begin($, null)
  await planTurn($, 't1', 'Checked the palette. Blue or green?')
  await clock.advance(10)
  expect(world.files.get(FILE) ?? '').toBe('')
  world.surfaces = ['desktop']
  await clock.advance(2100)
  // The block is the outcome: the saved mirror's run mark is never read back, since a load marks the session again.
  expect(world.files.get(FILE) ?? '').toContain(QUESTION)
})

test('a session started as a run and started again as the Code tab\'s writes its question block, though the held mirror was a run (#1833)', async ($, on) => {
  const world = worldOf([])
  const clock = engineBeneath(on, world)
  planTool(on)
  await begin($, null)
  await clock.advance(10)
  await begin($, 'desktop')
  await planTurn($, 't1', 'Checked the palette. Blue or green?')
  await clock.advance(10)
  expect(isRun(world)).not.toBe(true)
  expect(world.files.get(FILE) ?? '').toContain(QUESTION)
})

test('a Code tab start that lands while a run turn\'s question is still being summed up keeps that question in the saved mirror (#1833)', async ($, on) => {
  const world = worldOf([])
  const clock = engineBeneath(on, world)
  planTool(on)
  await begin($, null)
  await planTurn($, 't1', 'Checked the palette. Blue or green?')
  // The summary is saved only once the clock moves, so the second start runs first. The next save of this session's mirror
  // waits at the gate, and the clock moves only once the start has reached the gate with a save of its own or finished
  // with none: a save the start made, from the mirror before the question, is let through after the summary's.
  let release = (): void => {}
  let gated = (): void => {}
  const reached = new Promise<'gate'>(done => { gated = () => done('gate') })
  world.holdStore = { key: `mirror:${SESSION}`, reached: () => gated(), release: new Promise<void>(done => { release = done }) }
  const started = begin($, 'desktop')
  try {
    const first = await Promise.race([reached, started.then(() => 'started' as const)])
    await clock.advance(10)
    // The start's held save goes through only after the summary saved the question.
    if (first === 'gate') expect(JSON.stringify(world.store?.[`mirror:${SESSION}`] ?? null)).toContain('Blue or green?')
  } finally {
    release()
  }
  await started
  await clock.advance(10)
  expect(JSON.stringify(world.store?.[`mirror:${SESSION}`] ?? null)).toContain('Blue or green?')
  expect(world.files.get(FILE) ?? '').toContain(QUESTION)
})

test('a -p run whose surface list never says desktop writes no block, at the turn\'s end or at a later poll (#1833 guard)', async ($, on) => {
  const world = worldOf(['terminal'])
  const clock = engineBeneath(on, world)
  planTool(on)
  await begin($, null)
  await planTurn($, 't1', 'Checked the palette. Blue or green?')
  await clock.advance(2100)
  expect(isRun(world)).toBe(true)
  expect(world.files.get(FILE) ?? '').toBe('')
})

// The Code tab's question box, which Claude fills with the app's own tool as a turn ends. The reply after it does not repeat
// the question (#2506).
const CODE_TAB_BOX = 'mcp__ccd_turn__wrap_up'
const BLUE_OR_GREEN = [{ label: 'Blue' }, { label: 'Green' }]

const boxTool = (on: On, result: object = { result: 'The box shows your question.' }): void => {
  on('tool.call', { tool: CODE_TAB_BOX }, () => result as never)
  on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: '', stderr: '', interrupted: false } }) as never)
}
const fillBox = ($: Engine, input: object): Promise<unknown> => $.tool.call({ tool: CODE_TAB_BOX, recap: 'SYNTHETIC-RECAP', ...input } as never)
const workTurn = async ($: Engine, turnId: string, boxes: readonly object[], answer: string, isAborted = false): Promise<void> => {
  await $.turn.start({ text: 'Check the palette', turnId })
  await $.tool.call({ tool: 'Bash', command: 'ls palette' } as never)
  for (const input of boxes) await fillBox($, input)
  await $.turn.complete({ answer, durationMs: 1, isAborted, turnId, reason: 'answer' } as never)
}
const boardOf = (world: World): string => world.files.get(FILE) ?? ''
const asksOf = (world: World): string[] => boardOf(world).split('\n').filter(line => /^- \[\?\]/.test(line))
// The next summary waits until it is let go, and then says this.
const heldSummary = (world: World, text: string): { reached: Promise<void>; release: () => void } => {
  let release = (): void => undefined
  const reached = new Promise<void>(resolve => {
    world.holdComplete = { reached: resolve, release: new Promise<void>(letGo => { release = letGo }) }
  })
  return { reached, release: () => { world.reply = () => text; release() } }
}
// A card without a Task list names its question and has it as the note, too.
const asked = (question: string): string[] => [`- [?] ${question} — ${question}`]

// A Code tab session that ran a turn with these calls of the box.
const afterBoxes = async ($: Engine, on: On, boxes: readonly object[], answer = 'Checked the palette.', over: { result?: object; isAborted?: boolean } = {}): Promise<World> => {
  const world = worldOf(['desktop'])
  const clock = engineBeneath(on, world)
  boxTool(on, over.result)
  await begin($, 'desktop')
  await workTurn($, 't1', boxes, answer, over.isAborted)
  await clock.advance(10)
  return world
}

test('a question that a Code tab session asks in the app’s question box is on the board, though the turn did nothing else (#2506)', async ($, on) => {
  const world = worldOf(['desktop'])
  const clock = engineBeneath(on, world)
  boxTool(on)
  await begin($, 'desktop')
  await $.turn.start({ text: 'Ask me which color comes first, and wait', turnId: 't1' })
  await fillBox($, { ask: 'Which color comes first?', actions: BLUE_OR_GREEN })
  await $.turn.complete({ answer: 'I wait for your pick.', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(10)
  expect(asksOf(world)).toEqual(asked('Which color comes first?'))
  // The words on the buttons stay in the app.
  expect(boardOf(world)).not.toContain('Green')
  expect(boardOf(world)).toContain('state=waiting')
})

test('the question in the app’s question box stands for the turn, not another one that the reply ends on (#2506)', async ($, on) => {
  const world = await afterBoxes($, on, [{ ask: 'Which color comes first?', actions: BLUE_OR_GREEN }], 'Checked the palette. Did the old one look better?')
  expect(asksOf(world)).toEqual(asked('Which color comes first?'))
  expect(boardOf(world)).not.toContain('old one')
})

test('a step of a Task list waits on the person with the question of the app’s question box (#2506)', async ($, on) => {
  const world = { ...worldOf(['desktop']), hasTasks: true }
  const clock = engineBeneath(on, world)
  boxTool(on)
  await begin($, 'desktop')
  await $.turn.start({ text: 'Check the palette', turnId: 't1' })
  await $.tool.call({ tool: 'TaskCreate', subject: 'Read the palette', description: '' })
  await $.tool.call({ tool: 'TaskUpdate', taskId: '1', status: 'in_progress' })
  await fillBox($, { ask: 'Which color comes first?', actions: BLUE_OR_GREEN })
  await $.turn.complete({ answer: 'Read it.', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await clock.advance(10)
  expect(asksOf(world)).toEqual(['- [?] Read the palette — Which color comes first?'])
})

test('a Code tab session that looked like a run until its turn was over shows the question of its question box at the next poll (#2506)', async ($, on) => {
  const world = worldOf([])
  const clock = engineBeneath(on, world)
  boxTool(on)
  await begin($, null)
  await workTurn($, 't1', [{ ask: 'Which color comes first?', actions: BLUE_OR_GREEN }], 'Checked the palette.')
  await clock.advance(10)
  expect(boardOf(world)).toBe('')
  world.surfaces = ['desktop']
  await clock.advance(2100)
  expect(asksOf(world)).toEqual(asked('Which color comes first?'))
})

test('the last call that fills the question box counts, and its question goes once the person has answered (#2506)', async ($, on) => {
  const world = worldOf(['desktop'])
  const clock = engineBeneath(on, world)
  boxTool(on)
  on('prompt.submit', ($, e) => ({ text: e.text }) as never)
  await begin($, 'desktop')
  await workTurn($, 't1', [{ ask: 'Should I mix it?' }, { ask: 'Which color comes first?', actions: BLUE_OR_GREEN }], 'Checked the palette.')
  await clock.advance(10)
  expect(asksOf(world)).toEqual(asked('Which color comes first?'))
  await clock.advance(1000)
  await $.prompt.submit({ text: 'Blue', origin: { kind: 'sdk' }, turnId: 't2', wait: false } as never)
  await workTurn($, 't2', [{}], 'Mixed the blue one.')
  await clock.advance(10)
  expect(asksOf(world)).toEqual([])
})

test('a question of the question box stays when the summary of an earlier turn, or of its own, comes late (#2506)', async ($, on) => {
  const world = worldOf(['desktop'])
  const clock = engineBeneath(on, world)
  boxTool(on)
  await begin($, 'desktop')
  const first = heldSummary(world, 'TITLE: Palette\nCONTEXT: -\nDONE: Listed the palette\nNEXT: Pick a base\nASK: Is the list complete?')
  await workTurn($, 't1', [], 'Listed the palette.')
  await clock.advance(10)
  await first.reached
  const second = heldSummary(world, 'TITLE: Palette\nCONTEXT: -\nDONE: Checked the palette\nNEXT: -\nASK: Should I wait?')
  await workTurn($, 't2', [{ ask: 'Which color comes first?', actions: BLUE_OR_GREEN }], 'Checked the palette.')
  await clock.advance(10)
  expect(asksOf(world)).toEqual(asked('Which color comes first?'))
  await second.reached
  for (const late of [first, second]) {
    late.release()
    await clock.advance(10)
    expect(asksOf(world)).toEqual(asked('Which color comes first?'))
  }
  expect(boardOf(world)).toContain('- [x] Listed the palette')
  expect(boardOf(world)).toContain('- [x] Checked the palette')
})

test('a follow-up question in the question box stays when the turn ends without a reply (#2506)', async ($, on) => {
  const world = worldOf(['desktop'])
  const clock = engineBeneath(on, world)
  boxTool(on)
  on('prompt.submit', ($, e) => ({ text: e.text }) as never)
  await begin($, 'desktop')
  await workTurn($, 't1', [{ ask: 'Should I mix it?' }], 'Checked the palette.')
  await clock.advance(1000)
  await $.prompt.submit({ text: 'Yes', origin: { kind: 'sdk' }, turnId: 't2', wait: false } as never)
  await workTurn($, 't2', [{ ask: 'Which color comes first?', actions: BLUE_OR_GREEN }], '')
  await clock.advance(10)
  expect(asksOf(world)).toEqual(asked('Which color comes first?'))
  expect(boardOf(world)).not.toContain('replied=')
})

test('a question box that the app refused leaves the question that the reply ends on (#2506, guard)', async ($, on) => {
  const world = await afterBoxes($, on, [{ ask: 'Which color comes first?' }], 'Checked the palette. Blue or green?', { result: { result: 'No such box.', isError: true } })
  expect(asksOf(world)).toEqual(asked('Blue or green?'))
})

test('a question box of a turn that was broken off asks nothing (#2506, guard)', async ($, on) => {
  const world = await afterBoxes($, on, [{ ask: 'Which color comes first?' }], '', { isAborted: true })
  expect(boardOf(world)).not.toContain('Which color')
})

test('a question box without a question, or with a broken one, leaves the reply’s question, also after one that had a question (#2506, guard)', async ($, on) => {
  const world = await afterBoxes($, on, [{ ask: 'Which color comes first?' }, { ask: 7, actions: 'x' }, { ask: '  ', actions: [null, { label: 3 }] }, {}], 'Checked the palette. Blue or green?')
  expect(asksOf(world)).toEqual(asked('Blue or green?'))
  expect(boardOf(world) + JSON.stringify(world.store)).not.toContain('SYNTHETIC-RECAP')
})

test('a question box that a subagent fills asks nothing of the session (#2506, guard)', async ($, on) => {
  const world = await afterBoxes($, on, [{ ask: 'Which color comes first?', agentId: 'a1' }], 'Checked the palette. Blue or green?')
  expect(asksOf(world)).toEqual(asked('Blue or green?'))
})

test('a question box of a turn that was stopped, which ends in the next turn, asks nothing there (#2506, guard)', async ($, on) => {
  const world = worldOf(['desktop'])
  const clock = engineBeneath(on, world)
  on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: '', stderr: '', interrupted: false } }) as never)
  let finish = (): void => undefined
  const shown = new Promise<void>(resolve => { finish = resolve })
  on('tool.call', { tool: CODE_TAB_BOX }, async () => {
    await shown
    return { result: 'The box shows your question.' } as never
  })
  await begin($, 'desktop')
  await $.turn.start({ text: 'Check the palette', turnId: 't1' })
  const late = fillBox($, { ask: 'Which color comes first?' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' } as never)
  await $.turn.start({ text: 'Mix it', turnId: 't2' })
  await $.tool.call({ tool: 'Bash', command: 'ls palette' } as never)
  finish()
  await late
  await $.turn.complete({ answer: 'Mixed. Blue or green?', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
  await clock.advance(10)
  expect(asksOf(world)).toEqual(asked('Blue or green?'))
})
