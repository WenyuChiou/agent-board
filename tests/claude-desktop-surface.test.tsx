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
