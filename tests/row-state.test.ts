import { test, expect } from 'claude-code/testing'
import { deriveRowState, livenessOf } from '../hooks/row-state'
import type { RowStateInput } from '../hooks/row-state'
import { emptyMirror } from '../hooks/mirror'
import { blockKey, hostHashOf } from '../hooks/session-liveness'
import type { ProgressAuto, ProgressStep } from '../types'
import { parseProgress } from '../hooks/parse'
import { boardItems } from '../hooks/board'
import { confirmTask, takeTask } from '../hooks/blocks'
import { serveAction, serveModel } from '../hooks/serve'
import { buildView } from '../hooks/view'
import { EN } from '../hooks/strings-en'

// One row per (events + steps + mirror + liveness) combination → exactly one
// state (#1317). The states 'stopped', 'toCheck' and 'waitingElsewhere' are
// computed here and not shown yet: the rows keep today's rendering until D1
// (#1319) lands. Only 'unsure' is visible in this slice.

const NOW = Date.parse('2026-11-13T12:00:00Z')
const MIN = 60_000
const HOST = hostHashOf('linux', 'test-machine')!

const auto = (state: ProgressAuto['state'], updated: number, over: Partial<ProgressAuto> = {}): ProgressAuto => ({
  session: 'a4000001',
  agent: 'antigravity',
  state,
  updated,
  resume: null,
  dir: null,
  pr: null,
  ci: null,
  ...over,
})
const step = (text: string, status: ProgressStep['status']): ProgressStep => ({ text, status, depth: 0, line: 1, raw: `- [${status === 'done' ? 'x' : status === 'waiting' ? '?' : status === 'blocked' ? '!' : status === 'running' ? '>' : status === 'doing' ? '~' : ' '}] ${text}` })
const placeholder = step('Waiting for the next instruction', 'todo')

const input = (over: Partial<RowStateInput> = {}): RowStateInput => ({
  auto: auto('waiting', NOW - 5 * MIN),
  steps: [step('Check the routes', 'todo')],
  mirror: null,
  events: { hasSessionEnd: false, lastEventAt: NOW - 5 * MIN, host: 'antigravity' },
  liveness: 'unknown',
  now: NOW,
  hasOpenAsk: false,
  ...over,
})

test('a turn ended on a [?] step waits for an answer', () => {
  expect(deriveRowState(input({ steps: [step('Ship the gateway, OK?', 'waiting')], hasOpenAsk: true }))).toBe('answer')
})

test('a turn ended with steps left and no ask stopped, not finished', () => {
  expect(deriveRowState(input({ steps: [step('Check the routes', 'done'), step('Publish the report', 'todo')] }))).toBe('stopped')
})

test('every step done is work to check', () => {
  expect(deriveRowState(input({ auto: auto('waiting', NOW - 5 * MIN), steps: [step('Check the routes', 'done'), step('Publish the report', 'done')] }))).toBe('toCheck')
})

test('a session-end event ends the row', () => {
  expect(deriveRowState(input({ events: { hasSessionEnd: true, lastEventAt: NOW - 5 * MIN, host: 'claude' } }))).toBe('ended')
})

test('an Antigravity row quiet past 30 min with only the placeholder is unsure', () => {
  // The proving case (comment 6845661117): Stop was the last event, the window
  // closed with nothing sent, the conversation still exists — so 'unsure',
  // never 'ended'. Its age is now minus its last move: 31 minutes here.
  const state = deriveRowState(input({
    auto: auto('waiting', NOW - 31 * MIN, { agent: 'antigravity' }),
    steps: [placeholder],
    events: { hasSessionEnd: false, lastEventAt: NOW - 31 * MIN, host: 'antigravity' },
    liveness: 'unknown',
  }))
  expect(state).toBe('unsure')
})

