import { EN, FILE, SESSION, buildView, engineBeneath, expect, parseProgress, test, type Engine, type On, type ProgressMirror, type World } from './pane-helpers'
import { confirmKey, confirmTask } from '../hooks/blocks'
import { boardText } from '../hooks/board'
import { markApproval } from '../hooks/digest'
import { applyTaskCreate, completionKey, completionOverlay, emptyMirror } from '../hooks/mirror'
import { emptyQuestions, parseQuestions } from '../hooks/questions'
import { blockKey } from '../hooks/session-liveness'

// Claude Code goes on in the same process after /clear, under another session id and with no session.start, and a value that
// a plugin holds in `$.state` stays with the conversation it left: the next one starts with nothing (#2911).
const CLEARED = 'aaaaaaaa-6193-5040-aacc-e0546d6784f1'
const LATER = 'bbbbbbbb-6193-5040-aacc-e0546d6784f1'

const worldOf = (over: Partial<World> = {}): World => ({
  files: new Map(), mtime: 1, hasTasks: true, asked: [], store: { lang: 'en', autoConnectOff: true },
  reply: () => 'TITLE: Update colors\nCONTEXT: -\nDONE: Checked the palette\nNEXT: -\nASK: -\nWHY: -', ...over,
})

type Host = { clock: ReturnType<typeof engineBeneath>; goesBy: (id: string) => void; to: (id: string, reason?: 'clear' | 'resume', isHeard?: boolean) => Promise<void>; counted: Record<string, number>; folder: string; isStopped: boolean; hold: { key: string; release: Promise<void>; reached: () => void } | null; typed: ((text: string) => void | Promise<void>) | null }

const hostOf = ($: Engine, on: On, world: World): Host => {
  let current = SESSION
  const host: Host = { clock: null as never, goesBy: id => { current = id; states.clear() }, to: async () => undefined, counted: {}, folder: '/work/persona_framework', isStopped: false, hold: null, typed: null }
  const states = new Map<string, { value: unknown; version: number }>()
  const at = (e: { key: string; id?: string }): string => JSON.stringify([current, e.key, e.id ?? null])
  const count = (name: string): void => { host.counted[name] = (host.counted[name] ?? 0) + 1 }
  const pause = async (key: string): Promise<void> => {
    const hold = host.hold
    if (hold?.key === key) { host.hold = null; hold.reached(); await hold.release }
  }
  on('state.get', { plugin: 'agent-board' }, async ($, e) => {
    await pause(`state.get:${e.key}`)
    return { value: { value: states.get(at(e))?.value, version: states.get(at(e))?.version ?? 0 } } as never
  })
  on('state.set', { plugin: 'agent-board' }, async ($, e) => {
    await pause(`state.set:${e.key}`)
    const version = states.get(at(e))?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== version) return { value: { isSet: false, version } } as never
    states.set(at(e), { value: e.value, version: version + 1 })
    return { value: { isSet: true, version: version + 1 } } as never
  })
  host.clock = engineBeneath(((...args: Parameters<On>) => {
    // What the test holds back: the read of a key of the store, one of these two events, or the answer to a new task.
    const isNewTask = args[0] === 'tool.call' && (args[1] as { tool?: string }).tool === 'TaskCreate'
    if (args[0] === 'store.get' || args[0] === 'session.id' || args[0] === 'session.repo' || isNewTask) {
      const answer = args[0] === 'session.id' ? () => ({ value: current }) : args.at(-1) as (...given: unknown[]) => unknown
      return Reflect.apply(on, undefined, [...args.slice(0, -1), async ($: unknown, e: { key?: string }, next: unknown) => {
        const key = isNewTask ? 'TaskCreate' : e.key ?? args[0]
        count(key)
        // What was read is what stood there when it was asked for, however late it comes.
        const value = await answer($, e, next)
        await pause(key)
        return value
      }])
    }
    return Reflect.apply(on, undefined, args)
  }) as On, world)
  on('session.cwd', () => ({ value: host.folder }) as never)
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'updated' }) as never)
  // Claude Code starts the turn of a prompt before the prompt's own hooks have ended.
  on('prompt.submit', async ($, e) => { await host.typed?.(e.text); return { text: e.text, ...(host.isStopped ? { drop: 'stopped' } : {}) } as never })
  // It waits for the end's own hooks, though no longer than a moment: with `isHeard` false that has run out.
  host.to = async (id, reason = 'clear', isHeard = true) => {
    const ended = $.session.end({ reason, sessionId: current, resume: { sessionId: id } } as never)
    if (isHeard) await ended
    else { ended.catch(() => undefined); for (let step = 0; step < 50; step += 1) await Promise.resolve() }
    host.goesBy(id)
  }
  return host
}

const begin = async ($: Engine, isInteractive = true): Promise<void> => {
  await $.session.start({ cwd: '/work/persona_framework', surface: 'terminal', isInteractive } as never)
}
const turn = async ($: Engine, turnId: string, text: string): Promise<void> => { await $.turn.start({ text, turnId }) }
const over = async ($: Engine, turnId: string, answer: string): Promise<void> => {
  await $.turn.complete({ answer, durationMs: 1, isAborted: false, turnId, reason: 'answer' })
}
const task = async ($: Engine, subject: string): Promise<void> => { await $.tool.call({ tool: 'TaskCreate', subject, description: '' }) }
const edit = async ($: Engine): Promise<void> => { await $.tool.call({ tool: 'Edit', file_path: '/synthetic/colors', old_string: 'red', new_string: 'blue' }) }
const boardOf = (world: World): string => world.files.get(FILE) ?? ''
// The session's block, from its opening comment to its closing one; '' when the board has none.
const blockOf = (world: World, id: string): string => {
  const text = boardOf(world)
  const from = text.indexOf(`<!-- auto session=${id.slice(0, 8)}`)
  return from < 0 ? '' : text.slice(from, text.indexOf(`<!-- /auto session=${id.slice(0, 8)}`, from))
}
// Holds back the next read of `key`: `reached` when it is asked for, `release` lets it go.
const holding = (host: Host, key: string): { reached: Promise<void>; release: () => void } => {
  let release = (): void => undefined
  const reached = new Promise<void>(done => { host.hold = { key, reached: done, release: new Promise(go => { release = go }) } })
  return { reached, release: () => release() }
}
const storedRows = (world: World): string[] => Object.keys(world.store ?? {}).filter(key => key.startsWith('mirror:'))
const storedTasks = (world: World, id: string): string[] => ((world.store?.[`mirror:${id}`] as { tasks?: { subject: string }[] } | undefined)?.tasks ?? []).map(one => one.subject)
const settled = async (host: Host): Promise<void> => { await host.clock.advance(10) }

test('a task made after /clear is on the board under the new conversation, in the person’s language, and the old block stays as it ended (#2911)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await begin($)
  await turn($, 't1', 'Check the palette')
  await task($, 'Read the palette')
  await over($, 't1', 'Read it.')
  await settled(host)
  await host.to(CLEARED)
  const old = blockOf(world, SESSION)
  expect(old).toContain('state=ended')
  await turn($, 't2', 'Write the guide')
  await task($, 'Draft the guide')
  await settled(host)
  const block = blockOf(world, CLEARED)
  expect(block).toContain('Draft the guide')
  expect(block).toContain('state=working')
  expect(block).toContain('dir=%2Fwork%2Fpersona_framework')
  expect(block).not.toMatch(/[\u4e00-\u9fff]/)
  expect(block).not.toContain('Read the palette')
  expect(blockOf(world, SESSION)).toBe(old)
  expect(world.asked?.at(-1)).toContain('Draft the guide')
  expect(world.asked?.at(-1)).not.toMatch(/[\u4e00-\u9fff]/)
})

