import { test, expect } from 'claude-code/testing'
import { groupBoard } from '../hooks/grouping'
import { buildView } from '../hooks/view'
import { parseProgress } from '../hooks/parse'
import { serveModel } from '../hooks/serve'
import { heavyProgress, KIT_NOW } from './kit/heavy-text'
import type { Grouping, GroupingAsk, GroupingDone, GroupingInput, GroupingRetained, GroupingRow, GroupingTurn } from '../hooks/grouping'
import type { ServeModel } from '../hooks/serve'
import { EN } from '../hooks/strings-en'
import { ZH_TW } from '../hooks/i18n'
import { ZH_CN } from '../hooks/strings-zh-cn'

const NOW = Date.parse('2026-10-28T12:00:00Z')
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const ago = (ms: number): number => NOW - ms

const row = (agent: string, project: string, title: string, over: Partial<GroupingRow> = {}): GroupingRow => ({
  key: `row:${project}::${title}`,
  project,
  title,
  context: '',
  status: 'Working',
  tone: 'quiet',
  when: '',
  agent,
  done: 0,
  total: 0,
  due: null,
  pr: '',
  steps: [],
  next: null,
  canArchive: false,
  canConfirm: false,
  archiveNote: '',
  resume: null,
  handoff: '',
  isAsking: false,
  question: '',
  send: 'none',
  session: '',
  fp: '',
  where: '',
  info: '',
  isSending: false,
  hasCopyBox: false,
  ...over,
})

const ask = (agent: string, project: string, task: string, text: string, over: Partial<GroupingAsk> = {}): GroupingAsk => ({
  key: `ask:${project}::${task}::1`,
  project,
  agent,
  task,
  text,
  note: '',
  context: '',
  kind: 'reply',
  chip: '',
  answers: [],
  command: null,
  link: null,
  canTick: false,
  canHide: false,
  archiveNote: '',
  send: 'none',
  session: '',
  fp: '',
  where: '',
  info: '',
  back: '',
  sessionId: null,
  reopen: null,
  isSending: false,
  ...over,
})

const retained = (agent: string, project: string, task: string, text: string, over: Partial<GroupingRetained> = {}): GroupingRetained => ({ key: `older:${project}::${task}::${text}`, canHide: false, project, agent, task, text, note: '', context: '', when: '', ...over })

const turn = (agent: string, project: string, text: string, isQuestion: boolean, over: Partial<GroupingTurn> = {}): GroupingTurn => ({ key: `turn:${agent}:${project}:${text.length}`, project, agent, text, isQuestion, info: '', ...over })

const done = (project: string, title: string, over: Partial<GroupingDone> = {}): GroupingDone => ({ project, title, when: '', ...over })

const board = (over: Partial<GroupingInput> = {}): GroupingInput => ({ asks: [], reminder: [], older: [], idle: [], stopped: [], groups: [], turns: [], recent: [], ...over })

// The page's groups: one per heading, in the order the headings first appear.
const grouped = (rows: GroupingRow[]): GroupingInput['groups'] => {
  const byProject = new Map<string, GroupingRow[]>()
  for (const one of rows) byProject.set(one.project, [...(byProject.get(one.project) ?? []), one])

  return [...byProject].map(([project, list]) => ({ project, rows: list }))
}

const none = (): null => null

const titles = (list: ReadonlyArray<{ title: string }>): string[] => list.map(one => one.title)