test('the same Antigravity row 29 min quiet is still waiting', () => {
  expect(deriveRowState(input({
    auto: auto('waiting', NOW - 29 * MIN, { agent: 'antigravity' }),
    steps: [placeholder],
    events: { hasSessionEnd: false, lastEventAt: NOW - 29 * MIN, host: 'antigravity' },
    liveness: 'unknown',
  }))).toBe('waiting')
})

test('a [!] step beside an open question still waits for an answer', () => {
  // The answer wins (M7 order); the blocker is named by the row's own
  // rendering (`rowNeedsYou` → stuck reason), not by a second state.
  expect(deriveRowState(input({
    steps: [step('The deploy is blocked by a missing secret', 'blocked'), step('Use the staging secret, OK?', 'waiting')],
    hasOpenAsk: true,
  }))).toBe('answer')
})

test('a row whose only open steps wait on someone else waits elsewhere', () => {
  expect(deriveRowState(input({ steps: [step('Waiting for Prof. Lee to reply', 'running')] }))).toBe('waitingElsewhere')
})

test('a hand-kept task is outside the six states', () => {
  expect(deriveRowState(input({ auto: null, steps: [step('Water the plants', 'todo')] }))).toBe('manual')
})

test('a claimed process proven gone ends the row', () => {
  expect(deriveRowState(input({
    auto: auto('working', NOW - 5 * MIN, { agent: 'claude' }),
    steps: [step('Check the routes', 'doing')],
    liveness: 'dead',
  }))).toBe('ended')
})

test('a live process keeps a quiet placeholder row waiting', () => {
  expect(deriveRowState(input({
    auto: auto('waiting', NOW - 31 * MIN, { agent: 'claude' }),
    steps: [placeholder],
    events: { hasSessionEnd: false, lastEventAt: NOW - 31 * MIN, host: 'claude' },
    liveness: 'alive',
  }))).toBe('waiting')
})

test('a mirror task waiting on the person waits for an answer', () => {
  const mirror = emptyMirror('session-1', 'api-gateway', NOW)
  mirror.tasks = [{ id: '1', subject: 'Ship the gateway', status: 'pending', activeForm: '', waiting: 'you', why: 'Needs a yes', ask: 'confirm', options: [], command: null, link: null, blocked: null, blockedBy: [] }]
  expect(deriveRowState(input({ mirror, steps: [step('Ship the gateway', 'todo')] }))).toBe('answer')
})

test('a working row with real steps left is still working', () => {
  expect(deriveRowState(input({
    auto: auto('working', NOW - 5 * MIN),
    steps: [step('Check the routes', 'doing')],
    events: { hasSessionEnd: false, lastEventAt: NOW - 5 * MIN, host: 'codex' },
  }))).toBe('working')
})

test('a placeholder-only row with no usable age cannot tell', () => {
  expect(deriveRowState(input({
    auto: auto('waiting', 0),
    steps: [placeholder],
    events: { hasSessionEnd: false, lastEventAt: 0, host: 'antigravity' },
  }))).toBe('cannotTell')
})

test('a pending approval from the host permission event waits for approval', () => {
  expect(deriveRowState(input({ hasApproval: true }))).toBe('approval')
})

test('an open ask on a quiet placeholder row stays in Needs you', () => {
  // Q5: 'unsure' is not confirmed ended, so a pending ask is not folded by it.
  expect(deriveRowState(input({
    auto: auto('waiting', NOW - 31 * MIN, { agent: 'antigravity' }),
    steps: [placeholder, step('Ship the gateway, OK?', 'waiting')],
    events: { hasSessionEnd: false, lastEventAt: NOW - 31 * MIN, host: 'antigravity' },
    hasOpenAsk: true,
  }))).toBe('answer')
})

test('a session-end event ends the row even with an open ask', () => {
  expect(deriveRowState(input({
    steps: [step('Ship the gateway, OK?', 'waiting')],
    events: { hasSessionEnd: true, lastEventAt: NOW - 5 * MIN, host: 'claude' },
    hasOpenAsk: true,
  }))).toBe('ended')
})