test('a turn with no task list after /clear is summed up on the board, its closing question included (#2911)', async ($, on) => {
  const world = worldOf({ hasTasks: false })
  const host = hostOf($, on, world)
  await begin($)
  await host.to(CLEARED)
  await turn($, 't1', 'Check the palette and update colors')
  await edit($)
  await over($, 't1', 'Checked the palette and updated colors. Blue or green?')
  await settled(host)
  const block = blockOf(world, CLEARED)
  expect(block).toContain('Checked the palette')
  expect(block).toContain('Blue or green?')
  const ledger = parseQuestions(world.files.get(FILE.replace('.md', '-questions.json')) ?? '') ?? emptyQuestions()
  const view = buildView(parseProgress(boardOf(world)), [], null, Date.parse('2026-10-16T12:00:00Z'), 0, {}, EN, [], {}, ledger)
  expect(view.waiting.map(one => one.text)).toEqual(['Blue or green?'])
  expect(boardText(view, [], EN)).toContain('Blue or green?')
})

test('the folder moved to before /clear is the one the new block names (#2911)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await begin($)
  host.folder = '/work/other'
  await host.to(CLEARED)
  await turn($, 't1', 'Write the guide')
  await task($, 'Draft the guide')
  await settled(host)
  expect(blockOf(world, CLEARED)).toContain('dir=%2Fwork%2Fother')
})

test('a project that is slow to look up holds the first turn after /clear back for a second, and the next turn makes the row (#2911)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await begin($)
  await host.to(CLEARED)
  const { reached, release } = holding(host, 'session.repo')
  let isHeldBack = true
  const started = turn($, 't1', 'Write the guide').then(() => { isHeldBack = false })
  await reached
  await host.clock.advance(999)
  expect(isHeldBack).toBe(true)
  await host.clock.advance(1)
  await started
  await task($, 'Draft the guide')
  release()
  await settled(host)
  expect(blockOf(world, CLEARED)).toBe('')
  expect(storedRows(world)).not.toContain(`mirror:${CLEARED}`)
  await over($, 't1', 'Drafted.')
  await turn($, 't2', 'Go on')
  await task($, 'Check the links')
  await settled(host)
  expect(blockOf(world, CLEARED)).toContain('Check the links')
})

test('notifications stay off after /clear for a person who turned them off (#2911)', async ($, on) => {
  const world = worldOf({ store: { lang: 'en', autoConnectOff: true, notifyOff: true } })
  const notified: string[] = []
  on('ui.notify', ($, e) => { notified.push(e.text); return { value: { isSent: true as const, channel: 'terminal_bell' as const } } })
  const host = hostOf($, on, world)
  await begin($)
  await host.to(CLEARED)
  await turn($, 't2', 'Write the guide')
  await task($, 'Draft the guide')
  await over($, 't2', 'Drafted. Blue or green?')
  await settled(host)
  expect(blockOf(world, CLEARED)).toContain('Blue or green?')
  expect(notified).toEqual([])
})

test('notifications turned off before /clear stay off after it, and can be turned on again there (#2911)', async ($, on) => {
  const world = worldOf()
  const notified: string[] = []
  on('ui.notify', ($, e) => { notified.push(e.text); return { value: { isSent: true as const, channel: 'terminal_bell' as const } } })
  const host = hostOf($, on, world)
  await begin($)
  await $.command.run({ command: 'progress', args: 'notify off' } as never)
  await host.to(CLEARED)
  await turn($, 't1', 'Write the guide')
  await task($, 'Draft the guide')
  await over($, 't1', 'Drafted. Blue or green?')
  await settled(host)
  expect(blockOf(world, CLEARED)).toContain('Blue or green?')
  expect(notified).toEqual([])
  await $.command.run({ command: 'progress', args: 'notify on' } as never)
  await host.to(LATER)
  await turn($, 't2', 'Paint the door')
  await task($, 'Mix the paint')
  await over($, 't2', 'Mixed. Large or small?')
  await settled(host)
  expect(notified).toHaveLength(1)
  expect(notified[0]).toContain('Mix the paint')
})

test('notifications turned on while the plugin still reads that they are off are on, after /clear too (#2911)', async ($, on) => {
  const world = worldOf({ store: { lang: 'en', autoConnectOff: true, notifyOff: true } })
  const notified: string[] = []
  on('ui.notify', ($, e) => { notified.push(e.text); return { value: { isSent: true as const, channel: 'terminal_bell' as const } } })
  const host = hostOf($, on, world)
  const read = holding(host, 'notifyOff')
  const started = begin($)
  await read.reached
  // The press has its answer before that read has come back.
  const answer = await $.command.run({ command: 'progress', args: 'notify on' } as never) as { text?: string }
  expect(answer.text).toBe(EN.notifyOn)
  read.release()
  await started
  await host.to(CLEARED)
  await turn($, 't1', 'Write the guide')
  await task($, 'Draft the guide')
  await over($, 't1', 'Drafted. Blue or green?')
  await settled(host)
  expect(notified).toHaveLength(1)
  expect(notified[0]).toContain('Draft the guide')
})

test('a session whose own start is still reading its row at /clear does not take the next one’s place (#2911)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  const read = holding(host, `mirror:${SESSION}`)
  const started = begin($)
  await read.reached
  await host.to(CLEARED)
  await turn($, 't1', 'Count the pages')
  await task($, 'Count the first chapter')
  read.release()
  await started
  await task($, 'Count the second chapter')
  await settled(host)
  expect(blockOf(world, CLEARED)).toContain('Count the first chapter')
  expect(blockOf(world, CLEARED)).toContain('Count the second chapter')
  expect(blockOf(world, SESSION)).toBe('')
  expect(storedRows(world)).toEqual([`mirror:${CLEARED}`])
})

test('the next conversation is on the board although the end of the one before it still waits for its last summary (#2911)', async ($, on) => {
  const world = worldOf({ hasTasks: false })
  const host = hostOf($, on, world)
  await begin($)
  await turn($, 't1', 'Check the palette')
  await edit($)
  let release = (): void => undefined
  const reached = new Promise<void>(done => { world.holdStore = { key: `mirror:${SESSION}`, reached: done, release: new Promise(go => { release = go }) } })
  const ended = over($, 't1', 'Checked the palette.')
  await host.clock.advance(10)
  await reached
  await host.to(CLEARED, 'clear', false)
  const started = turn($, 't2', 'Count the pages')
  await host.clock.advance(3_000)
  await started
  world.hasTasks = true
  await task($, 'Count the first chapter')
  await settled(host)
  expect(blockOf(world, CLEARED)).toContain('Count the first chapter')
  release()
  await ended
  await settled(host)
  expect(blockOf(world, CLEARED)).toContain('Count the first chapter')
})

test('a turn that still asks whether it is a board message at /clear leaves the next turn its own words (#2911)', async ($, on) => {
  const world = worldOf({ hasTasks: false, store: { lang: 'en' }, reply: prompt => `TITLE: Work\nCONTEXT: -\nDONE: ${prompt.includes('Count the pages') ? 'Counted the pages' : 'Checked the palette'}\nNEXT: -\nASK: -\nWHY: -` })
  const host = hostOf($, on, world)
  await begin($)
  const asked = holding(host, 'state.get:receiver')
  const left = turn($, 't1', 'Check the palette')
  await asked.reached
  await host.to(CLEARED, 'clear', false)
  await host.clock.advance(600)
  await turn($, 't2', 'Count the pages')
  await edit($)
  asked.release()
  await left
  await over($, 't2', 'Done.')
  await settled(host)
  expect(blockOf(world, CLEARED)).toContain('Counted the pages')
  expect(world.asked?.join('\n')).not.toContain('Check the palette')
})