test('grouping puts every task and question under its agent with open, needs, stopped and done counts', () => {
  // An empty board has no agent group and nothing to show; the same model type the page builds is accepted as it is.
  const empty: ServeModel = { counts: { waiting: 0, active: 0, due: 0, today: 0 }, hidden: [], asks: [], reminder: [], older: [], idle: [], stopped: [], groups: [], turns: [], recent: [] }
  const nothing = groupBoard(empty, NOW, none, EN)
  expect(nothing.agents).toEqual([])
  expect(nothing.needs).toEqual({ n: 0, questions: 0, stuck: 0, cards: [], older: [], olderLabel: '', waitingOthers: [], waitingOthersLabel: '' })
  expect(nothing.all.isHidden).toBe(true)
  expect(nothing.all.counts).toEqual({ open: 0, needs: 0, stopped: 0, done: 0, older: 0 })
  expect('own' in nothing).toBe(false)
  expect(nothing.working).toEqual([])
  expect(nothing.projects).toEqual([])

  const claudeRows = [
    row('', 'demo', 'Draft the synthetic report', { at: ago(5 * MIN) }),
    row('', 'demo', '修正同步問題', { at: ago(3 * HOUR) }),
    // Same time, so the input order stands: sorting never looks at the words.
    row('', 'demo', 'Zulu synthetic', { at: ago(2 * DAY) }),
    row('', 'demo', 'Alpha synthetic', { at: ago(2 * DAY) }),
  ]
  const codexOpen = [row('codex', 'demo', 'Port the parser', { at: ago(10 * MIN) }), row('codex', 'demo', 'Write the notes', { at: ago(DAY) })]
  const model = board({
    asks: [ask('codex', 'demo', 'Port the parser', 'Merge the synthetic branch, OK?', { at: ago(MIN) }), ask('', 'Home', 'Pay the synthetic invoice', 'Which synthetic account?', { isOwn: true })],
    groups: grouped([...claudeRows, ...codexOpen, row('', 'Home', 'Pay the synthetic invoice', { isOwn: true, at: ago(HOUR) })]),
    stopped: [
      row('', 'demo', 'Old synthetic spike', { at: ago(6 * DAY) }),
      row('codex', 'demo', 'Retire the flag', { at: ago(4 * DAY) }),
      row('dot', 'demo', 'Review the synthetic card', { at: ago(DAY) }),
      row('Robo-7', 'demo', 'Idle synthetic helper', { at: ago(3 * DAY) }),
    ],
    idle: [row('codex', 'demo', 'Dormant branch', { at: ago(9 * DAY) })],
    recent: [
      // No agent: the model did not say whose it was, so it is under no agent.
      done('demo', 'Ship the synthetic demo', { at: ago(HOUR) }),
      done('demo', 'Rename the synthetic module', { agent: 'codex', at: ago(2 * DAY) }),
      done('demo', 'Retired long ago', { agent: 'codex', at: ago(8 * DAY) }),
      done('Home', 'Call the synthetic plumber', { isOwn: true, at: ago(DAY) }),
    ],
    // Only the mark makes a group for an agent with no task.
    agents: [{ agent: 'cursor', unreadable: true }, { agent: 'gemini' }],
  })
  const result = groupBoard(model, NOW, none, EN)

  // Most recent activity first; an agent with nothing dated goes last, whatever its place in the input.
  expect(result.agents.map(group => group.agent)).toEqual(['codex', 'claude', 'dot', 'robo-7', 'cursor'])
  const [codex, claude, dot, robo, cursor] = result.agents
  expect(claude?.counts).toEqual({ open: 4, needs: 0, stopped: 1, done: 0, older: 0 })
  expect(codex?.counts).toEqual({ open: 2, needs: 1, stopped: 2, done: 1, older: 0 })
  expect(dot?.counts).toEqual({ open: 0, needs: 0, stopped: 1, done: 0, older: 0 })
  expect(robo?.counts).toEqual({ open: 0, needs: 0, stopped: 1, done: 0, older: 0 })
  expect(cursor?.counts).toEqual({ open: 0, needs: 0, stopped: 0, done: 0, older: 0 })
  expect(cursor?.isUnreadable).toBe(true)
  expect(claude?.isUnreadable).toBe(false)
  expect('own' in result).toBe(false)

  // Brand name and icon from the tables; an unknown agent keeps its id and gets a letter tile.
  expect([claude?.name, claude?.icon]).toEqual(['Claude Code', 'claude-code'])
  expect([codex?.name, codex?.icon]).toEqual(['Codex', 'codex'])
  expect([dot?.name, dot?.icon]).toEqual(['dot', 'letter:D'])
  expect([robo?.name, robo?.icon]).toEqual(['Robo-7', 'letter:R'])
  expect(claude?.last).toBe(ago(5 * MIN))
  expect(cursor?.last).toBe(0)

  // Lists are newest first by time alone: Chinese and English titles, and a tie in input order.
  expect(titles(claude?.open ?? [])).toEqual(['Draft the synthetic report', '修正同步問題', 'Zulu synthetic', 'Alpha synthetic'])
  // The codex task that has a question card is not also listed as open.
  expect(titles(codex?.open ?? [])).toEqual(['Write the notes'])
  expect(titles(codex?.stopped ?? [])).toEqual(['Retire the flag', 'Dormant branch'])
  expect(codex?.stopped.map(one => one.isIdle)).toEqual([false, true])
  expect(titles(codex?.done ?? [])).toEqual(['Rename the synthetic module'])
  expect(titles(claude?.done ?? [])).toEqual([])
  expect(codex?.cards.map(card => card.type)).toEqual(['question'])
  expect(result.all.cards.filter(card => card.isOwn).map(card => [card.agent, card.isOwn])).toEqual([['', true]])

  // All holds every row, including anonymous hand-kept ones.
  expect(result.all.isHidden).toBe(false)
  expect(result.all.counts).toEqual({ open: 7, needs: 2, stopped: 5, done: 3, older: 0 })
  expect(result.all.stopped.map(one => one.agent)).toEqual(['dot', 'robo-7', 'codex', 'claude', 'codex'])
  // A finished task with no agent is in All and under nobody: it makes no group and is not Claude Code's.
  expect(titles(result.all.done)).toEqual(['Ship the synthetic demo', 'Call the synthetic plumber', 'Rename the synthetic module'])
  expect(result.all.done[0]?.agent).toBe('')
  expect(result.all.done[0]?.isOwn).toBe(false)
  expect(result.agents.reduce((sum, group) => sum + group.counts.stopped, 0)).toBe(result.all.counts.stopped)
  // Needs you spans anonymous hand-kept questions too.
  expect(result.needs.n).toBe(2)

  // One agent only: the group is still there, and All is hidden.
  const single = groupBoard(board({ groups: grouped([row('', 'demo', 'Only synthetic task', { at: ago(MIN) })]) }), NOW, none, EN)
  expect(single.agents.map(group => group.agent)).toEqual(['claude'])
  expect(single.agents[0]?.counts.open).toBe(1)
  expect(single.all.isHidden).toBe(true)
  expect(single.all.counts.open).toBe(1)

  // A finished task whose agent is not said makes no group of its own and is not credited to anyone; a hand-kept one is the person's.
  const unsaid = groupBoard(board({ recent: [done('demo', 'Unsaid synthetic task', { at: ago(HOUR) }), done('Home', 'Water the synthetic plants', { isOwn: true, at: ago(HOUR) })] }), NOW, none, EN)
  expect(unsaid.agents).toEqual([])
  expect(unsaid.all.counts.done).toBe(2)
  expect(titles(unsaid.all.done)).toEqual(['Unsaid synthetic task', 'Water the synthetic plants'])

  // An explicit empty agent is Claude Code's wire value, and an unassigned task sets nobody's time.
  const explicit = groupBoard(board({ recent: [done('demo', 'Ship the synthetic demo', { at: ago(HOUR) }), done('demo', 'Finish the synthetic notes', { agent: '', at: ago(2 * HOUR) })] }), NOW, none, EN)
  expect(explicit.agents.map(group => group.agent)).toEqual(['claude'])
  expect(explicit.agents[0]?.counts.done).toBe(1)
  expect(titles(explicit.agents[0]?.done ?? [])).toEqual(['Finish the synthetic notes'])
  expect(explicit.agents[0]?.last).toBe(ago(2 * HOUR))
  expect(explicit.all.counts.done).toBe(2)

  // The producer gives a waiting task a question and no row. It is one open task, however many questions it has.
  const waiting = ask('grok', 'demo', 'Waiting synthetic task', 'Which synthetic option?')
  const oneQuestion = groupBoard(board({ asks: [waiting] }), NOW, none, EN)
  expect(oneQuestion.agents.map(group => group.agent)).toEqual(['grok'])
  expect(oneQuestion.agents[0]?.counts).toEqual({ open: 1, needs: 1, stopped: 0, done: 0, older: 0 })
  expect(oneQuestion.agents[0]?.open).toEqual([])
  expect(oneQuestion.projects).toEqual([{ name: 'demo', open: 1 }])
  expect(oneQuestion.working).toEqual([])
  const twoQuestions = groupBoard(board({ asks: [waiting, ask('grok', 'demo', 'Waiting synthetic task', 'Which other synthetic option?', { key: 'ask:demo::Waiting synthetic task::2' })] }), NOW, none, EN)
  expect(twoQuestions.agents[0]?.counts).toEqual({ open: 1, needs: 2, stopped: 0, done: 0, older: 0 })
  expect(twoQuestions.all.counts.open).toBe(1)
  expect(twoQuestions.projects).toEqual([{ name: 'demo', open: 1 }])
  expect(twoQuestions.agents[0]?.open).toEqual([])
  expect(twoQuestions.working).toEqual([])

  // Four tasks finished today: the producer shows three in `recent` and puts the fourth on the stopped shelf.
  const today = (isFinished: boolean): Grouping => {
    const items = [
      done('demo', 'Finished one', { agent: 'codex', at: ago(HOUR) }),
      done('demo', 'Finished two', { agent: 'codex', at: ago(2 * HOUR) }),
      done('demo', 'Finished three', { agent: 'codex', at: ago(3 * HOUR) }),
    ]
    const four = done('demo', 'Finished four', { agent: 'codex', at: ago(4 * HOUR) })

    return groupBoard(board({ recent: items, stopped: [row('codex', 'demo', 'Finished four', { at: ago(4 * HOUR) })], ...(isFinished ? { finished: [...items, four] } : {}) }), NOW, none, EN)
  }
  const withFinished = today(true).agents[0]
  expect(withFinished?.counts).toEqual({ open: 0, needs: 0, stopped: 0, done: 4, older: 0 })
  expect(withFinished?.stopped).toEqual([])
  expect(titles(withFinished?.done ?? [])).toEqual(['Finished one', 'Finished two', 'Finished three', 'Finished four'])
  // Without the field the board reads as before: three done and the fourth stopped.
  const withoutFinished = today(false).agents[0]
  expect(withoutFinished?.counts).toEqual({ open: 0, needs: 0, stopped: 1, done: 3, older: 0 })

  // A finished task with a key takes exactly its own row, even when another row has the same heading and title.
  const keyed = groupBoard(
    board({
      stopped: [row('codex', 'demo', 'Shared synthetic title', { key: 'row:codex-copy' }), row('gemini', 'demo', 'Shared synthetic title', { key: 'row:gemini-copy' })],
      finished: [done('demo', 'Shared synthetic title', { key: 'row:gemini-copy', agent: 'gemini', at: ago(HOUR) })],
    }),
    NOW,
    none,
    EN,
  )
  expect(keyed.agents.map(group => [group.agent, group.counts.stopped, group.counts.done])).toEqual([['gemini', 0, 1], ['codex', 1, 0]])
  expect(keyed.all.done[0]?.key).toBe('row:gemini-copy')

  // Only counted completions replace stopped rows; ownership and duplicate rows stay distinct.
  const matched = groupBoard(board({
    idle: [row('codex', 'demo', 'Shared finish', { key: 'idle:first', stuck: { reason: 'Synthetic idle wait' } })],
    stopped: [
      row('codex', 'demo', 'Shared finish', { key: 'stopped:second' }),
      row('gemini', 'demo', 'Shared finish', { key: 'stopped:other-agent' }),
      row('', 'Home', 'Own finish', { key: 'stopped:claude' }),
      row('', 'Home', 'Own finish', { key: 'stopped:own', isOwn: true }),
      row('cursor', 'demo', 'Unassigned finish', { stuck: { reason: 'Synthetic stopped wait' } }),
      row('codex', 'demo', 'Outside the week'),
      row('codex', 'demo', 'Finished helper', { isRun: true }),
      row('codex', 'demo', 'Unmatched key'),
    ],
    groups: grouped([row('codex', 'demo', 'Open finish')]),
    recent: [done('demo', 'Ignored recent task', { agent: 'grok' })],
    finished: [
      done('demo', 'Shared finish', { agent: 'CODEX' }),
      done('demo', 'Shared finish', { agent: 'codex' }),
      done('Home', 'Own finish', { isOwn: true }),
      done('demo', 'Unassigned finish'),
      done('demo', 'Outside the week', { agent: 'codex', at: ago(7 * DAY + 1) }),
      done('demo', 'Finished helper', { agent: 'codex', isRun: true }),
      done('demo', 'Unmatched key', { agent: 'codex', key: 'missing:row' }),
      done('demo', 'Open finish', { agent: 'codex' }),
      done('demo', 'Exactly a week', { agent: 'codex', at: ago(7 * DAY) }),
    ],
  }), NOW, none, EN)
  expect(matched.agents.map(group => group.agent)).toEqual(['codex', 'gemini', 'claude'])
  expect(matched.all.stopped.map(task => task.key)).toEqual(['stopped:other-agent', 'stopped:claude', 'row:demo::Outside the week', 'row:demo::Unmatched key'])
  expect(matched.needs.stuck).toBe(0)
  expect(matched.all.done.map(task => task.key)).toEqual(['done::demo::Exactly a week', 'done::demo::Shared finish', 'done::demo::Shared finish#2', 'done::Home::Own finish', 'done::demo::Unassigned finish', 'missing:row', 'done::demo::Open finish'])
  expect(matched.all.counts.done).toBe(7)
  expect(matched.all.done.some(task => task.title === 'Own finish' && task.isOwn)).toBe(true)
  expect(titles(matched.all.open)).toEqual(['Open finish'])
  const noFinished = groupBoard(board({ recent: [done('demo', 'Ignored synthetic recent', { agent: 'codex' })], finished: [] }), NOW, none, EN)
  expect(noFinished.all.done).toEqual([])
  expect(noFinished.agents).toEqual([])

  // No row, question or finished task has a time: agents come in the order the input first names them,
  // every list keeps the input order, nothing is working now, and a finished task with no time still counts.
  const undated = groupBoard(
    board({
      asks: [ask('gemini', 'demo', 'Pick one', 'Which synthetic one?')],
      idle: [row('codex', 'demo', 'Idle synthetic task')],
      stopped: [row('codex', 'demo', 'Shelved synthetic task')],
      groups: grouped([row('', 'demo', 'First synthetic task'), row('codex', 'demo', 'Second synthetic task'), row('codex', 'demo', 'Third synthetic task')]),
      recent: [done('demo', 'Finished synthetic task', { agent: 'codex' }), done('demo', 'Finished by Claude', { agent: '' })],
    }),
    NOW,
    none,
    EN,
  )
  expect(undated.agents.map(group => group.agent)).toEqual(['gemini', 'codex', 'claude'])
  expect(undated.agents.map(group => group.last)).toEqual([0, 0, 0])
  const [gemini, codexUndated, claudeUndated] = undated.agents
  expect(gemini?.counts).toEqual({ open: 1, needs: 1, stopped: 0, done: 0, older: 0 })
  expect(titles(codexUndated?.open ?? [])).toEqual(['Second synthetic task', 'Third synthetic task'])
  expect(titles(codexUndated?.stopped ?? [])).toEqual(['Idle synthetic task', 'Shelved synthetic task'])
  expect(titles(codexUndated?.done ?? [])).toEqual(['Finished synthetic task'])
  expect(titles(claudeUndated?.open ?? [])).toEqual(['First synthetic task'])
  expect(titles(claudeUndated?.done ?? [])).toEqual(['Finished by Claude'])
  expect(undated.needs.cards.map(card => card.task)).toEqual(['Pick one'])
  expect(titles(undated.all.open)).toEqual(['First synthetic task', 'Second synthetic task', 'Third synthetic task'])
  expect(titles(undated.all.stopped)).toEqual(['Idle synthetic task', 'Shelved synthetic task'])
  expect(titles(undated.all.done)).toEqual(['Finished synthetic task', 'Finished by Claude'])
  expect(undated.working).toEqual([])
})

