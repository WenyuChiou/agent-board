import { sha256 } from '../hooks/sha256'
import { localStamp } from '../hooks/journal'
import { parseProgress } from '../hooks/parse'
import { EN } from '../hooks/strings-en'
import { seenJson, seenPath, withSeen } from '../hooks/view'
import { ARCHIVE, FILE, PANE, PROPS, QUESTIONS, engineBeneath, expect, start, test, type Engine, type On, type World } from './pane-helpers'

// A hard stop of the computer can leave progress.md full of zero bytes (#2771). The board's own script keeps one last good
// copy beside it and puts the board back (tests/board-storage.test.mjs); here the pane does the same, for a person whose
// only AI is Claude Code. Showing the board writes nothing; the next change of it puts the file back first.
const COPY = `${FILE}.last-good`
const NOTE = '/home/me/.claude/progress-restored.json'
const NOW = Date.parse('2026-10-16T12:00:00.000Z')
const ZEROS = '\0'.repeat(4096)
const OTHER = '<!-- auto session=b0b1b2b3 agent=codex state=done updated=2026-10-16T09:00:00.000Z resume=b0b1b2b3-1111 -->\n### Ship the parser\n- [x] Write it\n<!-- /auto session=b0b1b2b3 -->\n'
const GOOD = `# Progress\n\n## Demo\n### Water the plants\n- [ ] Fern\n- [ ] Ivy\n\n${OTHER}`

const worldOf = (board: string, copy: string | null = GOOD): World => ({
  files: new Map([[FILE, board], ...(copy === null ? [] : [[COPY, copy] as const])]), mtime: NOW, hasTasks: true,
  written: [], ran: [], flushed: [], store: { inboxDone: {}, autoConnectOff: true, lang: 'en', opened: ['others', 'waiting'] },
})
const boardOf = (world: World): string => world.files.get(FILE) ?? ''
const tornOf = (world: World): string[] => [...world.files.keys()].filter(path => path.startsWith(`${FILE}.torn-`))
// Named as doctor knows the board's own leftovers (scripts/doctor.ts, ownTemporaryWrite).
const isTemp = (path: string): boolean => path.startsWith(`${FILE}.`) && /\.[0-9a-f-]{36}\.board-tmp$/.test(path)
const tempsOf = (world: World): string[] => [...world.files.keys()].filter(isTemp)
const isFor = (argv: readonly string[], ...files: string[]): boolean => argv.at(-files.length) === files[0] && argv.at(-1) === files.at(-1)

// One turn of this session with one task: its end writes the session's block.
let turns = 0
const report = async ($: Engine, clock: { advance: (ms: number) => Promise<unknown> }, step: string): Promise<void> => {
  const turnId = `lost-${turns += 1}`
  await $.turn.start({ text: 'Fix the export', turnId })
  await $.tool.call({ tool: 'TaskCreate', subject: step, description: '' })
  await $.turn.complete({ answer: 'Next step is clear.', durationMs: 1, isAborted: false, turnId, reason: 'answer' })
  await clock.advance(10)
}
const open = async ($: Engine, on: On, world: World) => {
  const clock = engineBeneath(on, world)
  await $.session.start({ cwd: '/work/persona_framework', surface: 'desktop', isInteractive: true })
  await clock.advance(10)
  return clock
}
const pressTick = async ($: Engine): Promise<void> => {
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop', props: PROPS })
  await ui.press({ key: 'Demo::Water the plants' })
  await ui.press({ key: 'Demo::Water the plants::tick' })
  await ui.unmount()
}

test('the pane shows the tasks of the last good copy while the board file is only zeros (#2771)', async ($, on) => {
  const world = worldOf(GOOD)
  const clock = await open($, on, world)
  world.files.set(FILE, ZEROS)
  world.mtime += 1
  await clock.advance(2100)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop', props: PROPS })
  expect(await ui.find({ type: 'Button', key: 'Demo::Water the plants' })).toBeDefined()
  await ui.unmount()
  // Showing it writes nothing.
  expect(boardOf(world)).toBe(ZEROS)
  expect(world.written).not.toContain(FILE)
})