test('a working row quiet past 12 h is ended, as today', () => {
  expect(deriveRowState(input({
    auto: auto('working', NOW - 13 * 60 * MIN),
    steps: [step('Check the routes', 'doing')],
    events: { hasSessionEnd: false, lastEventAt: NOW - 13 * 60 * MIN, host: 'codex' },
  }))).toBe('ended')
})

test('a placeholder row quiet past 12 h is ended, not unsure', () => {
  expect(deriveRowState(input({
    auto: auto('waiting', NOW - 13 * 60 * MIN, { agent: 'antigravity' }),
    steps: [placeholder],
    events: { hasSessionEnd: false, lastEventAt: NOW - 13 * 60 * MIN, host: 'antigravity' },
  }))).toBe('ended')
})

test('a configured stale timeout ends a working row past it, not past 12 h', () => {
  // Greptile P1 on #1406: with --stale-ms 60000 a two-minute-old working
  // block already reads Stopped elsewhere, so the derivation must agree.
  expect(deriveRowState(input({
    auto: auto('working', NOW - 2 * MIN),
    steps: [step('Check the routes', 'doing')],
    events: { hasSessionEnd: false, lastEventAt: NOW - 2 * MIN, host: 'codex' },
    staleMs: MIN,
  }))).toBe('ended')
})

test('a configured stale timeout longer than 12 h keeps a live row working', () => {
  // The other half of the same P1: a timeout past 12 h must not end a live
  // row the 12 h backstop would have ended.
  expect(deriveRowState(input({
    auto: auto('working', NOW - 13 * 60 * MIN),
    steps: [step('Check the routes', 'doing')],
    events: { hasSessionEnd: false, lastEventAt: NOW - 13 * 60 * MIN, host: 'codex' },
    staleMs: 24 * 60 * MIN,
  }))).toBe('working')
})

test('livenessOf reads dead, alive and unknown from the gone set', () => {
  const claimed = auto('working', NOW - 5 * MIN, { agent: 'claude', agentPid: 1234, agentStarted: NOW - 60 * MIN, host: HOST })
  expect(livenessOf(claimed, new Set([blockKey(claimed)]))).toBe('dead')
  expect(livenessOf(claimed, new Set())).toBe('alive')
  expect(livenessOf(auto('waiting', NOW - 31 * MIN, { agent: 'antigravity' }), new Set())).toBe('unknown')
  expect(livenessOf(null, new Set())).toBe('unknown')
})

// #1839: an Antigravity block as the Stop hook leaves it. The hook rewrites its own placeholder step to open at
// every turn's end and writes state=waiting, so a block whose last real step was ticked still holds one open step.
const antigravityFile = (state: string, steps: string[]): string =>
  ['## proj', '', `<!-- auto session=a4000001 agent=antigravity source=antigravity-local owner=x state=${state} updated=${new Date(NOW - 5 * MIN).toISOString()} -->`, '### Task', ...steps, '<!-- /auto -->', ''].join('\n')
const TICKED = ['- [ ] Waiting for the next instruction', '- [x] Read the file', '- [x] Count the lines']
const viewOf = (state: string, steps: string[] = TICKED) => buildView(parseProgress(antigravityFile(state, steps)), [], null, NOW, 0, {}, EN)

test('a block leaves waiting when its last real step is ticked, whatever the hook placeholder says', () => {
  expect(deriveRowState(input({ steps: [placeholder, step('Read the file', 'done'), step('Count the lines', 'done')] }))).toBe('toCheck')
  // The placeholder alone keeps the row waiting, and a real step still open reads stopped.
  expect(deriveRowState(input({ steps: [placeholder] }))).toBe('waiting')
  expect(deriveRowState(input({ steps: [placeholder, step('Read the file', 'done'), step('Count the lines', 'todo')] }))).toBe('stopped')
  const view = viewOf('waiting')
  expect(view.groups.flatMap(group => group.rows)).toEqual([])
  expect(view.overview.active).toBe(0)
})