test('Working now leaves out a row whose only step is a hook placeholder, and a doing step quiet for over two hours', () => {
  const step = (text: string, status: string) => ({ text, note: '', status, isCurrent: status === 'doing' })
  const rows = [
    row('codex', 'demo', 'Idle Codex', { at: ago(MIN), steps: [step(EN.codexLifecycle, 'todo')] }),
    row('cursor', 'demo', 'Idle Cursor', { at: ago(MIN), steps: [step(ZH_TW.localAgentLifecycle, 'todo')] }),
    row('codex', 'demo', 'Codex turn with no plan yet', { at: ago(MIN) }),
    row('', 'demo', 'Long step', { at: ago(90 * MIN), steps: [step('Run the build', 'doing')] }),
    row('', 'demo', 'Killed mid-step', { at: ago(3 * HOUR), steps: [step('Run the build', 'doing')] }),
    // An idle row keeps its placeholder beside the question the hook closed once it was answered (#1067).
    row('codex', 'demo', 'Idle Codex after an answer', { at: ago(MIN), steps: [step(EN.codexLifecycle, 'todo'), step('Which folder should I use?', 'done')] }),
    row('grok', 'demo', 'Idle Grok after an answer', { at: ago(MIN), steps: [step(ZH_TW.localAgentLifecycle, 'todo'), step('Should I pick tea or coffee?', 'done')] }),
    // A working row's placeholder is left out of its steps, so the answered question alone keeps it in Working.
    row('codex', 'demo', 'Codex at work after an answer', { at: ago(MIN), steps: [step('Which folder should I use?', 'done')] }),
  ]
  const result = groupBoard(board({ groups: grouped(rows) }), NOW, none, EN)
  expect(titles(result.working)).toEqual(['Codex turn with no plan yet', 'Codex at work after an answer', 'Long step'])
})

test('two folders asking the same words under one agent show two Needs you cards on the agent-first page', () => {
  const asks = [
    ask('codex', 'demo', 'Port the parser', 'Merge the synthetic branch, OK?', { key: 'ask:one', dir: '/work/one', at: ago(4 * MIN) }),
    ask('codex', 'demo', 'Port the parser', 'Merge the synthetic branch, OK?', { key: 'ask:two', dir: '/work/two', at: ago(2 * MIN) }),
  ]
  const rows = [
    row('codex', 'demo', 'Port the parser', { key: 'row:one', dir: '/work/one' }),
    row('codex', 'demo', 'Port the parser', { key: 'row:two', dir: '/work/two' }),
  ]
  // Waiting tasks may have no row, or only one folder may still have a row on the open shelf.
  for (const open of [[], rows.slice(0, 1), rows]) {
    const result = groupBoard(board({ asks, groups: grouped(open) }), NOW, none, EN)
    expect(result.needs.n).toBe(2)
    expect(result.needs.questions).toBe(2)
    expect(result.needs.cards.map(card => card.key)).toEqual(['ask:two', 'ask:one'])
    const codex = result.agents.find(group => group.agent === 'codex')
    expect(codex?.counts).toEqual({ open: 2, needs: 2, stopped: 0, done: 0, older: 0 })
    expect(codex?.cards.map(card => card.key)).toEqual(['ask:two', 'ask:one'])
    expect(codex?.open).toEqual([])
    expect(result.all.counts.open).toBe(2)
    expect(result.all.counts.needs).toBe(2)
    expect(result.projects).toEqual([{ name: 'two', open: 1 }, { name: 'one', open: 1 }])
  }
})

test('two questions in one task and folder that differ only in their note show two Needs you cards', () => {
  const asks = [
    ask('codex', 'demo', 'Deploy', 'Deploy', { key: 'ask:staging', note: 'staging?', dir: '/work/one', at: ago(4 * MIN) }),
    ask('codex', 'demo', 'Deploy', 'Deploy', { key: 'ask:production', note: 'production?', dir: '/work/one', at: ago(2 * MIN) }),
  ]
  const result = groupBoard(board({ asks, groups: grouped([]) }), NOW, none, EN)
  expect(result.needs.questions).toBe(2)
  expect(result.needs.cards.map(card => card.key)).toEqual(['ask:production', 'ask:staging'])
})

test('the questions of one conversation stay together and keep their order', () => {
  const of = (session: string, n: number, minutes: number, over: Partial<GroupingAsk> = {}): GroupingAsk =>
    ask('codex', 'demo', 'Port the parser', `Question ${n} of ${session}?`, { key: `${session}-${n}`, session, at: ago(minutes * MIN), ...over })
  const order = (...asks: GroupingAsk[]): string[] => groupBoard(board({ asks, groups: grouped([]) }), NOW, none, EN).needs.cards.map(card => card.key)
  // The end of a turn asks its last question again, so that one is newer than the two reported with it.
  expect(order(of('one', 1, 10), of('one', 2, 10), of('one', 3, 9))).toEqual(['one-1', 'one-2', 'one-3'])
  // The newest question of a conversation gives all of them their place; another one of the same title keeps its own.
  expect(order(of('two', 1, 9.5), of('one', 1, 10), of('one', 2, 9), of('six', 1, 8))).toEqual(['six-1', 'one-1', 'one-2', 'two-1'])
  expect(order(of('one', 1, 5), of('two', 1, 5), of('one', 2, 5))).toEqual(['one-1', 'one-2', 'two-1'])
  // What can be sent still comes first, and approvals keep newest first.
  expect(order(of('one', 1, 10), of('one', 2, 10, { send: 'send' }))).toEqual(['one-2', 'one-1'])
  expect(order(of('one', 1, 10, { isApproval: true }), of('one', 2, 9, { isApproval: true }))).toEqual(['one-2', 'one-1'])
})