test('a notice about a job of the conversation that was left ends no job of the new one (#2911)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  on('tool.call', { tool: 'SyntheticBackground' }, () => ({ result: 'started' }) as never)
  await begin($)
  await turn($, 't1', 'Check the palette')
  let release = (): void => undefined
  const reached = new Promise<void>(done => {
    host.typed = () => { host.typed = null; done(); return new Promise(go => { release = go }) }
  })
  const notice = $.prompt.submit({ text: '<task-notification></task-notification>', origin: { kind: 'task-notification' }, turnId: 't1', wait: false } as never)
  await reached
  await host.to(CLEARED)
  await turn($, 't2', 'Write the guide')
  await task($, 'Draft the guide')
  release()
  await notice
  await $.tool.call({ tool: 'SyntheticBackground', run_in_background: true } as never)
  await over($, 't2', 'It runs.')
  await settled(host)
  expect(world.store?.[`mirror:${CLEARED}`]).toMatchObject({ backgroundJobs: 1 })
})

test('other work in the project is told once to a session of Claude Code, and not again after /clear (#2911)', async ($, on) => {
  const file = '# 專案進度\n\n## persona_framework\n<!-- auto session=a81d0c42 agent=codex state=working updated=2026-10-16T11:00:00.000Z -->\n### Other work\n- [~] One\n<!-- /auto session=a81d0c42 -->\n'
  const world = worldOf({ files: new Map([[FILE, file]]), appended: [] })
  const host = hostOf($, on, world)
  await begin($)
  await turn($, 't1', 'Check the palette')
  expect(world.appended?.length).toBe(1)
  await host.to(CLEARED)
  await host.clock.advance(6_000)
  await turn($, 't2', 'Write the guide')
  await settled(host)
  expect(world.appended?.length).toBe(1)
  // Nor is it noted as told, so that the conversation is told when Claude Code starts with it.
  expect(Object.keys(world.store ?? {}).filter(key => key.startsWith('hinted:'))).toEqual([`hinted:${SESSION}`])
})

test('a conversation begun with /clear and left without a prompt leaves nothing on the board, nor in the store (#2911)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  on('session.compact', () => ({ messages: [{ role: 'user', text: 'Nothing yet.', toolUses: [] }] }) as never)
  await begin($)
  await turn($, 't1', 'Check the palette')
  await task($, 'Read the palette')
  await over($, 't1', 'Read it.')
  await settled(host)
  await host.to(CLEARED)
  const before = boardOf(world)
  await host.clock.advance(6_000)
  await $.session.compact({ trigger: 'manual', messages: [] } as never)
  await host.clock.advance(6_000)
  await host.to(LATER)
  await host.clock.advance(6_000)
  expect(boardOf(world)).toBe(before)
  expect(before).toContain('Read the palette')
  expect(storedRows(world)).toEqual([`mirror:${SESSION}`])
  await turn($, 't2', 'Write the guide')
  await task($, 'Draft the guide')
  await settled(host)
  expect(blockOf(world, LATER)).toContain('Draft the guide')
  expect(boardOf(world)).not.toContain(CLEARED.slice(0, 8))
})

// The model's answer about the conversation that was left comes when the next one has its own block.
const held = (world: World): { reached: Promise<void>; release: () => void } => {
  let release = (): void => undefined
  const reached = new Promise<void>(done => { world.holdComplete = { reached: done, release: new Promise(go => { release = go }) } })
  return { reached, release: () => release() }
}

test('a summary of the conversation before /clear that comes late stays out of the new one (#2911)', async ($, on) => {
  const world = worldOf({ hasTasks: false, reply: prompt => `TITLE: ${prompt.includes('Count the pages') ? 'Pages' : 'Colors'}\nCONTEXT: -\nDONE: ${prompt.includes('Count the pages') ? 'Counted the pages' : 'Checked the palette'}\nNEXT: -\nASK: -\nWHY: -` })
  const host = hostOf($, on, world)
  await begin($)
  await turn($, 't1', 'Check the palette')
  await edit($)
  const late = held(world)
  await over($, 't1', 'Checked the palette.')
  const ticking = host.clock.advance(5)
  await late.reached
  await host.to(CLEARED)
  await turn($, 't2', 'Count the pages')
  await edit($)
  await over($, 't2', 'Counted the pages.')
  await settled(host)
  const before = blockOf(world, CLEARED)
  expect(before).toContain('Counted the pages')
  late.release()
  await ticking
  await settled(host)
  expect(blockOf(world, CLEARED)).toBe(before)
  expect(boardOf(world)).not.toContain('Checked the palette')
})

test('a name for the task list before /clear that comes late stays off the new one (#2911)', async ($, on) => {
  const world = worldOf({ reply: prompt => prompt.includes('Read the palette') ? 'Choose the new colors\nThe old palette is hard to read.' : 'Write the setup guide\nNew people get lost at the first step.' })
  const host = hostOf($, on, world)
  await begin($)
  await turn($, 't1', 'Check the palette')
  const late = held(world)
  await task($, 'Read the palette')
  const ticking = host.clock.advance(5)
  await late.reached
  await over($, 't1', 'Read it.')
  await host.to(CLEARED)
  await turn($, 't2', 'Write the guide')
  await task($, 'Draft the guide')
  await settled(host)
  expect(blockOf(world, CLEARED)).toContain('### Write the setup guide')
  late.release()
  await ticking
  await settled(host)
  await over($, 't2', 'Drafted.')
  await settled(host)
  expect(blockOf(world, CLEARED)).toContain('### Write the setup guide')
  expect(blockOf(world, CLEARED)).not.toContain('The old palette is hard to read')
})

test('a name that comes late stays off the new conversation when both were begun by clearing the same one (#2911)', async ($, on) => {
  const world = worldOf({ reply: prompt => prompt.includes('Read the palette') ? 'Choose the new colors\nThe old palette is hard to read.' : 'Write the setup guide\nNew people get lost at the first step.' })
  const host = hostOf($, on, world)
  await begin($)
  await host.to(CLEARED)
  await turn($, 't1', 'Check the palette')
  const late = held(world)
  await task($, 'Read the palette')
  const ticking = host.clock.advance(5)
  await late.reached
  await over($, 't1', 'Read it.')
  await host.to(SESSION, 'resume')
  await host.to(LATER)
  await turn($, 't2', 'Write the guide')
  await task($, 'Draft the guide')
  await settled(host)
  expect(blockOf(world, LATER)).toContain('### Write the setup guide')
  late.release()
  await ticking
  await settled(host)
  await over($, 't2', 'Drafted.')
  await settled(host)
  expect(blockOf(world, LATER)).toContain('### Write the setup guide')
  expect(blockOf(world, LATER)).not.toContain('The old palette is hard to read')
})

test('a new name for the grown task list before /clear that comes late stays off the new one (#2911)', async ($, on) => {
  const world = worldOf({ reply: prompt => prompt.includes('Read the palette') ? 'Choose the new colors\nThe old palette is hard to read.' : 'Write the setup guide\nNew people get lost at the first step.' })
  const host = hostOf($, on, world)
  await begin($)
  await turn($, 't1', 'Check the palette')
  await task($, 'Read the palette')
  await settled(host)
  for (const one of ['Change the reds', 'Change the blues', 'Change the greens']) await task($, one)
  await settled(host)
  const late = held(world)
  await over($, 't1', 'Four left.')
  const ticking = host.clock.advance(5)
  await late.reached
  await host.to(CLEARED)
  await turn($, 't2', 'Write the guide')
  await task($, 'Draft the guide')
  await settled(host)
  expect(blockOf(world, CLEARED)).toContain('### Write the setup guide')
  late.release()
  await ticking
  await settled(host)
  await over($, 't2', 'Drafted.')
  await settled(host)
  expect(blockOf(world, CLEARED)).toContain('### Write the setup guide')
  expect(blockOf(world, CLEARED)).not.toContain('The old palette is hard to read')
})