test('a report by the pane puts a board of zeros back from the last good copy (#2771)', async ($, on) => {
  const world = worldOf(ZEROS)
  const clock = await open($, on, world)
  await report($, clock, 'Read the parser')
  expect(boardOf(world)).not.toContain('\0')
  expect(boardOf(world)).toContain('### Water the plants\n- [ ] Fern\n- [ ] Ivy')
  expect(boardOf(world)).toContain(OTHER)
  expect(boardOf(world)).toContain('- [ ] Read the parser')
  expect(tornOf(world)).toEqual([])
})

test('what is left of a damaged board is saved before the board is replaced (#2771)', async ($, on) => {
  const left = '# Progress\n\n## Demo\n### Half a task\n- [ ] A line that is nowhere else\n- [ ] cut he'
  const world = worldOf(`${left}${ZEROS}`)
  const clock = await open($, on, world)
  await report($, clock, 'Read the parser')
  const [torn] = tornOf(world)
  expect(torn).toBeDefined()
  expect(world.files.get(torn!)).toBe(left)
  expect(world.flushed?.some(one => one.path === torn && one.text === left)).toBe(true)
  expect((world.written ?? []).indexOf(torn!) < (world.written ?? []).indexOf(FILE)).toBe(true)
  expect(boardOf(world)).toContain('### Water the plants')
  expect(boardOf(world)).not.toContain('\0')
})

test('a restore by the pane records when it happened and how old the copy was (#2771)', async ($, on) => {
  const world = worldOf(ZEROS)
  const copied = Date.parse('2026-10-16T11:40:00.000Z')
  world.mtimes = { [COPY]: copied }
  const clock = await open($, on, world)
  await report($, clock, 'Read the parser')
  const said = JSON.parse(world.files.get(NOTE) ?? '{}') as { version?: number; at?: string; copyAt?: string }
  expect(said.version).toBe(1)
  expect(said.copyAt).toBe(new Date(copied).toISOString())
  // Written first: whoever sees the board come back finds it.
  const order = (world.written ?? []).filter(file => file === NOTE || file === FILE)
  expect(order[0]).toBe(NOTE)
  expect(Number.isNaN(Date.parse(said.at ?? ''))).toBe(false)
})

const healthLine = async ($: Engine, line: string): Promise<boolean> => {
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop', props: PROPS })
  try {
    if (await ui.find({ type: 'Button', key: 'section::health' }) === undefined) return false
    // The fold keeps the state of the last look, so it is pressed only while it is closed.
    if (await ui.find({ type: 'Text', text: line }) === undefined) await ui.press({ key: 'section::health' })
    return await ui.find({ type: 'Text', text: line }) !== undefined
  } finally { await ui.unmount() }
}

test('the pane says that the board was damaged and from when it is back (#2771)', async ($, on) => {
  const world = worldOf(ZEROS)
  const clock = await open($, on, world)
  await clock.advance(2100)
  expect(boardOf(world)).toBe(GOOD)
  expect(await healthLine($, EN.boardRestored(localStamp(NOW)))).toBe(true)
})

test('the pane says nothing more about a board that was put back a day ago (#2771)', async ($, on) => {
  const world = worldOf(GOOD)
  const noteOf = (hours: number): string => JSON.stringify({ version: 1, at: new Date(NOW - hours * 3_600_000).toISOString(), copyAt: '2026-10-15T08:00:00.000Z' })
  const line = EN.boardRestored(localStamp(Date.parse('2026-10-15T08:00:00.000Z')))
  world.files.set(NOTE, noteOf(23))
  const clock = await open($, on, world)
  expect(await healthLine($, line)).toBe(true)
  world.files.set(NOTE, noteOf(24))
  world.files.set(FILE, GOOD.replace('Ivy', 'Moss'))
  world.mtime += 1
  await clock.advance(2100)
  expect(await healthLine($, line)).toBe(false)
})