test('grouping lists each unanswered question once in Needs you and leaves a carded task out of Open', () => {
  const parser = ask('codex', 'demo', 'Port the parser', 'Merge the synthetic branch, OK?', { key: 'ask:demo::Port the parser::1@a', at: ago(4 * MIN) })
  // The same question in a second block of the same task: one question, kept at the newer time.
  const again = ask('codex', 'demo', 'Port the parser', ' Merge the synthetic  branch, OK? ', { key: 'ask:demo::Port the parser::1@b', at: ago(2 * MIN) })
  const metric = ask('', 'demo', 'Pick the metric', 'Which metric, win rate or Elo?', { at: ago(10 * MIN) })
  // Another agent asking the same words is another question.
  const alike = ask('gemini', 'demo', 'Choose a metric', 'Which metric, win rate or Elo?', { at: ago(12 * MIN) })
  const first = ask('', 'demo', 'Tie one', 'Tie question one?', { at: ago(20 * MIN) })
  const second = ask('', 'demo', 'Tie two', 'Tie question two?', { at: ago(20 * MIN) })
  const inbox = turn('cursor', 'demo', 'Deploy the synthetic page?', true, { at: ago(7 * MIN) })
  const model = board({
    asks: [parser, again, metric, alike, first, second],
    turns: [inbox, turn('cursor', 'demo', '{"synthetic":"progress turn"}', false, { at: ago(MIN) })],
    // The same words as a pending question never also sit on the older line.
    reminder: [retained('codex', 'demo', 'Port the parser', 'Merge the synthetic branch, OK?', { questionId: 'q-old-0', at: ago(2 * DAY) })],
    older: [retained('codex', 'demo', 'Old spike', 'Old question one?', { questionId: 'q-old-1', at: ago(3 * DAY) }), retained('', 'demo', 'Old plan', 'Old question two?', { at: ago(5 * DAY) })],
    groups: grouped([
      row('codex', 'demo', 'Port the parser', { at: ago(20 * MIN) }),
      row('', 'demo', 'Pick the metric', { at: ago(25 * MIN) }),
      // `stuck` is only what the page marked; a row without it is not stuck.
      row('', 'demo', 'Build the synthetic image', { at: ago(3 * MIN), stuck: { reason: 'No output for 40 minutes' } }),
      row('', 'demo', 'Plain row', { at: ago(15 * MIN) }),
      row('', 'demo', 'At the edge', { at: ago(30 * MIN) }),
      row('', 'demo', 'Just past it', { at: ago(30 * MIN + 1) }),
      row('', 'Home', 'Water the synthetic plants', { isOwn: true, at: ago(MIN) }),
    ]),
  })
  const result = groupBoard(model, NOW, none, EN)

  // Questions once each: the two blocks of the codex question are one; the turn's JSON line is no question.
  expect(result.needs.questions).toBe(6)
  expect(result.needs.stuck).toBe(1)
  expect(result.needs.n).toBe(7)
  // Newest first within each tier. The two at 20 minutes keep input order.
  expect(result.needs.cards.map(card => card.key)).toEqual([again.key, inbox.key, metric.key, alike.key, first.key, second.key, 'stuck:row:demo::Build the synthetic image'])
  expect(result.needs.cards.map(card => card.type)).toEqual(['question', 'question', 'question', 'question', 'question', 'question', 'stuck'])
  expect(result.needs.older.map(one => [one.text, one.stage])).toEqual([['Old question two?', 'older'], ['Old question one?', 'older']])

  // A task with a card is counted as open but is not listed under Open; a stuck task is carded too.
  const claude = result.agents.find(group => group.agent === 'claude')
  const codex = result.agents.find(group => group.agent === 'codex')
  // Five rows, and two tasks whose only trace is a question ('Tie one', 'Tie two'): they have no row.
  expect(claude?.counts.open).toBe(7)
  expect(titles(claude?.open ?? [])).toEqual(['Plain row', 'At the edge', 'Just past it'])
  expect(claude?.open.every(task => !task.hasCard)).toBe(true)
  expect(codex?.counts.open).toBe(1)
  expect(codex?.open).toEqual([])
  // Gemini has a question and no row: one open task, carded.
  const gemini = result.agents.find(group => group.agent === 'gemini')
  expect(gemini?.counts).toEqual({ open: 1, needs: 1, stopped: 0, done: 0, older: 0 })
  expect(gemini?.open).toEqual([])
  expect(result.all.open.some(task => task.title === 'Port the parser')).toBe(false)

  // Working now: the 30 minutes before `now`, newest first, no carded task and no hand-kept one.
  expect(titles(result.working)).toEqual(['Plain row', 'At the edge'])
})

test('grouping names one project per repository and lists only projects with something open or a question', () => {
  const known: Record<string, string> = { '/work/app': 'app', '/work/app-fix-login': 'app', '/work/app-2': 'app', '/work/site': 'site' }
  const calls: string[] = []
  const repoOf = (dir: string): string | null => {
    calls.push(dir)
    return known[dir] ?? null
  }
  const model = board({
    asks: [ask('', 'app-fix-login', 'Fix login', 'Reset the synthetic session?', { dir: '/work/app-fix-login', at: ago(2 * MIN) })],
    groups: grouped([
      row('', 'app-fix-login', 'Fix login', { dir: '/work/app-fix-login', at: ago(MIN) }),
      row('codex', 'app', 'Add cache', { dir: '/work/app', at: ago(5 * MIN) }),
      row('gemini', 'app-2', 'Try a fork', { dir: '/work/app-2', at: ago(9 * MIN) }),
      // Chores has no folder: its heading stands for it.
      row('', 'Chores', 'Sort the synthetic mail', { at: ago(6 * MIN) }),
      row('', 'site', 'Edit pages', { dir: '/work/site', at: ago(8 * MIN) }),
      // A folder `repoOf` does not know is named by its own folder, on a Windows path too.
      row('cursor', 'misc', 'Keep notes', { dir: 'C:\\Users\\demo\\work\\notes\\', at: ago(7 * MIN) }),
    ]),
    // Nothing open in these: stopped or finished work does not make a project.
    stopped: [row('', 'site', 'Old page', { dir: '/work/site', at: ago(5 * DAY) }), row('', 'archive-only', 'Shelved', { dir: '/work/archive-only', at: ago(4 * DAY) })],
    recent: [done('finished-only', 'All done', { dir: '/work/finished-only', at: ago(DAY) })],
    // A question of any age keeps its project in the list, with nothing open.
    older: [retained('', 'quiet', 'Old task', 'Is the synthetic plan still wanted?', { dir: '/work/quiet', at: ago(3 * DAY) })],
    reminder: [retained('codex', 'stale-one', 'Stale task', 'Which synthetic release?', { at: ago(5 * DAY) })],
  })
  const result = groupBoard(model, NOW, repoOf, EN)

  expect(result.projects).toEqual([
    { name: 'app', open: 3 },
    { name: 'Chores', open: 1 },
    { name: 'notes', open: 1 },
    { name: 'site', open: 1 },
    { name: 'quiet', open: 0 },
    { name: 'stale-one', open: 0 },
  ])
  // Worktree folders are not projects of their own.
  expect(result.projects.some(project => project.name === 'app-fix-login' || project.name === 'app-2')).toBe(false)
  // Every row and question carries its repository.
  expect(result.all.open.filter(task => task.repo === 'app').map(task => task.title)).toEqual(['Add cache', 'Try a fork'])
  expect(result.needs.cards.map(card => card.repo)).toEqual(['app'])
  expect(result.all.stopped.map(task => [task.project, task.repo])).toEqual([['archive-only', 'archive-only'], ['site', 'site']])
  expect(result.needs.older.map(one => one.repo)).toEqual(['stale-one', 'quiet'])
  // The caller's lookup runs once for each of the eight folders, however many rows share one.
  expect(calls).toHaveLength(8)
  expect(new Set(calls).size).toBe(8)
})

test('two open rows of one project show their folder names; a single row shows none', () => {
  const repoOf = (dir: string): string | null => dir.startsWith('/work/app') ? 'app' : null
  const at = ago(MIN)
  const placesOf = (rows: GroupingRow[], over: Partial<GroupingInput> = {}): Array<[string, string | undefined]> => {
    const result = groupBoard(board({ groups: grouped(rows), ...over }), NOW, repoOf, EN)
    return result.all.open.map((one): [string, string | undefined] => [one.title, one.place?.text]).sort((a, b) => a[0].localeCompare(b[0]))
  }
  const menu = row('claude', 'app-menu', 'A menu', { dir: '/work/app-menu', at })
  const login = row('codex', 'app-login', 'B login', { dir: 'C:\\work\\app-login\\', at })
  const known = row('codex', 'app-login', 'B login', { dir: '/work/app-login/', at })
  const site = row('claude', 'site', 'S pages', { dir: '/work/site', at })

  expect(placesOf([menu, known, site])).toEqual([['A menu', 'menu'], ['B login', 'login'], ['S pages', undefined]])
  expect(placesOf([menu, site])).toEqual([['A menu', undefined], ['S pages', undefined]])
  // A folder the caller does not know is a project of its own.
  expect(placesOf([menu, login])).toEqual([['A menu', undefined], ['B login', undefined]])
  // The pull request stands for the folder, also when both run in one folder.
  expect(placesOf([{ ...menu, prNumber: 12 }, known])).toEqual([['A menu', '#12'], ['B login', 'login']])
  expect(placesOf([{ ...menu, prNumber: 12 }, row('codex', 'app-menu', 'B again', { dir: '/work/app-menu', prNumber: 13, at })])).toEqual([['A menu', '#12'], ['B again', '#13']])
  // The folder that has the project's own name says nothing new; the other row still names its own.
  expect(placesOf([menu, row('codex', 'app', 'C main', { dir: '/work/app', at })])).toEqual([['A menu', 'menu'], ['C main', undefined]])
  // The whole name stays with the row, for the tooltip and the search.
  expect(groupBoard(board({ groups: grouped([menu, known]) }), NOW, repoOf, EN).all.open.map(one => one.place?.whole).sort()).toEqual(['app-login', 'app-menu'])
  // A folder with the same rest as another: both say their whole names.
  expect(placesOf([menu, row('codex', 'menu', 'D other', { dir: '/work/app/menu', at })])).toEqual([['A menu', 'app-menu'], ['D other', 'menu']])
  // A name is drawn as it stands, also one like a list or a number; a folder named by an id is not named.
  expect(placesOf([row('claude', 'app', 'A one', { dir: '/work/app-[1]', at }), row('claude', 'app', 'B two', { dir: '/work/app-[2]', at })])).toEqual([['A one', '[1]'], ['B two', '[2]']])
  expect(groupBoard(board({ groups: grouped([{ ...menu, dir: '/work/app-#128' }, { ...known, prNumber: 7 }]) }), NOW, repoOf, EN).all.open.map(one => one.place).sort((a, b) => a!.text.localeCompare(b!.text))).toEqual([
    { text: '#128', whole: 'app-#128', isNumber: false }, { text: '#7', whole: '#7', isNumber: true },
  ])
  for (const dir of ['/work/app-1a2b3c4', '/work/app_1a2b3c4', '/work/app-x_1a2b3c4', '/work/app-12345678-1234-4abc-8abc-123456789012', `/work/app-${'1'.repeat(40)}`, '/work/app-session=12345678']) expect(placesOf([menu, row('codex', 'app', 'E id', { dir, at })])).toEqual([['A menu', 'menu'], ['E id', undefined]])
  // A date and a time are no id, also with an underscore between the parts.
  expect(placesOf([menu, row('codex', 'app', 'F feed', { dir: '/work/app-20261227_0900-1000_feed-import', at })])).toEqual([['A menu', 'menu'], ['F feed', '20261227_0900-1000_feed-import']])
  // Two rows in one folder: its name would not tell them apart.
  expect(placesOf([menu, row('codex', 'app-menu', 'B again', { dir: '/work/app-menu', at })])).toEqual([['A menu', undefined], ['B again', undefined]])
  // A task kept by hand, a stopped row and a finished one are not the second row.
  expect(placesOf([menu, row('', 'app', 'H own', { isOwn: true, at })], { stopped: [known], recent: [done('app-old', 'Old', { dir: '/work/app-old', at })] })).toEqual([['A menu', undefined], ['H own', undefined]])
  // Nor is a task whose question stands under Needs you: it has no row there.
  expect(placesOf([menu, known], { asks: [ask('codex', 'app-login', 'B login', 'Reset the synthetic session?', { dir: '/work/app-login/', at })] })).toEqual([['A menu', undefined]])
})