test('a hand-over line written for the conversation before /clear stays off the new one (#2911)', async ($, on) => {
  const world = worldOf({ reply: prompt => prompt.includes('The palette is half done') ? 'Go on with the palette' : 'Write the setup guide\nNew people get lost at the first step.' })
  const host = hostOf($, on, world)
  on('session.compact', () => ({ messages: [{ role: 'user' as const, text: 'The palette is half done', toolUses: [] }] }) as never)
  await begin($)
  await turn($, 't1', 'Check the palette')
  await task($, 'Read the palette')
  await settled(host)
  const late = held(world)
  await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'Check the palette', toolUses: [] }] } as never)
  const ticking = host.clock.advance(5)
  await late.reached
  await over($, 't1', 'Read it.')
  await host.to(CLEARED)
  await turn($, 't2', 'Write the guide')
  await task($, 'Draft the guide')
  await settled(host)
  late.release()
  await ticking
  await settled(host)
  await over($, 't2', 'Drafted.')
  await settled(host)
  expect(blockOf(world, CLEARED)).toContain('Draft the guide')
  expect(boardOf(world)).not.toContain('Go on with the palette')
})

test('a `claude -p` run that goes on under another id still leaves no block (#2911)', async ($, on) => {
  const world = worldOf({ hasNoSurface: true })
  const host = hostOf($, on, world)
  await begin($, false)
  await host.to(CLEARED)
  await turn($, 't2', 'Write the guide')
  await task($, 'Draft the guide')
  await over($, 't2', 'Drafted.')
  await settled(host)
  expect(boardOf(world)).not.toContain('auto session=')
})

test('a turn that ended right before /clear is not summed up into the new conversation (#2911)', async ($, on) => {
  const world = worldOf({ hasTasks: false, reply: prompt => `TITLE: Work\nCONTEXT: -\nDONE: ${prompt.includes('Count the pages') ? 'Counted the pages' : 'Checked the palette'}\nNEXT: -\nASK: -\nWHY: -` })
  const host = hostOf($, on, world)
  await begin($)
  await turn($, 't1', 'Check the palette')
  await edit($)
  // Its summary is put off by a moment, and the new conversation has its row before that.
  await over($, 't1', 'Checked the palette.')
  await host.to(CLEARED)
  await turn($, 't2', 'Count the pages')
  await edit($)
  await over($, 't2', 'Counted the pages.')
  await settled(host)
  expect(blockOf(world, CLEARED)).toContain('Counted the pages')
  expect(boardOf(world)).not.toContain('Checked the palette')
  // Nor is the model asked about it.
  expect(world.asked?.join('\n')).not.toContain('Check the palette')
})

test('a compaction right before /clear leaves no hand-over line in the new conversation (#2911)', async ($, on) => {
  const world = worldOf({ reply: prompt => prompt.includes('The palette is half done') ? 'Go on with the palette' : 'Write the setup guide\nNew people get lost at the first step.' })
  const host = hostOf($, on, world)
  on('session.compact', () => ({ messages: [{ role: 'user' as const, text: 'The palette is half done', toolUses: [] }] }) as never)
  await begin($)
  await turn($, 't1', 'Check the palette')
  await task($, 'Read the palette')
  await over($, 't1', 'Read it.')
  await settled(host)
  await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'Check the palette', toolUses: [] }] } as never)
  await host.to(CLEARED)
  await turn($, 't2', 'Write the guide')
  await task($, 'Draft the guide')
  await settled(host)
  await over($, 't2', 'Drafted.')
  await settled(host)
  expect(blockOf(world, CLEARED)).toContain('Draft the guide')
  expect(boardOf(world)).not.toContain('Go on with the palette')
  expect(world.asked?.join('\n')).not.toContain('The palette is half done')
})

test('a turn whose start outlives its conversation leaves the next turn its own words (#2911)', async ($, on) => {
  const world = worldOf({ hasTasks: false })
  const host = hostOf($, on, world)
  await begin($)
  await host.to(LATER)
  const { reached, release } = holding(host, 'session.repo')
  const left = turn($, 't2', 'Write the guide')
  await reached
  await host.to(CLEARED)
  // The older turn goes on while the newer one is making its row.
  const newer = holding(host, 'session.repo')
  const next = turn($, 't3', 'Count the pages')
  await newer.reached
  release()
  await left
  newer.release()
  await next
  await edit($)
  await over($, 't3', 'Counted the pages.')
  await settled(host)
  expect(blockOf(world, CLEARED)).toContain('auto session=')
  expect(world.asked?.at(-1)).toContain('Count the pages')
  expect(world.asked?.join('\n')).not.toContain('Write the guide')
  expect((world.store?.[`mirror:${CLEARED}`] as { firstPrompt?: string } | undefined)?.firstPrompt).toBe('Count the pages')
  expect(storedRows(world)).toEqual([`mirror:${CLEARED}`])
  expect(blockOf(world, LATER)).toBe('')
})

test('a task made right before /clear does not take the name from the first task after it (#2911)', async ($, on) => {
  const world = worldOf({ reply: prompt => prompt.includes('Read the palette') ? 'Choose the new colors\nThe old palette is hard to read.' : 'Write the setup guide\nNew people get lost at the first step.' })
  const host = hostOf($, on, world)
  await begin($)
  await turn($, 't1', 'Check the palette')
  // The naming is put off by a moment, and the new conversation has a task before that.
  await task($, 'Read the palette')
  await host.to(CLEARED)
  await turn($, 't2', 'Write the guide')
  await task($, 'Draft the guide')
  await settled(host)
  await over($, 't2', 'Drafted.')
  await settled(host)
  expect(blockOf(world, CLEARED)).toContain('### Write the setup guide')
})

test('a task of the conversation before /clear that Claude Code answers for late stays off the new one (#2911)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await begin($)
  await turn($, 't1', 'Check the palette')
  const answer = holding(host, 'TaskCreate')
  const late = task($, 'Read the palette')
  await answer.reached
  await host.to(CLEARED)
  await turn($, 't2', 'Write the guide')
  await task($, 'Draft the guide')
  await settled(host)
  const block = blockOf(world, CLEARED)
  expect(block).toContain('Draft the guide')
  answer.release()
  await late
  await settled(host)
  expect(blockOf(world, CLEARED)).toBe(block)
  await over($, 't2', 'Drafted.')
  await settled(host)
  expect(blockOf(world, CLEARED)).not.toContain('Read the palette')
})

test('a save of the conversation before /clear that lands late stays with that one’s row (#2911)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await begin($)
  await turn($, 't1', 'Check the palette')
  await task($, 'Read the palette')
  await settled(host)
  const { reached, release } = holding(host, 'state.set:mine')
  const ended = over($, 't1', 'Read it. Blue or green?')
  await reached
  await host.to(CLEARED, 'clear', false)
  await turn($, 't2', 'Write the guide')
  await task($, 'Draft the guide')
  release()
  await ended
  await settled(host)
  const block = blockOf(world, CLEARED)
  expect(block).toContain('Draft the guide')
  expect(block).toContain('state=working')
  expect(block).not.toContain('Blue or green?')
  expect(block).not.toContain('Read the palette')
})