test('a finished waiting block is Done, not Stopped, and leaves no live row to read Still running', () => {
  const view = viewOf('waiting')
  // Done, and on no other shelf: not Stopped, not Idle, no live row that could say Still running.
  expect(view.finished).toHaveLength(1)
  expect(view.stopped).toEqual([])
  expect(view.idle).toEqual([])
  expect(view.groups.flatMap(group => group.rows)).toEqual([])
  // Done offers both Archive and Confirm done for the finished waiting block.
  const model = serveModel(view, [], EN, new Set(), false, undefined, false, { now: NOW, repoOf: () => null, versions: { board: '1.2.3', package: null }, unreadable: [] })
  expect(model.finished).toHaveLength(1)
  expect(model.finished![0]?.canArchive).toBe(true)
  expect(model.finished![0]?.canConfirm).toBe(true)
  expect(typeof model.finished![0]?.fp).toBe('string')
  // A block that still has real work open keeps its row, and a block at work keeps it even with its steps ticked.
  const live = viewOf('waiting', ['- [ ] Waiting for the next instruction', '- [x] Read the file', '- [ ] Count the lines'])
  expect(live.finished ?? []).toEqual([])
  expect(live.groups.flatMap(group => group.rows)[0]?.auto).toBe('waiting')
  expect(viewOf('working').finished ?? []).toEqual([])
  // A finished ended block derives toCheck, moves to Done instead of Stopped, and never reads Still running.
  const endedProgress = antigravityFile('ended', TICKED)
  const ended = viewOf('ended')
  expect(deriveRowState(input({ auto: auto('ended', NOW - 5 * MIN), steps: [placeholder, step('Read the file', 'done'), step('Count the lines', 'done')], events: { hasSessionEnd: true, lastEventAt: NOW - 5 * MIN, host: 'antigravity' } }))).toBe('toCheck')
  expect(ended.finished).toHaveLength(1)
  expect(ended.stopped).toEqual([])
  const endedModel = serveModel(ended, [], EN, new Set(), false, undefined, false, { now: NOW, repoOf: () => null, versions: { board: '1.2.3', package: null }, unreadable: [] })
  expect(endedModel.finished![0]?.canArchive).toBe(true)
  expect(endedModel.finished![0]?.canConfirm).toBe(true)
  const endedDoneItems = boardItems(ended, [], true, false, true)
  const endedDone = endedDoneItems.find(one => one.type === 'row')
  if (endedDone?.type !== 'row') throw new Error('Missing Done row')
  expect(confirmTask(endedProgress, endedDone.row.confirm!, NOW, EN)?.text).toContain('state=done')
})