test('the pane keeps saying so for as long as the board on disk is still damaged (#2771)', async ($, on) => {
  const world = worldOf(GOOD)
  world.clockOffset = 0
  const clock = await open($, on, world)
  world.files.set(FILE, ZEROS)
  world.mtime += 1
  await clock.advance(2100)
  expect(await healthLine($, EN.boardRestored(localStamp(NOW)))).toBe(true)
  // Nothing wrote the board for more than a day, so it was not put back yet.
  world.clockOffset = 25 * 3_600_000
  await clock.advance(30_000)
  expect(await healthLine($, EN.boardRestored(localStamp(NOW)))).toBe(true)
  expect(boardOf(world)).toBe(ZEROS)
})

test('the pane says that tasks may be missing when a damaged board had no copy (#2771)', async ($, on) => {
  const world = worldOf(ZEROS, null)
  const clock = await open($, on, world)
  await clock.advance(2100)
  expect(await healthLine($, EN.boardPartLost)).toBe(true)
})

test('a board of zeros with no copy gets the block of the session and no zeros (#2771)', async ($, on) => {
  const world = worldOf(ZEROS, null)
  const clock = await open($, on, world)
  await report($, clock, 'Read the parser')
  expect(boardOf(world)).toContain('- [ ] Read the parser')
  expect(boardOf(world)).not.toContain('\0')
  expect(JSON.parse(world.files.get(NOTE) ?? '{}').copyAt).toBe(null)
})

test('the first report of a session makes the last good copy (#2771)', async ($, on) => {
  const world = worldOf(GOOD, null)
  const clock = await open($, on, world)
  await report($, clock, 'Read the parser')
  const copy = world.files.get(COPY) ?? ''
  expect(copy).toContain('### Water the plants')
  expect(copy).toContain('### Fix the export')
  expect(tempsOf(world)).toEqual([])
  // Written beside the copy, on the disk before it takes its name.
  const temp = world.flushed?.find(one => isTemp(one.path))
  expect(temp?.text).toBe(copy)
  const ran = world.ran ?? []
  const flushedAt = ran.findIndex(argv => isFor(argv, temp?.path ?? '-')), movedAt = ran.findIndex(argv => isFor(argv, temp?.path ?? '-', COPY))
  expect(flushedAt >= 0 && flushedAt < movedAt).toBe(true)
})

test('a report makes the copy again only when it is five minutes old (#2771)', async ($, on) => {
  const world = worldOf(GOOD)
  const clock = await open($, on, world)
  world.mtimes = { ...world.mtimes, [COPY]: NOW - 4 * 60_000 }
  await report($, clock, 'Read the parser')
  expect(boardOf(world)).toContain('- [ ] Read the parser')
  expect(world.files.get(COPY)).toBe(GOOD)
  await clock.advance(61_000)
  await report($, clock, 'Write the parser')
  expect(world.files.get(COPY)).toContain('- [ ] Read the parser')
  expect((world.flushed ?? []).filter(one => isTemp(one.path)).length).toBe(1)
})

test('a press in the pane makes the copy again at once (#2771)', async ($, on) => {
  const world = worldOf(GOOD)
  await open($, on, world)
  world.mtimes = { ...world.mtimes, [COPY]: NOW - 60_000 }
  await pressTick($)
  expect(boardOf(world)).toContain('- [x] Fern')
  expect(world.files.get(COPY)).toBe(boardOf(world))
})