test('a turn start that comes before Claude Code goes by the new id leaves the old row as it was, and the next turn makes the new one (#2911)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await begin($)
  await turn($, 't1', 'Check the palette')
  await task($, 'Read the palette')
  await over($, 't1', 'Read it.')
  await settled(host)
  await $.session.end({ reason: 'clear', sessionId: SESSION, resume: { sessionId: CLEARED } } as never)
  const old = blockOf(world, SESSION)
  const kept = JSON.stringify(world.store?.[`mirror:${SESSION}`])
  await turn($, 't2', 'Write the guide')
  await settled(host)
  expect(blockOf(world, SESSION)).toBe(old)
  expect(JSON.stringify(world.store?.[`mirror:${SESSION}`])).toBe(kept)
  host.goesBy(CLEARED)
  await turn($, 't3', 'Go on')
  await task($, 'Draft the guide')
  await settled(host)
  expect(blockOf(world, SESSION)).toBe(old)
  expect(blockOf(world, CLEARED)).toContain('Draft the guide')
})

test('a turn start that ends after the next turn has begun leaves the row that one made (#2911)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await begin($)
  await host.to(CLEARED)
  const { reached, release } = holding(host, 'session.repo')
  const late = turn($, 't1', 'Write the guide')
  await reached
  await turn($, 't2', 'Draft it first')
  await task($, 'Draft the guide')
  release()
  await late
  await task($, 'Check the links')
  await settled(host)
  expect(blockOf(world, CLEARED)).toContain('Draft the guide')
  expect(blockOf(world, CLEARED)).toContain('Check the links')
})

test('a turn start that is still on its way at the next /clear leaves no row behind (#2911)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await begin($)
  await host.to(CLEARED)
  const { reached, release } = holding(host, 'session.id')
  const left = turn($, 't1', 'Write the guide')
  await reached
  await host.to(LATER)
  release()
  await left
  await turn($, 't2', 'Count the pages')
  await task($, 'Count the first chapter')
  await settled(host)
  expect(blockOf(world, LATER)).toContain('Count the first chapter')
  expect(storedRows(world)).toEqual([`mirror:${LATER}`])
  expect((world.store?.[`mirror:${LATER}`] as { firstPrompt?: string } | undefined)?.firstPrompt).toBe('Count the pages')
})

test('a row that is still being written at the next /clear does not stay (#2911)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await begin($)
  await host.to(CLEARED)
  const { reached, release } = holding(host, 'state.set:mineAfter')
  const left = turn($, 't1', 'Write the guide')
  await reached
  await over($, 't1', 'Written.')
  await host.to(LATER)
  await turn($, 't2', 'Count the pages')
  await task($, 'Count the first chapter')
  release()
  await left
  await settled(host)
  expect(blockOf(world, LATER)).toContain('Count the first chapter')
  expect(blockOf(world, CLEARED)).toBe('')
  expect(storedRows(world)).toEqual([`mirror:${LATER}`])
})

test('the turns after the first one find the row there and do not begin it anew (#2911)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await begin($)
  await host.to(CLEARED)
  await turn($, 't1', 'Write the guide')
  await task($, 'Draft the guide')
  await over($, 't1', 'Drafted.')
  await settled(host)
  const asked = host.counted['session.repo']
  await turn($, 't2', 'Go on')
  expect(host.counted['session.repo']).toBe(asked)
  await task($, 'Check the links')
  await settled(host)
  expect(blockOf(world, CLEARED)).toContain('Draft the guide')
  expect(blockOf(world, CLEARED)).toContain('Check the links')
})

// Two conversations: one with a task, and after a /clear another one with a task of its own.
const twoConversations = async ($: Engine, host: Host): Promise<void> => {
  await begin($)
  await turn($, 't1', 'Check the palette')
  await task($, 'Read the palette')
  await over($, 't1', 'Read it.')
  await host.to(CLEARED)
  await turn($, 't2', 'Write the guide')
  await task($, 'Draft the guide')
  await over($, 't2', 'Drafted.')
  await settled(host)
}

test('a conversation gone back to with /resume goes on in its own block, and a /clear after it begins a new one (#2911)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await twoConversations($, host)
  await host.to(SESSION, 'resume')
  await turn($, 't3', 'Go on with the palette')
  await task($, 'Mix the palette')
  await settled(host)
  const first = blockOf(world, SESSION)
  expect(first).toContain('state=working')
  expect(first).toContain('Read the palette')
  expect(first).toContain('Mix the palette')
  const second = blockOf(world, CLEARED)
  expect(second).toContain('state=ended')
  expect(second).toContain('Draft the guide')
  expect(second).not.toContain('Mix the palette')
  // What is kept for the next start of Claude Code holds it too.
  expect(storedTasks(world, SESSION)).toEqual(['Read the palette', 'Mix the palette'])
  await host.to(LATER)
  await turn($, 't4', 'Count the pages')
  await task($, 'Count the first chapter')
  await settled(host)
  expect(blockOf(world, LATER)).toContain('Count the first chapter')
  expect(blockOf(world, LATER)).not.toContain('palette')
  expect(blockOf(world, SESSION)).toContain('state=ended')
})

test('a conversation gone back to with /resume and left without a prompt stays as it was (#2911, guard)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await twoConversations($, host)
  const block = blockOf(world, SESSION)
  const kept = JSON.stringify(world.store?.[`mirror:${SESSION}`])
  await host.to(SESSION, 'resume')
  await settled(host)
  await $.session.end({ reason: 'prompt_input_exit', sessionId: SESSION } as never)
  await settled(host)
  expect(block).toContain('state=ended')
  expect(blockOf(world, SESSION)).toBe(block)
  expect(JSON.stringify(world.store?.[`mirror:${SESSION}`])).toBe(kept)
})

// A conversation that ended its turn on a question, with another one open.
const askedAndLeft = async ($: Engine, host: Host): Promise<void> => {
  await begin($)
  await turn($, 't1', 'Check the palette')
  await task($, 'Read the palette')
  await over($, 't1', 'Should I use blue or green?')
  await settled(host)
  await host.to(CLEARED)
  await turn($, 't2', 'Write the guide')
}
// Claude Code starts the turn of a prompt once that one is through the plugin, or while it is still on its way.
const firstPrompt = (isWithin: boolean) => async ($: Engine, on: On): Promise<void> => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await askedAndLeft($, host)
  await host.to(SESSION, 'resume')
  expect(blockOf(world, SESSION)).toContain('Should I use blue or green?')
  expect(blockOf(world, SESSION)).not.toContain('replied=')
  await settled(host)
  let started: Promise<void> | null = null
  if (isWithin) host.typed = async () => { started = turn($, 't3', 'Blue') }
  await $.prompt.submit({ text: 'Blue', origin: { kind: 'composer' }, wait: false } as never)
  await (started ?? turn($, 't3', 'Blue'))
  await settled(host)
  expect(blockOf(world, SESSION)).toContain('state=working')
  expect(blockOf(world, SESSION)).toContain('replied=')
}
test('the first prompt after a /resume answers the question that the conversation ended on (#2911)', firstPrompt(false))
test('the first prompt after a /resume answers that question too when its turn starts while it is on its way (#2911)', firstPrompt(true))

test('the first prompt after a /resume answers that question also when another plugin stops a second one before the turn has begun (#2911)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await askedAndLeft($, host)
  await host.to(SESSION, 'resume')
  await settled(host)
  await $.prompt.submit({ text: 'Blue', origin: { kind: 'composer' }, wait: false } as never)
  const read = holding(host, `mirror:${SESSION}`)
  const turning = turn($, 't3', 'Blue')
  await Promise.race([read.reached, turning])
  host.isStopped = true
  await $.prompt.submit({ text: 'And then?', origin: { kind: 'composer' }, wait: false } as never)
  read.release()
  await turning
  await settled(host)
  expect(blockOf(world, SESSION)).toContain('state=working')
  expect(blockOf(world, SESSION)).toContain('replied=')
})