test('a finished waiting block whose session went quiet or lost its process stays on Done, not Stopped', () => {
  const staleProgress = antigravityFile('waiting', TICKED).replace(/updated=\S+/, `updated=${new Date(NOW - 13 * 60 * MIN).toISOString()}`)
  const old = buildView(parseProgress(staleProgress), [], null, NOW, 0, {}, EN)
  expect(deriveRowState(input({ auto: auto('waiting', NOW - 13 * 60 * MIN), steps: [placeholder, step('Read the file', 'done'), step('Count the lines', 'done')], events: { hasSessionEnd: false, lastEventAt: NOW - 13 * 60 * MIN, host: 'antigravity' } }))).toBe('toCheck')
  expect(old.finished).toHaveLength(1)
  expect(old.stopped).toEqual([])
  const staleModel = serveModel(old, [], EN, new Set(), false, undefined, false, { now: NOW, repoOf: () => null, versions: { board: '1.2.3', package: null }, unreadable: [] })
  expect(staleModel.finished![0]?.canArchive).toBe(true)
  expect(staleModel.finished![0]?.canConfirm).toBe(true)

  const goneProgress = antigravityFile('waiting', TICKED)
  const projects = parseProgress(goneProgress)
  const block = projects[0]?.tasks[0]?.auto ?? null
  expect(block).not.toBeNull()
  const goneSet = new Set(block === null ? [] : [blockKey(block)])
  const lost = buildView(projects, [], null, NOW, 0, {}, EN, [], {}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, goneSet)
  expect(deriveRowState(input({ auto: auto('waiting', NOW - 5 * MIN), steps: [placeholder, step('Read the file', 'done'), step('Count the lines', 'done')], liveness: 'dead' }))).toBe('toCheck')
  expect(lost.finished).toHaveLength(1)
  expect(lost.stopped).toEqual([])
  const goneModel = serveModel(lost, [], EN, new Set(), false, undefined, false, { now: NOW, repoOf: () => null, versions: { board: '1.2.3', package: null }, unreadable: [] })
  expect(goneModel.finished![0]?.canArchive).toBe(true)
  expect(goneModel.finished![0]?.canConfirm).toBe(true)
  const doneKeyName = goneModel.finished![0]!.key!
  const doneFp = goneModel.finished![0]!.fp!
  const doneItems = boardItems(lost, [], true, false, true)
  expect(serveAction(doneItems, { key: doneKeyName, type: 'archive', text: '', session: '', fp: doneFp }, EN).type).toBe('archive')
  expect(serveAction(doneItems, { key: doneKeyName, type: 'done', text: '', session: '', fp: doneFp }, EN).type).toBe('done')
  expect(takeTask(goneProgress, doneItems.find(one => one.type === 'row')!.row.archive!, NOW, EN, {}, undefined, goneSet)).not.toBeNull()
})

test('an all-ticked waiting block with no placeholder confirms state=done and Done offers Archive and Confirm done', () => {
  const noPlaceholder = antigravityFile('waiting', ['- [x] Read the file', '- [x] Count the lines'])
  const view = buildView(parseProgress(noPlaceholder), [], null, NOW, 0, {}, EN)
  expect(view.finished).toHaveLength(1)
  expect(view.stopped).toEqual([])
  const model = serveModel(view, [], EN, new Set(), false, undefined, false, { now: NOW, repoOf: () => null, versions: { board: '1.2.3', package: null }, unreadable: [] })
  expect(model.finished![0]?.canArchive).toBe(true)
  expect(model.finished![0]?.canConfirm).toBe(true)
  const items = boardItems(view, [], true, false, true)
  const row = items.find(one => one.type === 'row')
  if (row?.type !== 'row' || row.row.confirm == null) throw new Error('Missing Done confirm ref')
  const confirmed = confirmTask(noPlaceholder, row.row.confirm, NOW, EN)
  expect(confirmed?.text).toContain('state=done')
  expect(confirmed?.entries).toEqual([])
  expect(takeTask(noPlaceholder, row.row.archive!, NOW, EN)).not.toBeNull()
})

test('a done block holding only its ticked placeholder still reads toCheck', () => {
  // As on main: the session already ended done, so the placeholder-only branches below do not apply.
  const quiet = input({ auto: auto('done', NOW - 60 * MIN), steps: [step('Waiting for the next instruction', 'done')], events: { hasSessionEnd: false, lastEventAt: NOW - 60 * MIN, host: 'antigravity' }, liveness: 'unknown' })
  expect(deriveRowState(quiet)).toBe('toCheck')
  const noAge = input({ auto: auto('done', NOW - 60 * MIN), steps: [step('Waiting for the next instruction', 'done')], events: { hasSessionEnd: false, lastEventAt: 0, host: 'antigravity' }, liveness: 'unknown' })
  expect(deriveRowState(noAge)).toBe('toCheck')
  // An open placeholder on a done block keeps the older reading: the session may still be settling.
  const open = input({ auto: auto('done', NOW - 60 * MIN), steps: [step('Waiting for the next instruction', 'todo')], events: { hasSessionEnd: false, lastEventAt: NOW - 60 * MIN, host: 'antigravity' }, liveness: 'unknown' })
  expect(deriveRowState(open)).toBe('unsure')
})