test('Clean up in the pane makes the copy again at once, so its tasks do not come back (#2771)', async ($, on) => {
  const board = GOOD.replace('- [ ] Fern\n- [ ] Ivy\n', '- [x] Fern\n- [x] Ivy\n')
  const world = worldOf(board)
  // Done for four days, so the pane offers to put it away.
  world.files.set(seenPath(FILE), seenJson(withSeen({}, parseProgress(board), NOW - 4 * 86_400_000, {}, false, true)))
  await open($, on, world)
  world.mtimes = { ...world.mtimes, [COPY]: NOW - 60_000 }
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop', props: PROPS })
  await ui.press({ key: 'clean' })
  await ui.unmount()
  expect(boardOf(world)).not.toContain('Water the plants')
  expect(world.files.get(COPY)).toBe(boardOf(world))
})

test('a tick on a damaged board is made on the board that comes back (#2771)', async ($, on) => {
  const world = worldOf(ZEROS)
  await open($, on, world)
  await pressTick($)
  expect(boardOf(world)).not.toContain('\0')
  expect(boardOf(world)).toContain('- [x] Fern')
  expect(boardOf(world)).toContain(OTHER)
})

test('archiving on a damaged board takes the task from the board that comes back (#2771)', async ($, on) => {
  const world = worldOf(ZEROS)
  await open($, on, world)
  await $.command.run({ command: 'progress', args: 'tidy', origin: { kind: 'composer' as const }, presentation: { isFullscreen: true, columns: 160 } })
  expect(boardOf(world)).not.toContain('\0')
  expect(boardOf(world)).toContain('### Water the plants')
  expect(boardOf(world)).not.toContain('Ship the parser')
  expect(world.files.get(ARCHIVE)).toContain('Ship the parser')
})

test('a short tail of zeros is found by its place in bytes when the text has Chinese (#2771)', async ($, on) => {
  // 1,024 bytes of text, whose last character lost its end, then zeros to the end of the file: one sector of the disk.
  const start = '# 進度\n\n## Demo\n### 澆花\n- [ ] '
  const room = 1024 - new TextEncoder().encode(start).length - 2
  const whole = `${start}${'x'.repeat(room % 3)}${'水'.repeat(Math.floor(room / 3))}`
  const world = worldOf(`${whole}\uFFFD${'\0'.repeat(300)}`)
  const clock = await open($, on, world)
  await report($, clock, 'Read the parser')
  expect(boardOf(world)).not.toContain('\0')
  expect(boardOf(world)).toContain('### Water the plants')
})

test('without Node the board still comes back and the copy is still made (#2771)', async ($, on) => {
  const world = worldOf(`# Progress\n\n## Demo\n### Half a task\n- [ ] A line\n- [ ] cut${ZEROS}`)
  world.node = null
  world.mtimes = { [COPY]: NOW - 600_000 }
  const clock = await open($, on, world)
  await report($, clock, 'Read the parser')
  expect(boardOf(world)).not.toContain('\0')
  expect(boardOf(world)).toContain('### Water the plants')
  expect(tornOf(world).length).toBe(1)
  expect(world.files.get(COPY)).toContain('### Fix the export')
})

test('a question on a damaged board is not dropped from the ledger (#2771)', async ($, on) => {
  const asked = GOOD.replace('- [ ] Fern', '- [?] Which soil, peat or sand?')
  const world = worldOf(asked, asked)
  const clock = await open($, on, world)
  expect(world.files.get(QUESTIONS)).toContain('Which soil')
  world.files.set(FILE, ZEROS)
  world.mtime += 1
  await clock.advance(2100)
  await clock.advance(120_000)
  const kept = JSON.parse(world.files.get(QUESTIONS) ?? '{}') as { records?: Array<{ isUnresolved?: boolean; question?: string }> }
  expect(kept.records?.some(record => record.isUnresolved === true && JSON.stringify(record).includes('Which soil'))).toBe(true)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop', props: PROPS })
  expect(await ui.find({ type: 'Button', key: 'ask::Demo::Water the plants::0' })).toBeDefined()
  await ui.unmount()
})