test('a prompt that another plugin stops after a /resume answers no question (#2911, guard)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await askedAndLeft($, host)
  await host.to(SESSION, 'resume')
  host.typed = async () => { await turn($, 't3', '<task-notification><tool-use-id>elsewhere</tool-use-id></task-notification>') }
  host.isStopped = true
  await settled(host)
  await $.prompt.submit({ text: 'Blue', origin: { kind: 'composer' }, wait: false } as never)
  await settled(host)
  expect(blockOf(world, SESSION)).toContain('Should I use blue or green?')
  expect(blockOf(world, SESSION)).not.toContain('replied=')
})

test('a prompt whose turn could not read the stored list does not answer the question in a later turn after /resume (#2911)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await askedAndLeft($, host)
  await host.to(SESSION, 'resume')
  await settled(host)
  world.failStore = (operation, key) => operation === 'get' && key === `mirror:${SESSION}`
  host.typed = text => turn($, 't3', text)
  await $.prompt.submit({ text: 'What is on the board?', origin: { kind: 'composer' }, wait: false } as never)
  await over($, 't3', 'Two tasks.')
  world.failStore = undefined
  await turn($, 't4', '<task-notification><tool-use-id>elsewhere</tool-use-id></task-notification>')
  await settled(host)
  expect(blockOf(world, SESSION)).toContain('state=working')
  expect(blockOf(world, SESSION)).toContain('Read the palette')
  expect(blockOf(world, SESSION)).toMatch(/^- \[\?\] .*Should I use blue or green\?/m)
  expect(blockOf(world, SESSION)).not.toContain('replied=')
})

test('a /resume of the very conversation that is open leaves its block and its stored list as they ended (#2911, guard)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await begin($)
  await turn($, 't1', 'Check the palette')
  await task($, 'Read the palette')
  await over($, 't1', 'Read it.')
  await host.to(SESSION, 'resume')
  await turn($, 't2', 'Go on with the palette')
  await task($, 'Mix the palette')
  await settled(host)
  expect(blockOf(world, SESSION)).toContain('state=ended')
  expect(blockOf(world, SESSION)).not.toContain('Mix the palette')
  expect(storedTasks(world, SESSION)).toEqual(['Read the palette'])
})

// Two conversations of one process, and then back to the first one.
const leftAndBack = async ($: Engine, on: On, between: (world: World) => void): Promise<World> => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await begin($)
  await turn($, 't1', 'Check the palette')
  await task($, 'Read the palette')
  await over($, 't1', 'Read it.')
  await host.to(CLEARED)
  await turn($, 't2', 'Write the guide')
  await settled(host)
  between(world)
  await host.to(SESSION, 'resume')
  await turn($, 't3', 'Go on with the palette')
  await task($, 'Mix the palette')
  await settled(host)
  return world
}

test('a task marked done in the pane after a /clear stays done when /resume goes back to its conversation (#2911)', async ($, on) => {
  const key = `mirror:${SESSION}`
  const world = await leftAndBack($, on, ({ store }) => {
    const ticked = completionOverlay(key, store?.[key] as ProgressMirror, Date.parse('2026-10-16T12:10:00Z'))
    Object.assign(store ?? {}, { [completionKey(ticked)]: ticked })
  })
  expect(blockOf(world, SESSION)).toContain('- [x] Read the palette')
  expect(blockOf(world, SESSION)).toContain('- [ ] Mix the palette')
})

test('a conversation whose stored list and block were tidied away begins a new list after /resume (#2911)', async ($, on) => {
  const world = await leftAndBack($, on, ({ store, files }) => {
    delete store?.[`mirror:${SESSION}`]
    files.set(FILE, '')
  })
  expect(storedTasks(world, SESSION)).toEqual(['Mix the palette'])
  expect(blockOf(world, SESSION)).toContain('- [ ] Mix the palette')
  expect(blockOf(world, SESSION)).not.toContain('Read the palette')
})

test('a name that was not taken up when the conversation ended leaves its stored list as it ended (#2911, guard)', async ($, on) => {
  const world = worldOf({ reply: () => 'Update the colors\nThe old ones are hard to read.' })
  const host = hostOf($, on, world)
  await begin($)
  await turn($, 't1', 'Check the palette')
  const named = held(world)
  await task($, 'Read the palette')
  await over($, 't1', 'Read it.')
  const ticking = host.clock.advance(5)
  await named.reached
  // Both change the same row: the end first, then the name, which is made from the row as it was before the end.
  const ending = holding(host, 'state.set:mine')
  const left = host.to(CLEARED)
  await ending.reached
  const naming = holding(host, 'state.set:mine')
  named.release()
  await naming.reached
  ending.release()
  await left
  naming.release()
  await ticking
  await settled(host)
  expect((world.store?.[`mirror:${SESSION}`] as ProgressMirror).state).toBe('ended')
  expect(blockOf(world, SESSION)).toContain('state=ended')
})

test('a save of one conversation that never ends does not hold up the row of another after /resume (#2911)', async ($, on) => {
  const world = worldOf({ reply: () => 'Update the guide\nIt is short.' })
  const host = hostOf($, on, world)
  await begin($)
  await turn($, 't1', 'Check the palette')
  await task($, 'Read the palette')
  await over($, 't1', 'Read it.')
  await host.to(CLEARED)
  await turn($, 't2', 'Write the guide')
  const named = held(world)
  await task($, 'Draft the guide')
  host.clock.advance(5).catch(() => undefined)
  await named.reached
  const reached = new Promise<void>(done => { world.holdStore = { key: `mirror:${CLEARED}`, reached: done, release: new Promise(() => undefined) } })
  named.release()
  await reached
  await host.to(SESSION, 'resume')
  // No time passes meanwhile.
  await turn($, 't3', 'Go on with the palette')
  await task($, 'Mix the palette')
  await settled(host)
  expect(blockOf(world, SESSION)).toContain('state=working')
  expect(storedTasks(world, SESSION)).toEqual(['Read the palette', 'Mix the palette'])
})

test('an end that is still being written at the next /resume and /clear is on the board (#2911, guard)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await begin($)
  await turn($, 't1', 'Check the palette')
  await task($, 'Read the palette')
  await settled(host)
  let release = (): void => undefined
  const go = new Promise<void>(done => { release = done })
  const reached = new Promise<void>(done => {
    world.beforeRead = path => {
      if (path !== FILE || (world.store?.[`mirror:${SESSION}`] as { state?: string }).state !== 'ended') return
      world.beforeRead = undefined
      done()
      return go
    }
  })
  // Claude Code waits for an end no longer than a moment.
  $.session.end({ reason: 'resume', sessionId: SESSION, resume: { sessionId: SESSION } } as never).catch(() => undefined)
  await reached
  host.goesBy(SESSION)
  const started = turn($, 't2', 'Go on with the palette')
  await settled(host)
  await host.clock.advance(1000)
  await started
  await host.to(LATER, 'clear', false)
  release()
  await settled(host)
  expect(blockOf(world, SESSION)).toContain('state=ended')
  expect(blockOf(world, SESSION)).toContain('Read the palette')
})

test('a conversation from an earlier start of Claude Code is on the board after /resume, its left-over approval step taken back (#2911)', async ($, on) => {
  const at = Date.parse('2026-10-16T11:00:00Z')
  const row = applyTaskCreate(emptyMirror(LATER, 'persona_framework', at, '/work/persona_framework'), { subject: 'Count the last chapter', description: '' } as never, '1', at)
  const world = worldOf({ store: { lang: 'en', autoConnectOff: true, [`mirror:${LATER}`]: markApproval(row, 'Allow Bash') } })
  const host = hostOf($, on, world)
  await begin($)
  await host.to(LATER, 'resume')
  await turn($, 't1', 'Go on')
  await settled(host)
  expect(blockOf(world, LATER)).toContain('Count the last chapter')
  expect(blockOf(world, LATER)).toContain('state=working')
  expect(blockOf(world, LATER)).not.toContain('Allow Bash')
})