test('grouping keeps a helper run\'s question under its starter\'s agent', () => {
  const starterId = 'a1b2c3d4-0000-4000-8000-000000000001'
  const runId = 'f0e1d2c3-0000-4000-8000-000000000002'
  const model = board({
    asks: [
      // A Codex run asks: the question belongs to the Cursor session that started it.
      ask('codex', 'demo', 'Helper thread', 'Should the helper rename the synthetic file?', { isRun: true, parent: starterId, session: '99887766', at: ago(MIN) }),
      // The same question again from a second block of the run: still one.
      ask('codex', 'demo', 'Helper thread', 'Should the helper rename the synthetic file?', { key: 'ask:demo::Helper thread::2', isRun: true, parent: starterId, session: '99887766', at: ago(2 * MIN) }),
      // A run of a run: followed up to the person's session.
      ask('claude', 'demo', 'Nested helper', 'Use the synthetic fixture?', { isRun: true, parent: runId, session: '55443322', at: ago(3 * MIN) }),
      // A run whose starter is not on the board: the question stays with the agent that asked.
      ask('codex', 'demo', 'Orphan helper', 'Which synthetic folder?', { isRun: true, parent: 'no-such-session', session: '11223344', at: ago(4 * MIN) }),
    ],
    // A finished helper run is no finished task either.
    recent: [done('demo', 'Helper thread', { isRun: true, at: ago(HOUR) })],
    groups: grouped([
      row('cursor', 'demo', 'Refactor the synthetic parser', { session: 'aa11bb22', sessionId: starterId, at: ago(5 * MIN) }),
      row('codex', 'demo', 'Helper thread', { isRun: true, parent: starterId, session: '99887766', sessionId: runId, at: ago(MIN) }),
    ]),
  })
  const result = groupBoard(model, NOW, none, EN)

  const cursor = result.agents.find(group => group.agent === 'cursor')
  const codex = result.agents.find(group => group.agent === 'codex')
  expect(cursor?.cards.map(card => (card.type === 'question' ? card.text : ''))).toEqual(['Should the helper rename the synthetic file?', 'Use the synthetic fixture?'])
  expect(cursor?.counts.needs).toBe(2)
  expect(cursor?.cards.every(card => card.agent === 'cursor')).toBe(true)
  expect(codex?.cards.map(card => (card.type === 'question' ? card.text : ''))).toEqual(['Which synthetic folder?'])
  // Needs you holds all three once, and the run is nobody's row.
  expect(result.needs.n).toBe(3)
  expect(codex?.counts).toEqual({ open: 0, needs: 1, stopped: 0, done: 0, older: 0 })
  expect(cursor?.counts.open).toBe(1)
  expect(titles(result.all.open)).toEqual(['Refactor the synthetic parser'])
  expect(result.all.counts.done).toBe(0)
  expect(result.agents.map(group => group.agent)).toEqual(['cursor', 'codex'])
  expect(titles(result.working)).toEqual(['Refactor the synthetic parser'])
})

// A board shaped like a heavy user's (#460): 8 agents, 300 open tasks, 200 stopped, 500 older
// questions, worktree folders named `<repo>-<n>`, helper runs, a question in two blocks, a turn
// that is JSON, Chinese and English titles. Every name and word is made up. The expected totals
// are counted here as the board is built, never read from the result.
const AGENTS = ['claude', 'codex', 'gemini', 'cursor', 'grok', 'muse', 'opencode', 'antigravity']
const REPOS = ['repo-a', 'repo-b', 'repo-c', 'repo-d', 'repo-e', 'repo-f', 'repo-g', 'repo-h', 'repo-i', 'repo-j', 'repo-k', 'repo-l']

type Tally = { open: number; needs: number; stopped: number; done: number; older: number }

const bigBoard = () => {
  let seed = 20261028
  const next = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 2 ** 32
  }
  const tally = new Map<string, Tally>()
  const count = (agent: string, field: keyof Tally): void => {
    const held = tally.get(agent) ?? { open: 0, needs: 0, stopped: 0, done: 0, older: 0 }
    held[field] += 1
    tally.set(agent, held)
  }
  const repoOpen = new Map<string, number>()
  const wireOf = (agent: string): string => (agent === 'claude' ? '' : agent)
  const folder = (repo: string, n: number): string => `/work/${repo}-${n}`
  const title = (i: number): string => (i % 3 === 0 ? `修正同步問題 ${i}` : `Fix the synthetic sync ${i}`)

  const open: GroupingRow[] = []
  const asks: GroupingAsk[] = []
  const starters: string[] = []
  for (let i = 0; i < 300; i += 1) {
    const isOwn = i % 60 === 0
    const agent = AGENTS[i % 8] as string
    // 40 worktree headings: 10 repositories of 4 folders each (repo-k and repo-l have no open task).
    const slot = i % 40
    const repo = REPOS[slot % 10] as string
    const n = 1 + Math.floor(slot / 10)
    const at = ago(Math.floor(next() * 3 * DAY))
    const sessionId = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
    const found = isOwn
      ? row('', 'Home', `Keep the synthetic list ${i}`, { isOwn: true, at })
      : row(wireOf(agent), `${repo}-${n}`, title(i), { dir: folder(repo, n), at, session: String(i).padStart(8, '0'), sessionId, ...(i >= 11 && i <= 13 ? { stuck: { reason: `No output for ${i} minutes` } } : {}) })
    open.push(found)
    count(isOwn ? '' : agent, 'open')
    if (isOwn) repoOpen.set('Home', (repoOpen.get('Home') ?? 0) + 1)
    else repoOpen.set(repo, (repoOpen.get(repo) ?? 0) + 1)
    if (i >= 11 && i <= 13) count(agent, 'needs')
    // Rows 1 to 6 each ask a question; the first asks it in two blocks.
    if (i >= 1 && i <= 6) {
      const one = ask(wireOf(agent), found.project, found.title, `Ship the synthetic change ${i}, OK?`, { key: `ask:${found.project}::${found.title}::1`, dir: folder(repo, n), at })
      asks.push(one)
      if (i === 1) asks.push({ ...one, key: `${one.key}@second` })
      count(agent, 'needs')
    }
    if (i === 7 || i === 8) starters.push(sessionId)
    // Two hand-kept questions.
    if (isOwn && i <= 60) {
      asks.push(ask('', 'Home', found.title, `Which synthetic account for ${i}?`, { isOwn: true, at }))
      count('', 'needs')
    }
  }
  // Helper runs sit next to the real sessions; they are nobody's row. Two of them ask, for the
  // sessions of rows 7 and 8 (antigravity and claude).
  const runs: GroupingRow[] = []
  for (let r = 0; r < 12; r += 1) runs.push(row('codex', `repo-a-${1 + (r % 4)}`, `Helper run ${r}`, { dir: folder('repo-a', 1 + (r % 4)), isRun: true, parent: starters[r % 2], at: ago(r * MIN) }))
  asks.push(ask('codex', 'repo-a-1', 'Helper run 0', 'Should the helper keep the synthetic cache?', { isRun: true, parent: starters[0], dir: folder('repo-a', 1), at: ago(MIN) }))
  count('antigravity', 'needs')
  asks.push(ask('codex', 'repo-a-2', 'Helper run 1', 'Should the helper drop the synthetic log?', { isRun: true, parent: starters[1], dir: folder('repo-a', 2), at: ago(2 * MIN) }))
  count('claude', 'needs')
  // One turn that is a question and one that is raw JSON.
  const turns = [turn('cursor', 'repo-b-1', 'Deploy the synthetic page now?', true, { dir: folder('repo-b', 1), at: ago(3 * MIN) }), turn('cursor', 'repo-b-1', '{"synthetic":{"progress":[1,2,3]}}', false, { dir: folder('repo-b', 1), at: ago(MIN) })]
  count('cursor', 'needs')

  const stopped: GroupingRow[] = []
  const idle: GroupingRow[] = []
  for (let j = 0; j < 200; j += 1) {
    const isOwn = j === 199
    const agent = AGENTS[j % 8] as string
    const repo = REPOS[j % 12] as string
    const n = 1 + (Math.floor(j / 12) % 4)
    const found = isOwn ? row('', 'Home', `Shelved synthetic list ${j}`, { isOwn: true, at: ago(20 * DAY) }) : row(wireOf(agent), `${repo}-${n}`, title(j + 1000), { dir: folder(repo, n), at: ago(DAY + Math.floor(next() * 20 * DAY)) })
    ;(j < 40 ? idle : stopped).push(found)
    count(isOwn ? '' : agent, 'stopped')
  }

  // 500 older questions, none from repo-k, so repo-k has nothing open and no question.
  const questionRepos = [...REPOS.slice(0, 10), 'repo-l']
  const reminder: GroupingRetained[] = []
  const older: GroupingRetained[] = []
  for (let q = 0; q < 500; q += 1) {
    const agent = AGENTS[q % 8] as string
    const repo = questionRepos[q % 11] as string
    ;(q < 200 ? reminder : older).push(retained(wireOf(agent), `${repo}-${1 + (q % 4)}`, `Closed task ${q}`, `Older synthetic question ${q}?`, { questionId: `old-${q}`, dir: folder(repo, 1 + (q % 4)), at: ago(8 * DAY + q * MIN) }))
    count(agent, 'older')
  }

  // 14 finished within the week (2 of them hand-kept), 6 a week and more ago.
  const recent: GroupingDone[] = []
  for (let k = 0; k < 20; k += 1) {
    const isOwn = k < 14 && k % 7 === 6
    const agent = AGENTS[k % 8] as string
    const isRecent = k < 14
    recent.push(done(isOwn ? 'Home' : `${REPOS[k % 10]}-1`, `Finished synthetic task ${k}`, { ...(isOwn ? { isOwn: true as const } : { agent: wireOf(agent) }), ...(isOwn ? {} : { dir: folder(REPOS[k % 10] as string, 1) }), at: isRecent ? ago(k * 11 * HOUR) : ago(8 * DAY + k * HOUR) }))
    if (isRecent) count(isOwn ? '' : agent, 'done')
  }

  const model: GroupingInput = board({ asks, turns, reminder, older, idle, stopped, groups: grouped([...open, ...runs]), recent })
  const repoOf = (dir: string): string | null => /^\/work\/(repo-[a-l])-\d$/.exec(dir)?.[1] ?? null

  return { model, repoOf, tally, repoOpen }
}