test('a copy that another program made meanwhile is not replaced by an older one (#2771)', async ($, on) => {
  const world = worldOf(GOOD, null)
  const clock = await open($, on, world)
  let isMade = false
  world.duringFlush = path => {
    if (isMade || !isTemp(path)) return
    isMade = true
    world.files.set(COPY, `${GOOD}\n### Newer\n- [ ] Task\n`)
    world.mtimes = { ...world.mtimes, [COPY]: NOW + 60_000 }
  }
  await report($, clock, 'Read the parser')
  expect(isMade).toBe(true)
  expect(world.files.get(COPY)).toContain('### Newer')
  expect(tempsOf(world)).toEqual([])
})

test('a copy that waits for an earlier one is as old as its text, so a newer one of another program stays (#2771)', async ($, on) => {
  const world = worldOf(GOOD)
  const clock = await open($, on, world)
  let release!: () => void, reached!: () => void
  const held = new Promise<void>(resolve => { release = resolve }), isHeld = new Promise<void>(resolve => { reached = resolve })
  let isFirst = true
  world.holdFlush = path => {
    if (!isFirst || !isTemp(path)) return undefined
    isFirst = false
    reached()
    return held
  }
  await pressTick($)
  await isHeld
  // The task is still open in the pane from the first tick.
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop', props: PROPS })
  await ui.press({ key: 'Demo::Water the plants::tick' })
  await ui.unmount()
  expect(boardOf(world)).toContain('- [x] Ivy')
  // The board's own script saves the board and makes a copy of it, while the flush of the first press is still on its way.
  world.mtime += 1000
  world.files.set(COPY, `${GOOD}\n### Newer\n- [ ] Task\n`)
  world.mtimes = { ...world.mtimes, [COPY]: world.mtime }
  world.mtime += 1000
  release()
  const flushes = (): number => (world.flushed ?? []).filter(one => isTemp(one.path)).length
  for (let look = 0; look < 50 && (flushes() < 2 || tempsOf(world).length > 0); look += 1) await clock.advance(10)
  expect(flushes()).toBe(2)
  expect(tempsOf(world)).toEqual([])
  expect(world.files.get(COPY)).toContain('### Newer')
})

test('a damaged board is not written over while its last good copy cannot be read (#2771)', async ($, on) => {
  const world = worldOf(ZEROS)
  world.unreadable = new Set([COPY])
  const clock = await open($, on, world)
  await report($, clock, 'Read the parser')
  expect(boardOf(world)).toBe(ZEROS)
})

test('a damaged board stays as it is while what is left of it cannot be saved (#2771)', async ($, on) => {
  const damaged = `# Progress\n\n## Demo\n### Half a task\n- [ ] A line\n- [ ] cut${ZEROS}`
  const world = worldOf(damaged)
  world.unwritable = new Set([`${FILE}.torn-${sha256(damaged.slice(0, damaged.indexOf('\0'))).slice(0, 16)}`])
  const clock = await open($, on, world)
  await report($, clock, 'Read the parser')
  expect(boardOf(world)).toBe(damaged)
})

// These two hold without the change too: what must not be touched.
test('a stray zero in a whole board changes nothing about how the pane writes it (#2771)', async ($, on) => {
  const stray = GOOD.replace('- [ ] Ivy', '- [ ] Iv\0y')
  const world = worldOf(stray)
  const clock = await open($, on, world)
  await report($, clock, 'Read the parser')
  expect(boardOf(world)).toContain('- [ ] Iv\0y')
  expect(boardOf(world)).toContain('- [ ] Read the parser')
  expect(world.files.get(COPY)).toBe(GOOD)
})

test('an idle pane on a whole board reads no copy and starts no program for one (#2771)', async ($, on) => {
  const world = worldOf(GOOD)
  world.reads = []
  world.stats = []
  const clock = await open($, on, world)
  await clock.advance(30_000)
  expect([...world.reads, ...world.stats].filter(path => path.includes('last-good'))).toEqual([])
  expect((world.ran ?? []).some(argv => argv.some(arg => arg.includes('last-good')))).toBe(false)
})