test('a conversation that the plugin has nothing stored for is on the board after /resume, with its next task (#2911)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await begin($)
  await host.to(LATER, 'resume')
  await turn($, 't1', 'Count the pages')
  await task($, 'Count the first chapter')
  await settled(host)
  expect(blockOf(world, LATER)).toContain('Count the first chapter')
  expect(blockOf(world, LATER)).toContain('state=working')
  expect(storedRows(world)).toEqual([`mirror:${LATER}`])
})

test('a task marked done on the board between two starts of Claude Code does not come back open after /resume (#2911)', async ($, on) => {
  const at = Date.parse('2026-10-16T11:00:00Z')
  const row = applyTaskCreate(emptyMirror(LATER, 'persona_framework', at, '/work/persona_framework'), { subject: 'Count the last chapter', description: '' } as never, '9', at)
  const ticked = completionOverlay(`mirror:${LATER}`, row, at + 1000)
  const world = worldOf({ store: { lang: 'en', autoConnectOff: true, [`mirror:${LATER}`]: row, [completionKey(ticked)]: ticked } })
  const host = hostOf($, on, world)
  await begin($)
  await host.to(LATER, 'resume')
  await turn($, 't1', 'Go on')
  await task($, 'Count the index')
  await settled(host)
  expect(blockOf(world, LATER)).toContain('Count the index')
  expect(blockOf(world, LATER)).not.toContain('- [ ] Count the last chapter')
  expect((world.store?.[`mirror:${LATER}`] as { tasks: { subject: string; status: string }[] }).tasks.map(one => `${one.subject}: ${one.status}`)).toEqual(['Count the last chapter: completed', 'Count the index: pending'])
})

test('a stored list that takes too long to read leaves the conversation as it was until the next turn after /resume (#2911)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await twoConversations($, host)
  const block = blockOf(world, SESSION)
  const kept = JSON.stringify(world.store?.[`mirror:${SESSION}`])
  await host.to(SESSION, 'resume')
  const read = holding(host, `mirror:${SESSION}`)
  let isHeldBack = true
  const started = turn($, 't3', 'Go on with the palette').then(() => { isHeldBack = false })
  await Promise.race([read.reached, started])
  await host.clock.advance(999)
  expect(isHeldBack).toBe(true)
  await host.clock.advance(1)
  await started
  read.release()
  await settled(host)
  expect(blockOf(world, SESSION)).toBe(block)
  expect(JSON.stringify(world.store?.[`mirror:${SESSION}`])).toBe(kept)
  await over($, 't3', 'Done.')
  await turn($, 't4', 'Now mix it')
  await task($, 'Mix the palette')
  await settled(host)
  expect(blockOf(world, SESSION)).toContain('state=working')
  expect(blockOf(world, SESSION)).toContain('Read the palette')
  expect(blockOf(world, SESSION)).toContain('Mix the palette')
})

// A /resume, and what comes before Claude Code goes by the id of the conversation gone back to. Its own turn comes after that.
const beforeTheId = (early: ($: Engine) => Promise<unknown>) => async ($: Engine, on: On): Promise<void> => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await twoConversations($, host)
  await $.session.end({ reason: 'resume', sessionId: CLEARED, resume: { sessionId: SESSION } } as never)
  await settled(host)
  const left = blockOf(world, CLEARED)
  const kept = JSON.stringify(world.store?.[`mirror:${CLEARED}`])
  expect(left).toContain('state=ended')
  await early($)
  await settled(host)
  host.goesBy(SESSION)
  await turn($, 't4', 'Go on with the palette')
  await task($, 'Mix the palette')
  await settled(host)
  expect(blockOf(world, CLEARED)).toBe(left)
  expect(JSON.stringify(world.store?.[`mirror:${CLEARED}`])).toBe(kept)
  expect(blockOf(world, SESSION)).toContain('state=working')
  expect(storedTasks(world, SESSION)).toEqual(['Read the palette', 'Mix the palette'])
}
test('a prompt that comes before Claude Code goes by the id of the conversation gone back to takes no other row into it (#2911)', beforeTheId($ =>
  $.prompt.submit({ text: 'Go on with the palette', origin: { kind: 'composer' }, turnId: 't4', wait: false } as never)))
test('a turn that starts before Claude Code goes by that id leaves the row to the next one (#2911)', beforeTheId(async $ => {
  await turn($, 't3', 'Go on with the palette')
  await task($, 'Draw the palette')
  await over($, 't3', 'Drawn.')
}))

// The conversation that is left the second time has not had a turn, so nothing of it is in the state.
test('a turn that starts too early after two /resume in a row takes no other row into the conversation gone back to (#2911)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await twoConversations($, host)
  await host.to(SESSION, 'resume')
  await settled(host)
  const block = blockOf(world, SESSION)
  const kept = JSON.stringify(world.store?.[`mirror:${SESSION}`])
  await $.session.end({ reason: 'resume', sessionId: SESSION, resume: { sessionId: CLEARED } } as never)
  const read = holding(host, `mirror:${SESSION}`)
  const turning = turn($, 't3', 'Go on with the guide')
  await Promise.race([read.reached, turning])
  host.goesBy(CLEARED)
  read.release()
  await turning
  await over($, 't3', 'Done.')
  await turn($, 't4', 'Add a picture')
  await task($, 'Add a picture')
  await settled(host)
  expect(blockOf(world, SESSION)).toBe(block)
  expect(JSON.stringify(world.store?.[`mirror:${SESSION}`])).toBe(kept)
  expect(blockOf(world, CLEARED)).toContain('state=working')
  expect(storedTasks(world, CLEARED)).toEqual(['Draft the guide', 'Add a picture'])
})

test('a name that comes late from before a /clear stays off the same conversation once /resume has gone back to it (#2911)', async ($, on) => {
  const world = worldOf({ reply: prompt => prompt.includes('Mix the palette') ? 'Mix the new colors\nThe old ones are hard to read.' : 'An older name\nAn older reason.' })
  const host = hostOf($, on, world)
  await begin($)
  await turn($, 't1', 'Check the palette')
  const late = held(world)
  await task($, 'Read the palette')
  const ticking = host.clock.advance(5)
  await late.reached
  await over($, 't1', 'Read it.')
  await host.to(CLEARED)
  await turn($, 't2', 'Write the guide')
  await host.to(SESSION, 'resume')
  await turn($, 't3', 'Go on with the palette')
  await task($, 'Mix the palette')
  await settled(host)
  late.release()
  await ticking
  await settled(host)
  expect(blockOf(world, SESSION)).toContain('Mix the palette')
  expect(blockOf(world, SESSION)).not.toContain('An older')
  expect(storedTasks(world, SESSION)).toEqual(['Read the palette', 'Mix the palette'])
  expect(JSON.stringify(world.store?.[`mirror:${SESSION}`])).not.toContain('An older')
})