test('grouping on the synthetic big board adds up to the board\'s totals', () => {
  const { model, repoOf, tally, repoOpen } = bigBoard()
  // The board is the size of a heavy user's: about 50 headings, 300 open tasks, 200 stopped, 500 older questions.
  const headings = new Set([...model.groups.map(group => group.project), ...model.stopped.map(one => one.project), ...model.idle.map(one => one.project)])
  expect(headings.size).toBeGreaterThanOrEqual(48)
  expect(model.groups.reduce((sum, group) => sum + group.rows.filter(one => one.isRun !== true).length, 0)).toBe(300)
  expect(model.stopped.length + model.idle.length).toBe(200)
  expect(model.reminder.length + model.older.length).toBe(500)

  const result = groupBoard(model, NOW, repoOf, EN)
  expect(result.agents).toHaveLength(8)

  // Each agent's counts are the ones counted while the board was built.
  for (const group of result.agents) expect([group.agent, group.counts]).toEqual([group.agent, { open: 0, needs: 0, stopped: 0, done: 0, older: 0, ...tally.get(group.agent) }])
  expect('own' in result).toBe(false)

  // And together they are the board's totals: 300 open, 200 stopped, 500 older, 14 finished this week.
  const sum = (field: keyof Tally): number => result.agents.reduce((total, group) => total + group.counts[field], 0) + (tally.get('')?.[field] ?? 0)
  expect(sum('open')).toBe(300)
  expect(sum('stopped')).toBe(200)
  expect(sum('older')).toBe(500)
  expect(sum('done')).toBe(14)
  // Questions once each: 6 asks (one in two blocks), 2 by helper runs, 1 inbox turn, 2 hand-kept; plus 3 stuck tasks.
  expect(sum('needs')).toBe(14)
  expect(result.needs.n).toBe(14)
  expect(result.needs.questions).toBe(11)
  expect(result.needs.stuck).toBe(3)
  expect(result.needs.older).toHaveLength(500)
  expect(result.all.counts).toEqual({ open: 300, needs: 14, stopped: 200, done: 14, older: 500 })
  expect(result.all.isHidden).toBe(false)
  // The same finished tasks given as `finished` count the same as given as `recent`.
  expect(groupBoard({ ...model, finished: model.recent }, NOW, repoOf, EN).all.counts).toEqual(result.all.counts)

  // Agents are in order of their latest activity, and the order is the input's alone.
  const lasts = result.agents.map(group => group.last)
  expect(lasts).toEqual([...lasts].sort((a, b) => b - a))
  expect(groupBoard(model, NOW, repoOf, EN).agents.map(group => group.agent)).toEqual(result.agents.map(group => group.agent))

  // Worktree folders are one project per repository; a repository with nothing open and no question is not listed.
  const names = result.projects.map(project => project.name)
  expect(new Set(names).size).toBe(names.length)
  expect([...names].sort()).toEqual(['Home', ...REPOS.slice(0, 10), 'repo-l'].sort())
  expect(names.some(name => /-\d$/.test(name))).toBe(false)
  for (const project of result.projects) expect([project.name, project.open]).toEqual([project.name, repoOpen.get(project.name) ?? 0])
  expect(result.projects.find(project => project.name === 'repo-l')?.open).toBe(0)

  // Helper runs are no rows, and nothing listed as working was last active more than 30 minutes ago.
  expect(result.all.open.some(task => task.title.startsWith('Helper run'))).toBe(false)
  expect(result.working.every(task => NOW - task.at <= 30 * MIN)).toBe(true)
})

test('two sessions in one folder with the same title keep separate working and waiting state (#1401)', () => {
  const sameFolder = '/work/demo'
  const asking = ask('antigravity', 'demo', 'Shared synthetic title', 'Ship release?', {
    key: 'ask:demo::Shared synthetic title::1',
    session: 'ask11111',
    sessionId: 'synthetic-ask-twin',
    dir: sameFolder,
    at: ago(3 * MIN),
  })
  const twinWorking = row('antigravity', 'demo', 'Shared synthetic title', {
    key: 'row:demo::Shared synthetic title',
    session: 'wrk22222',
    sessionId: 'synthetic-work-twin',
    dir: sameFolder,
    at: ago(2 * MIN),
  })
  const sameSessionRow = row('antigravity', 'demo', 'Shared synthetic title', {
    key: 'row:demo::Shared synthetic title#2',
    session: 'ask11111',
    sessionId: 'synthetic-ask-twin',
    dir: sameFolder,
    at: ago(4 * MIN),
  })

  const split = groupBoard(board({ asks: [asking], groups: grouped([twinWorking]) }), NOW, none, EN)
  expect(split.needs.n).toBe(1)
  expect(split.working.map(task => task.key)).toEqual(['row:demo::Shared synthetic title'])
  const agSplit = split.agents.find(group => group.agent === 'antigravity')
  expect(agSplit?.counts).toEqual({ open: 2, needs: 1, stopped: 0, done: 0, older: 0 })
  expect(agSplit?.open.map(task => task.key)).toEqual(['row:demo::Shared synthetic title'])

  const same = groupBoard(board({ asks: [asking], groups: grouped([sameSessionRow, twinWorking]) }), NOW, none, EN)
  expect(same.needs.n).toBe(1)
  expect(same.working.map(task => task.key)).toEqual(['row:demo::Shared synthetic title'])
  const agSame = same.agents.find(group => group.agent === 'antigravity')
  expect(agSame?.counts).toEqual({ open: 2, needs: 1, stopped: 0, done: 0, older: 0 })
  expect(agSame?.open.map(task => task.key)).toEqual(['row:demo::Shared synthetic title'])
})

test('two asking sessions with the same title and question keep separate cards (#1401)', () => {
  const firstAsk = ask('antigravity', 'antigravity', 'Shared asking title', 'Deploy release now?', {
    key: 'ask:antigravity::Shared asking title::1',
    session: 'ask-one',
    sessionId: 'synthetic-ask-one',
    dir: null,
    at: ago(4 * MIN),
  })
  const secondAsk = ask('antigravity', 'antigravity', 'Shared asking title', 'Deploy release now?', {
    key: 'ask:antigravity::Shared asking title#2::1',
    session: 'ask-two',
    sessionId: 'synthetic-ask-two',
    dir: null,
    at: ago(2 * MIN),
  })
  const staleCopy = retained('antigravity', 'antigravity', 'Shared asking title', 'Deploy release now?', {
    at: ago(3 * DAY),
    dir: null,
  })
  const result = groupBoard(board({ asks: [firstAsk, secondAsk], older: [staleCopy] }), NOW, none, EN)
  expect(result.needs.n).toBe(2)
  expect(result.needs.questions).toBe(2)
  expect(result.needs.cards.map(card => card.key)).toEqual([
    'ask:antigravity::Shared asking title#2::1',
    'ask:antigravity::Shared asking title::1',
  ])
  expect(result.needs.older).toEqual([])
  const ag = result.agents.find(group => group.agent === 'antigravity')
  expect(ag?.counts).toEqual({ open: 2, needs: 2, stopped: 0, done: 0, older: 0 })
  expect(ag?.open).toEqual([])
})