// What Done on the page, or in the terminal board, writes: the block and its marks, and nothing that the plugin stores.
const pressDone = (world: World, id: string, at: number, isGone = false): void => {
  const session = id.slice(0, 8)
  const project = parseProgress(boardOf(world)).find(one => one.tasks.some(row => row.auto?.session === session))
  const row = project?.tasks.find(one => one.auto?.session === session)
  if (project === undefined || row === undefined) throw new Error('no such task on the board')
  const ref = { project: project.name, title: row.title, line: row.line, session, expected: confirmKey(project.name, row, 1) }
  const done = confirmTask(boardOf(world), ref, at, EN, {}, undefined, isGone && row.auto !== null ? new Set([blockKey(row.auto)]) : new Set())
  if (done === null) throw new Error('the board refuses this Done')
  writeBoard(world, done.text)
}
const writeBoard = (world: World, text: string): void => {
  world.files.set(FILE, text)
  world.mtime += 1
}
// Claude Code starts again on the same conversation: what the plugin held for it is gone, what it stored is not.
const startAgain = async ($: Engine, host: Host): Promise<void> => {
  host.goesBy(SESSION)
  await begin($)
}
const closeIt = async ($: Engine, host: Host): Promise<void> => {
  await $.session.end({ reason: 'prompt_input_exit', sessionId: SESSION } as never)
  await settled(host)
}
// A conversation with one task in progress and one still to do, its turn over.
const halfDone = async ($: Engine, host: Host): Promise<void> => {
  await begin($)
  await turn($, 't1', 'Check the palette')
  await task($, 'Read the palette')
  await task($, 'Mix the colors')
  await $.tool.call({ tool: 'TaskUpdate', taskId: '1', status: 'in_progress' })
  await over($, 't1', 'Read half of it.')
  await settled(host)
}
const marksOf = (world: World, id = SESSION): string[] => [/state=\w+/.exec(blockOf(world, id))?.[0] ?? '', ...[...blockOf(world, id).matchAll(/^- (\[.\] .*)$/gm)].map(one => one[1] ?? '')]
const DONE = ['state=done', '[x] Read the palette', '[x] Mix the colors']
const PRESSED_AT = Date.parse('2026-10-16T12:30:00Z')

test('a task that the page marked done stays done when its conversation is opened and closed without a turn (#2918)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await halfDone($, host)
  await closeIt($, host)
  pressDone(world, SESSION, PRESSED_AT)
  const pressed = blockOf(world, SESSION)
  for (let times = 0; times < 2; times += 1) {
    await startAgain($, host)
    await closeIt($, host)
    expect(marksOf(world)).toEqual(DONE)
    expect(blockOf(world, SESSION)).toBe(pressed)
  }
})

test('a task that the page marked done after half a day without a word stays done when its window is closed (#2918)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await halfDone($, host)
  const asItWas = blockOf(world, SESSION)
  pressDone(world, SESSION, Date.parse('2026-10-17T01:00:00Z'))
  await closeIt($, host)
  expect(asItWas).toContain('state=waiting')
  expect(marksOf(world)).toEqual(DONE)
})

test('a task with an open question that the page marked done stays done at the next /clear, and the question stays away (#2918)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await begin($)
  await turn($, 't1', 'Check the palette')
  await task($, 'Read the palette')
  await over($, 't1', 'Should I use blue or green?')
  await closeIt($, host)
  expect(blockOf(world, SESSION)).toMatch(/^- \[\?\] .*Should I use blue or green\?/m)
  pressDone(world, SESSION, PRESSED_AT, true)
  await startAgain($, host)
  await host.to(CLEARED)
  await settled(host)
  expect(blockOf(world, SESSION)).toContain('state=done')
  expect(blockOf(world, SESSION)).not.toMatch(/^- \[[ ~?>!]\]/m)
})

test('a task that the page marked done is as Claude has it once its conversation goes on (#2918, guard)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await halfDone($, host)
  await closeIt($, host)
  pressDone(world, SESSION, PRESSED_AT)
  await startAgain($, host)
  await turn($, 't2', 'Go on')
  await settled(host)
  expect(marksOf(world)).toEqual(['state=working', '[~] Read the palette', '[ ] Mix the colors'])
  await over($, 't2', 'Read some more.')
  await closeIt($, host)
  expect(marksOf(world)).toEqual(['state=ended', '[~] Read the palette', '[ ] Mix the colors'])
})

test('a step that someone opened again in the file after a Done is written as the list has it (#2918, guard)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await halfDone($, host)
  await closeIt($, host)
  pressDone(world, SESSION, PRESSED_AT)
  writeBoard(world, boardOf(world).replace('- [x] Mix the colors', '- [ ] Mix the colors'))
  await startAgain($, host)
  await closeIt($, host)
  expect(marksOf(world)).toEqual(['state=ended', '[~] Read the palette', '[ ] Mix the colors'])
})

test('a Done on the block of another conversation that shares the short id closes nothing (#2918, guard)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await halfDone($, host)
  await closeIt($, host)
  pressDone(world, SESSION, PRESSED_AT)
  // An old block that names its conversation by the eight characters alone.
  writeBoard(world, boardOf(world).replace(` resume=${SESSION}`, ''))
  await startAgain($, host)
  await closeIt($, host)
  expect(marksOf(world)).toEqual(['state=ended', '[~] Read the palette', '[ ] Mix the colors'])
})

test('a block that reads done without a mark of a press is written as the list has it (#2918, guard)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await halfDone($, host)
  await closeIt($, host)
  pressDone(world, SESSION, PRESSED_AT)
  writeBoard(world, boardOf(world).replace(' reported=', ' x-reported='))
  await startAgain($, host)
  await closeIt($, host)
  expect(marksOf(world)).toEqual(['state=ended', '[~] Read the palette', '[ ] Mix the colors'])
})

// A conversation that ended on a question and was marked done, whose list then changed in the store alone: Claude Code was cut off
// after it stored the change and before it wrote the block. What the block says after the next start and end.
const storedAfterDone = async ($: Engine, on: On, change: (task: ProgressMirror['tasks'][number]) => object): Promise<string> => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await begin($)
  await turn($, 't1', 'Check the palette')
  await task($, 'Read the palette')
  await over($, 't1', 'Should I use the new one?')
  await closeIt($, host)
  pressDone(world, SESSION, PRESSED_AT, true)
  const stored = world.store?.[`mirror:${SESSION}`] as ProgressMirror
  Object.assign(world.store ?? {}, { [`mirror:${SESSION}`]: { ...stored, tasks: stored.tasks.map(one => ({ ...one, ...change(one) })) } })
  await startAgain($, host)
  await closeIt($, host)
  return blockOf(world, SESSION)
}

test('a question asked again in the same words that was stored after a Done is on the board at the next end (#2918, guard)', async ($, on) => {
  const block = await storedAfterDone($, on, one => ({ questionRevision: String(Number(one.questionRevision) + 1) }))
  expect(block).toMatch(/^- \[\?\] .*Should I use the new one\?/m)
})

test('choices that were stored for a question after a Done are on the board at the next end, with the question (#2918, guard)', async ($, on) => {
  const block = await storedAfterDone($, on, () => ({ options: ['Blue', 'Green'] }))
  expect(block).toMatch(/^- \[\?\] .*Should I use the new one\?/m)
  expect(block).toContain('<!-- options=["Blue","Green"] -->')
})

test('a question that a turn ends on after a Done pressed while it ran is on the board, also once the conversation is closed (#2918, guard)', async ($, on) => {
  const world = worldOf()
  const host = hostOf($, on, world)
  await halfDone($, host)
  await turn($, 't2', 'Go on')
  await settled(host)
  // The process looks gone to the board, which takes the press for that reason alone.
  pressDone(world, SESSION, Date.parse('2026-10-16T12:00:01Z'), true)
  expect(marksOf(world)).toEqual(DONE)
  await host.clock.advance(5000)
  await over($, 't2', 'Should I use blue or green?')
  await settled(host)
  expect(blockOf(world, SESSION)).toContain('state=waiting')
  expect(blockOf(world, SESSION)).toMatch(/^- \[\?\] .*Should I use blue or green\?/m)
  await closeIt($, host)
  expect(blockOf(world, SESSION)).toMatch(/^- \[\?\] .*Should I use blue or green\?/m)
})