test('a hand-kept task is listed under the AI that wrote it; there is no 你的待辦 group', () => {
  const model = board({
    asks: [
      ask('codex', 'reservoir-paper', 'Figure tuning', 'Reconnect board and check card', { isOwn: true, at: ago(3 * MIN) }),
      ask('claude', 'demo', 'Claude checklist', 'Check release notes', { isOwn: true, at: ago(5 * MIN) }),
      ask('', 'Home', 'Unassigned todo', 'Water plants', { isOwn: true, at: ago(10 * MIN) }),
    ],
    groups: grouped([
      row('codex', 'reservoir-paper', 'Figure tuning', { isOwn: true, at: ago(3 * MIN) }),
      row('codex', 'reservoir-paper', 'Follow-up note', { isOwn: true, at: ago(6 * MIN) }),
    ]),
    recent: [
      done('reservoir-paper', 'Old manual step', { agent: 'codex', isOwn: true, at: ago(HOUR) }),
    ],
  })
  const result = groupBoard(model, NOW, none, ZH_TW)
  expect('own' in result).toBe(false)
  expect(result.agents.every(group => group.agent !== 'own' && group.name !== '你的待辦' && group.name !== 'Your own tasks')).toBe(true)
  expect(result.agents.map(group => group.agent)).toEqual(['codex', 'claude'])
  const codex = result.agents.find(group => group.agent === 'codex')
  expect(codex?.counts).toEqual({ open: 2, needs: 1, stopped: 0, done: 1, older: 0 })
  expect(codex?.cards.map(card => [card.agent, card.isOwn, card.task])).toEqual([['codex', true, 'Figure tuning']])
  expect(codex?.open.map(task => [task.agent, task.isOwn, task.title])).toEqual([['codex', true, 'Follow-up note']])
  expect(codex?.done.map(task => [task.agent, task.isOwn, task.title])).toEqual([['codex', true, 'Old manual step']])
  const claude = result.agents.find(group => group.agent === 'claude')
  expect(claude?.counts).toEqual({ open: 1, needs: 1, stopped: 0, done: 0, older: 0 })
  expect(result.needs.n).toBe(3)
  expect(result.all.counts).toEqual({ open: 4, needs: 3, stopped: 0, done: 1, older: 0 })
  expect(result.working).toEqual([])
})

test("an AI's question comes before a hand-kept step", () => {
  const ownNew = ask('codex', 'Home', 'Check mail', 'Reply to synthetic mail', { isOwn: true, at: ago(MIN) })
  const aiOld = ask('codex', 'demo', 'Ship docs', 'Publish synthetic docs, OK?', { at: ago(10 * MIN) })
  const ownOlder = ask('', 'Home', 'Pay bill', 'Pay synthetic bill', { isOwn: true, at: ago(30 * MIN) })
  const aiNew = ask('claude', 'demo', 'Run build', 'Deploy synthetic app, OK?', { at: ago(2 * MIN) })
  const stuckRow = row('gemini', 'demo', 'Blocked synthetic task', { at: ago(5 * MIN), stuck: { reason: 'Waiting for token' } })
  const model = board({
    asks: [ownNew, aiOld, ownOlder, aiNew],
    groups: grouped([stuckRow]),
  })
  const result = groupBoard(model, NOW, none, EN)

  expect(result.needs.cards.map(card => card.key)).toEqual([
    aiNew.key,
    aiOld.key,
    'stuck:row:demo::Blocked synthetic task',
    ownNew.key,
    ownOlder.key,
  ])
  const codex = result.agents.find(group => group.agent === 'codex')
  expect(codex?.cards.map(card => card.key)).toEqual([aiOld.key, ownNew.key])
})

test('the newest waiting question comes first with stable ties and unknown time last', () => {
  const unknown = ask('claude', 'demo', 'Undated ask', 'Which undated option?')
  const recent = ask('codex', 'demo', 'Recent ask', 'Which recent option?', { at: ago(5 * MIN) })
  const tieOne = ask('claude', 'demo', 'Tie first', 'First tied question?', { at: ago(10 * MIN) })
  const tieTwo = ask('gemini', 'demo', 'Tie second', 'Second tied question?', { at: ago(10 * MIN) })
  const oldest = ask('codex', 'demo', 'Oldest ask', 'Which oldest option?', { at: ago(25 * MIN) })
  const middle = ask('claude', 'demo', 'Middle ask', 'Which middle option?', { at: ago(15 * MIN) })
  const model = board({
    asks: [unknown, recent, tieOne, tieTwo, oldest, middle],
    groups: grouped([
      row('claude', 'demo', 'Older open row', { at: ago(20 * MIN) }),
      row('claude', 'demo', 'Newer open row', { at: ago(2 * MIN) }),
    ]),
    stopped: [
      row('codex', 'demo', 'Older stopped row', { at: ago(2 * DAY) }),
      row('codex', 'demo', 'Newer stopped row', { at: ago(DAY) }),
    ],
    recent: [
      done('demo', 'Older done row', { agent: 'codex', at: ago(2 * HOUR) }),
      done('demo', 'Newer done row', { agent: 'codex', at: ago(HOUR) }),
    ],
  })
  const result = groupBoard(model, NOW, none, EN)

  expect(result.needs.cards.map(card => card.key)).toEqual([
    recent.key,
    tieOne.key,
    tieTwo.key,
    middle.key,
    oldest.key,
    unknown.key,
  ])
  expect(titles(result.working)).toEqual(['Newer open row', 'Older open row'])
  expect(titles(result.all.open)).toEqual(['Newer open row', 'Older open row'])
  expect(titles(result.all.stopped)).toEqual(['Newer stopped row', 'Older stopped row'])
  expect(titles(result.all.done)).toEqual(['Newer done row', 'Older done row'])
})

test('waiting approvals come before AI questions and own steps; window approvals are excluded', () => {
  const ownOld = ask('codex', 'Home', 'Own step', 'Check synthetic notes', { isOwn: true, at: ago(30 * MIN) })
  const aiOld = ask('claude', 'demo', 'AI ask', 'Ship synthetic release, OK?', { at: ago(15 * MIN) })
  const askApproval = ask('gemini', 'demo', 'Ask approval', 'Allow synthetic command?', { isApproval: true, at: ago(3 * MIN) })
  const stuckRow = row('codex', 'demo', 'Stuck AI task', { at: ago(20 * MIN), stuck: { reason: 'Needs input' } })
  const model = board({
    asks: [ownOld, aiOld, askApproval],
    groups: grouped([stuckRow]),
    approvals: [
      { id: 'apr-win', agent: 'claude', state: 'window', tool: 'Bash', command: 'echo skip', project: 'demo', task: 'Window prompt', at: ago(25 * MIN) },
      { id: 'apr-new', agent: 'codex', state: 'asking', tool: 'Edit', command: 'file.ts', project: 'demo', task: 'Edit file', at: ago(MIN) },
      { id: 'apr-old', agent: 'claude', state: 'shown', tool: 'Bash', command: 'npm test', project: 'demo', task: 'Run tests', at: ago(4 * MIN) },
    ],
  })
  const result = groupBoard(model, NOW, none, EN)

  expect(result.needs.n).toBe(6)
  expect(result.needs.questions).toBe(5)
  expect(result.needs.stuck).toBe(1)
  expect(result.needs.cards.map(card => card.key)).toEqual([
    'approval:apr-new',
    askApproval.key,
    'approval:apr-old',
    aiOld.key,
    'stuck:row:demo::Stuck AI task',
    ownOld.key,
  ])
  expect(result.needs.cards.slice(0, 3).map(card => [card.type, card.type === 'question' ? card.isApproval : undefined])).toEqual([
    ['question', true],
    ['question', true],
    ['question', true],
  ])
  const codex = result.agents.find(group => group.agent === 'codex')
  expect(codex?.cards.map(card => card.key)).toEqual([
    'approval:apr-new',
    'stuck:row:demo::Stuck AI task',
    ownOld.key,
  ])
  const claude = result.agents.find(group => group.agent === 'claude')
  expect(claude?.cards.map(card => card.key)).toEqual(['approval:apr-old', aiOld.key])
})

test('steps waiting on others fold out of Needs you into waitingOthers with localized labels', () => {
  const active = ask('codex', 'demo', 'Active task', 'Deploy to staging, OK?', { at: ago(2 * MIN) })
  const waitNew = ask('codex', 'demo', 'Wait new', 'Waiting for reviewer reply', { kind: 'wait', at: ago(5 * MIN) })
  const waitOld = ask('codex', 'demo', 'Wait old', 'Waiting for CI check', { kind: 'wait', at: ago(15 * MIN) })
  const waitOwn = ask('', 'Home', 'Wait own', 'Waiting for colleague email', { kind: 'wait', isOwn: true, at: ago(25 * MIN) })
  const model = board({ asks: [active, waitNew, waitOld, waitOwn] })

  const tw = groupBoard(model, NOW, none, ZH_TW)
  expect(tw.needs.n).toBe(1)
  expect(tw.needs.questions).toBe(1)
  expect(tw.needs.cards.map(card => card.key)).toEqual([active.key])
  expect(tw.needs.waitingOthers.map(item => item.key)).toEqual([waitOwn.key, waitOld.key, waitNew.key])
  expect(tw.needs.waitingOthersLabel).toBe('等別人 3')
  expect(tw.working).toEqual([])
  expect(titles(tw.all.open)).toEqual(['Wait new', 'Wait old', 'Wait own'])
  const codexTw = tw.agents.find(group => group.agent === 'codex')
  expect(codexTw?.counts.needs).toBe(1)
  expect(codexTw?.waitingOthers.map(item => item.key)).toEqual([waitOld.key, waitNew.key])
  expect(codexTw?.waitingOthersLabel).toBe('等別人 2')
  expect(titles(codexTw?.open ?? [])).toEqual(['Wait new', 'Wait old'])

  const withRow = groupBoard(board({ asks: [waitNew], groups: grouped([row('codex', 'demo', 'Wait new', { at: ago(5 * MIN), auto: 'waiting' })]) }), NOW, none, EN)
  expect(withRow.needs.n).toBe(0)
  expect(withRow.working).toEqual([])
  expect(titles(withRow.all.open)).toEqual(['Wait new'])

  const cn = groupBoard(model, NOW, none, ZH_CN)
  expect(cn.needs.waitingOthersLabel).toBe('等别人 3')

  const en = groupBoard(model, NOW, none, EN)
  expect(en.needs.waitingOthersLabel).toBe('Waiting on others 3')

  const empty = groupBoard(board(), NOW, none, EN)
  expect(empty.needs.waitingOthers).toEqual([])
  expect(empty.needs.waitingOthersLabel).toBe('')
})

test('questions older than five days fold into Earlier using the ask time or first observation', () => {
  const exactlyFiveDays = ask('claude', 'demo', 'Boundary task', 'Still within five days?', { firstObserved: ago(4 * DAY), askedAt: ago(5 * DAY), at: ago(3 * MIN) })
  const overFiveDays = ask('codex', 'demo', 'Overdue task', 'Seen over five days ago?', { firstObserved: ago(5 * DAY + 1) })
  const rem = retained('codex', 'demo', 'Rem task', 'Reminder question?', { at: ago(4 * DAY) })
  const old = retained('gemini', 'demo', 'Old task', 'Oldest retained question?', { at: ago(6 * DAY) })
  const model = board({
    asks: [exactlyFiveDays, overFiveDays],
    reminder: [rem],
    older: [old],
  })

  const tw = groupBoard(model, NOW, none, ZH_TW)
  expect(tw.needs.n).toBe(1)
  expect(tw.needs.cards.map(card => card.key)).toEqual([exactlyFiveDays.key])
  expect(tw.needs.older.map(item => item.key)).toEqual([old.key, overFiveDays.key, rem.key])
  expect(tw.needs.olderLabel).toBe('更早 3')

  const cn = groupBoard(model, NOW, none, ZH_CN)
  expect(cn.needs.olderLabel).toBe('更早 3')

  const en = groupBoard(model, NOW, none, EN)
  expect(en.needs.olderLabel).toBe('Earlier 3')

  const empty = groupBoard(board(), NOW, none, EN)
  expect(empty.needs.older).toEqual([])
  expect(empty.needs.olderLabel).toBe('')
})

test('item timestamp and age prefer updated over at and clamp future timestamps to now', () => {
  const byMs = ask('codex', 'demo', 'By updated ms', 'Question one?', { at: ago(20 * MIN), updated: ago(4 * MIN) })
  const byIso = ask('codex', 'demo', 'By updated iso', 'Question two?', { at: ago(20 * MIN), updated: new Date(ago(7 * MIN)).toISOString() })
  const invalidIso = ask('codex', 'demo', 'Invalid updated', 'Question three?', { at: ago(12 * MIN), updated: 'not-a-timestamp' })
  const future = ask('codex', 'demo', 'Future updated', 'Question four?', { at: ago(10 * MIN), updated: NOW + 5 * MIN })
  const undated = ask('codex', 'demo', 'Undated', 'Question five?')
  const result = groupBoard(board({ asks: [byMs, byIso, invalidIso, future, undated] }), NOW, none, EN)

  expect(result.needs.cards.map(card => [card.key, card.at, card.age])).toEqual([
    [future.key, NOW, 0],
    [byMs.key, ago(4 * MIN), 4 * MIN],
    [byIso.key, ago(7 * MIN), 7 * MIN],
    [invalidIso.key, ago(12 * MIN), 12 * MIN],
    [undated.key, 0, null],
  ])
})

test('uncategorized tasks and questions with empty project and dir do not add an unnamed project entry', () => {
  const uncategorizedAsk = ask('codex', '', 'Unnamed ask task', 'Continue without project?', { dir: '', at: ago(3 * MIN) })
  const uncategorizedTurn = turn('codex', '', 'Inbox question without project?', true, { dir: null, at: ago(2 * MIN) })
  const uncategorizedOlder = retained('claude', '', 'Old task', 'Old question without project?', { dir: '', at: ago(5 * DAY) })
  const uncategorizedRow = row('codex', '', 'Unnamed open task', { dir: '', at: ago(4 * MIN) })
  const categorizedRow = row('codex', 'demo', 'Categorized task', { at: ago(MIN) })

  const onlyUncategorized = groupBoard(
    board({
      asks: [uncategorizedAsk],
      turns: [uncategorizedTurn],
      older: [uncategorizedOlder],
      groups: [{ project: '', rows: [uncategorizedRow] }],
    }),
    NOW,
    none,
    EN,
  )
  expect(onlyUncategorized.projects).toEqual([])

  const mixed = groupBoard(
    board({
      asks: [uncategorizedAsk],
      turns: [uncategorizedTurn],
      older: [uncategorizedOlder],
      groups: [{ project: '', rows: [uncategorizedRow] }, ...grouped([categorizedRow])],
    }),
    NOW,
    none,
    EN,
  )
  expect(mixed.projects).toEqual([{ name: 'demo', open: 1 }])
  expect(mixed.projects.some(project => project.name === '')).toBe(false)
})

// #2142: a hand-kept task's trailer names its AI even when no block in the file matches it. Parsed from a file, as
// the page reads it: the file, the view and the groups.
const TRAILER_NOW = Date.parse('2026-12-02T12:00:00Z')
const boardOf = (projects: ReturnType<typeof parseProgress>, now: number) =>
  groupBoard(serveModel(buildView(projects, [], null, now, 0, {}, EN), [], EN), now, () => null, EN)
const trailerBoard = (file: string, now = TRAILER_NOW) => boardOf(parseProgress(file), now)
const handKept = (trailer: string) => ['## Home', `### Check the synthetic mail ${trailer}`.trimEnd(), '- [?] Reply to the synthetic mail', '- [ ] File the synthetic receipt', ''].join('\n')
const listed = (bucket: Grouping['all']) => [...bucket.cards, ...bucket.open, ...bucket.stopped, ...bucket.done, ...bucket.older, ...bucket.waitingOthers]
const nameOf = (item: { task?: string; title?: string }) => item.task ?? item.title ?? ''

test('a trailer with agent=claude and no live block lists under Claude Code', () => {
  for (const [trailer, agent] of [['<!-- session=ab12cd34 agent=claude -->', 'claude'], ['<!-- session=ab12cd34 agent=codex -->', 'codex']] as const) {
    const result = trailerBoard(handKept(trailer))
    const group = result.agents.find(one => one.agent === agent)
    expect(group?.cards.map(card => [card.agent, card.isOwn, card.task])).toEqual([[agent, true, 'Check the synthetic mail']])
    expect(listed(result.all).filter(item => nameOf(item) === 'Check the synthetic mail').every(item => item.agent === agent)).toBe(true)
    expect(result.needs.n).toBe(1)
  }
})

test('an old trailer matching no block lists under Claude Code', () => {
  const result = trailerBoard(handKept('<!-- session=zz99zz99 -->'))
  const claude = result.agents.find(one => one.agent === 'claude')
  expect(claude?.cards.map(card => [card.agent, card.isOwn, card.task])).toEqual([['claude', true, 'Check the synthetic mail']])
  expect(result.needs.n).toBe(1)
  // No guess beyond that: a task with no trailer, or one that is not a plain id, names no AI.
  for (const trailer of ['', '<!-- session= -->', '<!-- session=ab12 cd34 -->', '<!-- session=../x -->']) {
    const other = trailerBoard(handKept(trailer))
    expect(listed(other.all).filter(item => nameOf(item) === 'Check the synthetic mail').map(item => item.agent)).toEqual([''])
    expect(other.agents).toEqual([])
    expect(other.needs.n).toBe(1)
  }
})

// The kit's huge file is 1.5 MB, read once here: about 0.9 s alone, several seconds while the whole suite runs at once,
// so it gets the budget the other whole-file tests have.
test('no item on huge has an empty AI', { timeoutMs: 30_000 }, () => {
  const projects = parseProgress(heavyProgress('huge'))
  const trailered = new Set(projects.flatMap(project => project.tasks).filter(task => task.writer !== undefined).map(task => task.title))
  expect(trailered.size).toBe(74)
  const items = listed(boardOf(projects, KIT_NOW).all)
  const orphans = items.filter(item => item.agent === '' && trailered.has(nameOf(item)))
  expect(orphans.map(nameOf)).toEqual([])
  expect(items.filter(item => trailered.has(nameOf(item))).length).toBeGreaterThanOrEqual(74)
})
