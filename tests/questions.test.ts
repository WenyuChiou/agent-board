import { test, expect } from 'claude-code/testing'
import { parseProgress } from '../hooks/parse'
import { buildView } from '../hooks/view'
import { acknowledgementKeys, answeredToken, archiveQuestionsKept, captureCovers, captureJson, compactQuestionsJson, copiesToKeep, emptyQuestions, isAskedBy, isContinuationTurn, isQuestionSnapshot, isTurnRecorded, isTornLedger, ledgerLeftovers, LEDGER_TEMP_MS, migratedAnswered, migrationKey, observeQuestions, ownQuestionsKey, parseCapture, parseQuestions, prunableCaptures, prunableProofs, questionFilesKey, questionStatsKey, questionScope, questionWords, questionsJson, refTasks, resolveQuestion, resolvedQuestionsToRetire, withCaptures } from '../hooks/questions'
import type { QuestionAnswerEvidence, QuestionLedger, QuestionRecord } from '../hooks/questions'
import type { ProgressMirror } from '../types'
import { edited, finished, held, ledgerOf, named, proof, question, reopened } from './fixtures/question-files'
import { STRINGS } from '../hooks/strings'
import { sha256 } from '../hooks/sha256'
import { applyTaskCreate, applyTaskUpdate, emptyMirror, fromTaskList, markAnswered, questionToken } from '../hooks/mirror'
import { markAsked } from '../hooks/digest'
import { renderAutoBlock } from '../hooks/blocks'
import { remindersOf } from '../hooks/remind'
import { peekInbox } from '../hooks/board'
import type { PendingTurn } from '../hooks/board'
import { answerAgentPrompt, blockId } from '../hooks/inbox'
import type { AgentTurn } from '../hooks/inbox'
import { reusableQuestionObservation } from '../scripts/question-observation'

const NOW = Date.parse('2026-10-16T12:00:00Z')
const file = (steps: string, project = 'demo', session = 'a1b2c3d4'): string =>
  `## ${project}\n<!-- auto session=${session} agent=codex state=waiting updated=${new Date(NOW).toISOString()} dir=${encodeURIComponent(`/work/${project}`)} -->\n### Ship\n${steps}\n<!-- /auto session=${session} -->\n`
const observe = (ledger: QuestionLedger, text: string, answered: string[] = [], at = NOW, settled = true) =>
  observeQuestions(ledger, parseProgress(text), null, answered, at, settled)
const view = (ledger: QuestionLedger, text: string, answered: string[] = []) =>
  buildView(parseProgress(text), [], null, NOW, 0, {}, STRINGS.en, answered, {}, ledger)

test('same-prefix peers keep independent unanswered question records and displays across agents', () => {
  for (const ownAgent of ['claude', 'codex']) for (const peerAgent of ['claude', 'codex']) {
    const mine = { ...applyTaskCreate(emptyMirror('a1b2c3d4-person-a', 'demo', NOW, '', ownAgent), { subject: 'Alpha question?', metadata: { waiting: 'you' } }, '1', NOW), title: 'Alpha work' }
    const peer = { ...applyTaskCreate(emptyMirror('a1b2c3d4-person-b', 'demo', NOW, '', peerAgent), { subject: 'Beta question?', metadata: { waiting: 'you' } }, '1', NOW), title: 'Beta work' }
    const ownFile = `## demo\n${renderAutoBlock(mine).join('\n')}\n`
    const text = `${ownFile}${renderAutoBlock(peer).join('\n')}\n`
    const projects = parseProgress(text)
    const fresh = observeQuestions(emptyQuestions(), projects, null, [], NOW, true).ledger
    expect(fresh.records).toHaveLength(2)
    expect(view(fresh, text).waiting.map(item => item.text).sort()).toEqual(['Alpha question?', 'Beta question?'])
    const initial = observeQuestions(emptyQuestions(), parseProgress(ownFile), mine, [], NOW, true).ledger
    const alphaId = initial.records[0]!.id
    const ledger = observeQuestions(initial, projects, mine, [], NOW + 1, true).ledger
    expect(ledger.records).toHaveLength(2)
    expect(ledger.records.every(record => record.isPresent && record.isUnresolved)).toBe(true)
    expect(new Set(ledger.records.map(record => record.scope)).size).toBe(2)
    expect(ledger.records.find(record => record.words === 'Alpha question?')?.id).toBe(alphaId)
    const ids = ledger.records.map(record => record.id).sort()
    for (const current of [mine, peer, null]) {
      const observed = observeQuestions(ledger, projects, current, [], NOW + 2, true).ledger
      const shown = buildView(projects, [], current, NOW + 2, 0, {}, STRINGS.en, [], {}, observed)
      expect(shown.waiting.map(item => item.text).sort()).toEqual(['Alpha question?', 'Beta question?'])
      expect(shown.waiting.map(item => item.hideKey).sort()).toEqual(ids)
      const hidden = buildView(projects, [], current, NOW + 2, 0, {}, STRINGS.en, [alphaId], {}, observed)
      expect(hidden.hidden.map(item => item.text)).toEqual(['Alpha question?'])
      expect(hidden.waiting.map(item => item.text)).toEqual(['Beta question?'])
    }
    const alone = observeQuestions(ledger, parseProgress(ownFile), mine, [alphaId], NOW + 3, true).ledger
    expect(alone.records.find(record => record.words === 'Alpha question?' && record.isPresent)?.id).toBe(alphaId)
    const frozen = new Set([questionScope('demo', ownAgent, 'a1b2c3d4'), questionScope('demo', peerAgent, 'a1b2c3d4')])
    const held = observeQuestions(ledger, projects, null, [], NOW + 4, true, 'frozen', undefined, [], [], frozen).ledger
    expect(held.records).toEqual(ledger.records)
  }
})

test('a question keeps its id, hide and resolution after a same-prefix peer with no question leaves', () => {
  const mine = { ...applyTaskCreate(emptyMirror('a1b2c3d4-person-a', 'demo', NOW), { subject: 'Alpha question?', metadata: { waiting: 'you' } }, '1', NOW), title: 'Alpha work' }
  const peer = { ...applyTaskCreate(emptyMirror('a1b2c3d4-person-b', 'demo', NOW), { subject: 'Quiet step' }, '1', NOW), title: 'Beta work' }
  const ownFile = `## demo\n${renderAutoBlock(mine).join('\n')}\n`
  const both = parseProgress(`${ownFile}${renderAutoBlock(peer).join('\n')}\n`)
  const alone = parseProgress(ownFile)
  const first = observeQuestions(emptyQuestions(), alone, mine, [], NOW, true).ledger
  const id = first.records[0]!.id
  const left = observeQuestions(observeQuestions(first, both, mine, [id], NOW + 1, true).ledger, alone, mine, [id], NOW + 2, true).ledger
  expect(left.records.map(record => [record.id, record.isPresent, record.firstObserved])).toEqual([[id, true, first.records[0]!.firstObserved]])
  const met = observeQuestions(first, both, mine, [id], NOW + 1, true).ledger
  for (const ledger of [met, left]) {
    expect(parseQuestions(questionsJson(ledger))).toEqual(ledger)
    expect(parseQuestions(compactQuestionsJson(ledger))).toEqual(ledger)
    const capture = captureJson(ledger.records[0]!, 'unresolved')
    expect(parseCapture(capture, sha256(capture))?.record.id).toBe(id)
  }
  expect(buildView(alone, [], mine, NOW + 2, 0, {}, STRINGS.en, [id], {}, left).hidden.map(item => item.text)).toEqual(['Alpha question?'])

  const fresh = observeQuestions(emptyQuestions(), both, null, [], NOW, true).ledger
  const freshId = fresh.records[0]!.id
  const freshLeft = observeQuestions(fresh, alone, null, [freshId], NOW + 1, true).ledger
  expect(freshLeft.records.map(record => [record.id, record.isPresent])).toEqual([[freshId, true]])

  const resolved = resolveQuestion(observeQuestions(emptyQuestions(), alone, null, [], NOW, true).ledger, observeQuestions(emptyQuestions(), alone, null, [], NOW, true).ledger.records[0]!.id, NOW + 1)
  const after = observeQuestions(observeQuestions(resolved, both, null, [], NOW + 2, true).ledger, alone, null, [], NOW + 3, true).ledger
  expect(after.records.filter(record => record.isUnresolved)).toEqual([])

  const asker = { ...applyTaskCreate(emptyMirror('a1b2c3d4-person-b', 'demo', NOW), { subject: 'Beta question?', metadata: { waiting: 'you' } }, '1', NOW), title: 'Beta work' }
  const paneOnly = parseProgress(`## demo\n${renderAutoBlock(asker).join('\n')}\n`)
  const pane = observeQuestions(emptyQuestions(), paneOnly, mine, [], NOW, true).ledger
  const betaId = pane.records.find(record => record.words === 'Beta question?')!.id
  const script = observeQuestions(pane, paneOnly, null, [betaId], NOW + 1, true).ledger
  expect(script.records.filter(record => record.words === 'Beta question?' && record.isPresent).map(record => record.id)).toEqual([betaId])
})

test('a run under the current session alias stays out of its questions', () => {
  const mine = { ...applyTaskCreate(emptyMirror('a1b2c3d4-person-a', 'demo', NOW), { subject: 'Alpha question?', metadata: { waiting: 'you' } }, '1', NOW), title: 'Alpha work' }
  const ownBlock = renderAutoBlock(mine).join('\n')
  const at = new Date(NOW).toISOString()
  const run = (task: string): string => `<!-- auto session=a1b2c3d4 agent=claude state=waiting updated=${at} resume=a1b2c3d4-run origin=run parent=a1b2c3d4-person-a -->\n### Run work\n${task}\n<!-- /auto session=a1b2c3d4 -->`
  const first = observeQuestions(emptyQuestions(), parseProgress(`## demo\n${ownBlock}\n`), mine, [], NOW, true).ledger
  const id = first.records[0]!.id
  for (const task of [`- [?] Alpha question? <!-- id=1 -->`, `- [?] Run question? <!-- id=2 -->`]) {
    const projects = parseProgress(`## demo\n${ownBlock}\n${run(task)}\n`)
    expect(projects[0]!.tasks[1]!.auto?.isRun).toBe(true)
    const next = observeQuestions(first, projects, mine, [id], NOW + 1, true).ledger
    expect(next.records.map(record => [record.id, record.words, record.isPresent])).toEqual([[id, 'Alpha question?', true]])
  }
})

test('archiving a same-prefix peer checks that peer alone', () => {
  const ended = (id: string, title: string, step: string): string => `<!-- auto session=a1b2c3d4 agent=claude state=ended updated=${new Date(NOW).toISOString()} resume=${id} -->\n### ${title}\n${step}\n<!-- /auto session=a1b2c3d4 -->\n`
  const text = `## demo\n${ended('a1b2c3d4-person-a', 'Alpha work', '- [?] Alpha question?')}${ended('a1b2c3d4-person-b', 'Beta work', '- [?] Beta question?')}`
  const projects = parseProgress(text)
  const ledger = observeQuestions(emptyQuestions(), projects, null, [], NOW, true).ledger
  const refOf = (index: number) => {
    const task = projects[0]!.tasks[index]!
    return { project: 'demo', title: task.title, line: task.line, session: 'a1b2c3d4' }
  }
  expect(refTasks(projects, refOf(1)).map(task => task.title)).toEqual(['Beta work'])
  expect(archiveQuestionsKept(projects, refOf(1), ledger)).toBe(true)
  expect(archiveQuestionsKept(projects, refOf(1), emptyQuestions())).toBe(false)

  const quiet = parseProgress(`## demo\n${ended('a1b2c3d4-person-a', 'Alpha work', '- [?] Alpha question?')}${ended('a1b2c3d4-person-b', 'Beta work', '- [x] Done')}`)
  expect(refTasks(quiet, { project: 'demo', title: 'Beta work', line: quiet[0]!.tasks[1]!.line, session: 'a1b2c3d4' }).some(task => task.steps.some(step => step.status === 'waiting'))).toBe(false)

  const sameTitle = parseProgress(`## demo\n${ended('a1b2c3d4-person-a', 'Same work', '- [?] Alpha question?')}${ended('a1b2c3d4-person-b', 'Same work', '- [?] Beta question?')}`)
  const second = sameTitle[0]!.tasks[1]!
  const secondRef = { project: 'demo', title: 'Same work', line: second.line, session: 'a1b2c3d4' }
  expect(refTasks(sameTitle, secondRef)).toEqual([second])
  const sameTitleLedger = observeQuestions(emptyQuestions(), sameTitle, null, [], NOW, true).ledger
  expect(sameTitleLedger.records.filter(record => isAskedBy(record, secondRef, second)).map(record => record.words)).toEqual(['Beta question?'])
  expect(archiveQuestionsKept(sameTitle, secondRef, sameTitleLedger)).toBe(true)

  const crossText = (agent: string, step: string): string => ended('a1b2c3d4-person-a', 'Same work', step).replace('agent=claude', `agent=${agent}`)
  const cross = parseProgress(`## demo\n${crossText('codex', '- [?] Alpha question?')}${crossText('claude', '- [?] Beta question?')}`)
  const picked = cross[0]!.tasks[1]!
  const crossRef = { project: 'demo', title: 'Same work', line: picked.line, session: 'a1b2c3d4' }
  const crossLedger = observeQuestions(emptyQuestions(), cross, null, [], NOW, true).ledger
  expect(refTasks(cross, crossRef)).toEqual([picked])
  expect(crossLedger.records.filter(record => isAskedBy(record, crossRef, picked)).map(record => record.words)).toEqual(['Beta question?'])
  const noResume = (text: string): string => text.replace(/ resume=\S+/, '')
  for (const [codex, claude] of [[noResume, (text: string) => text], [noResume, noResume]] as const) {
    const old = parseProgress(`## demo\n${codex(crossText('codex', '- [?] Alpha question?'))}${claude(crossText('claude', '- [?] Beta question?'))}`)
    const oldPick = old[0]!.tasks[1]!
    const oldRef = { ...crossRef, line: oldPick.line }
    const oldLedger = observeQuestions(emptyQuestions(), old, null, [], NOW, true).ledger
    expect(oldLedger.records.filter(record => isAskedBy(record, oldRef, oldPick)).map(record => record.words)).toEqual(['Beta question?'])
  }

  const twins = parseProgress(`## demo\n${ended('a1b2c3d4-person-a', 'Twin work', '- [?] Twin question?')}${ended('a1b2c3d4-person-a', 'Twin work', '- [?] Twin question?')}`)
  expect(refTasks(twins, { project: 'demo', title: 'Twin work', line: twins[0]!.tasks[1]!.line, session: 'a1b2c3d4' })).toHaveLength(2)
})

test('an own question saved before same-prefix identity keeps its record when a peer appears', () => {
  const mine = { ...applyTaskCreate(emptyMirror('a1b2c3d4-person-a', 'demo', NOW), { subject: 'Alpha question?', metadata: { waiting: 'you' } }, '1', NOW), title: 'Alpha work' }
  const peer = { ...applyTaskCreate(emptyMirror('a1b2c3d4-person-b', 'demo', NOW), { subject: 'Beta question?', metadata: { waiting: 'you' } }, '1', NOW), title: 'Beta work' }
  const ownFile = `## demo\n${renderAutoBlock(mine).join('\n')}\n`
  const saved = observeQuestions(emptyQuestions(), parseProgress(ownFile), mine, [], NOW, true).ledger
  const old = { ...saved, records: saved.records.map(record => {
    const { task, title, context } = JSON.parse(record.source!.data) as Record<string, unknown>
    return { ...record, source: { ...record.source!, data: JSON.stringify({ task, title, context }) } }
  }) }
  const projects = parseProgress(`${ownFile}${renderAutoBlock(peer).join('\n')}\n`)
  for (const current of [mine, null]) {
    const next = observeQuestions(old, projects, current, [], NOW + 60000, true).ledger
    const alpha = next.records.filter(record => record.words === 'Alpha question?')
    expect(alpha.map(record => [record.id, record.firstObserved, record.isPresent])).toEqual([[saved.records[0]!.id, NOW, true]])
    expect(parseQuestions(questionsJson(next))).toEqual(next)
    expect(buildView(projects, [], current, NOW + 60000, 0, {}, STRINGS.en, [], {}, next).waiting.map(item => item.text).sort()).toEqual(['Alpha question?', 'Beta question?'])
  }
  const quiet = { ...applyTaskCreate(emptyMirror('a1b2c3d4-person-b', 'demo', NOW), { subject: 'Quiet step' }, '1', NOW), title: 'Beta work' }
  const withQuiet = parseProgress(`${ownFile}${renderAutoBlock(quiet).join('\n')}\n`)
  const resolved = resolveQuestion(old, saved.records[0]!.id, NOW + 1)
  const alone = observeQuestions(resolved, parseProgress(ownFile), mine, [], NOW + 2, true).ledger
  expect(alone.records.filter(record => record.isUnresolved)).toEqual([])
  expect(alone.records.map(record => record.id)).toEqual([saved.records[0]!.id])
  expect(parseQuestions(compactQuestionsJson(alone))).toEqual(alone)
  // Its answer can't be told from the peer's, so it shows again rather than hide theirs.
  const beside = observeQuestions(resolved, withQuiet, mine, [], NOW + 2, true).ledger
  expect(beside.records.map(record => [record.words, record.isUnresolved])).toEqual([['Alpha question?', false], ['Alpha question?', true]])
  expect(beside.records[0]!.id).toBe(saved.records[0]!.id)

  // Another open question of the session doesn't reopen this one, whatever its words.
  for (const second of ['Second question?', 'Alpha question?']) {
    const two = { ...applyTaskCreate(mine, { subject: second, metadata: { waiting: 'you' } }, '2', NOW), title: 'Alpha work' }
    const twoFile = `## demo\n${renderAutoBlock(two).join('\n')}\n`
    const first = observeQuestions(emptyQuestions(), parseProgress(twoFile), two, [], NOW, true).ledger
    const stripped = { ...first, records: first.records.map(record => {
      const { task, title, context } = JSON.parse(record.source!.data) as Record<string, unknown>
      return { ...record, source: { ...record.source!, data: JSON.stringify({ task, title, context }) } }
    }) }
    const after = observeQuestions(resolveQuestion(stripped, first.records[0]!.id, NOW + 1), parseProgress(twoFile), two, [], NOW + 2, true).ledger
    expect(after.records.map(record => [record.id, record.isUnresolved])).toEqual([[first.records[0]!.id, false], [first.records[1]!.id, true]])
  }
})

test('a resolved record with no full id is no answer for a peer sharing its alias', () => {
  const block = (resume: string | null, title: string, step: string): string => `<!-- auto session=a1b2c3d4 agent=codex state=waiting updated=${new Date(NOW).toISOString()}${resume === null ? '' : ` resume=${resume}`} -->\n### ${title}\n- [?] ${step}\n<!-- /auto session=a1b2c3d4 -->\n`
  const see = (ledger: QuestionLedger, text: string, at: number) => observeQuestions(ledger, parseProgress(`## demo\n${text}`), null, [], at, true)
  const pass = (ledger: QuestionLedger, text: string, at: number) => parseQuestions(questionsJson(see(ledger, text, at).ledger))
  const shown = (ledger: QuestionLedger, text: string, at: number) => buildView(parseProgress(`## demo\n${text}`), [], null, at, 0, {}, STRINGS.en, [], {}, ledger).waiting.map(item => item.text).sort()

  const asked = pass(emptyQuestions(), block(null, 'Alpha', 'Dead?'), NOW)
  const closed = pass(resolveQuestion(asked, asked.records[0]!.id, NOW + 1), '', NOW + 2)
  const holding = pass(closed, block('a1b2c3d4-person-b', 'Bravo', 'B open?'), NOW + 3)
  const both = block('a1b2c3d4-person-a', 'Beta', 'A ask?') + block('a1b2c3d4-person-b', 'Alpha', 'Dead?')
  expect(Object.values(see(holding, both, NOW + 4).keys)).not.toContain(asked.records[0]!.id)
  const met = pass(pass(holding, both, NOW + 4), both, NOW + 5)
  expect(shown(met, both, NOW + 5)).toEqual(expect.arrayContaining(['A ask?', 'Dead?']))
  expect(met.records.find(record => record.id === asked.records[0]!.id)!.isUnresolved).toBe(false)
  expect(met.records.filter(record => record.words === 'Dead?' && record.isUnresolved).map(record => record.scope)).toEqual([questionScope('demo', 'codex', 'a1b2c3d4')])
  // The second owner may have left long ago, with its questions closed: the alias still had two.
  const askers = pass(holding, block('a1b2c3d4-person-a', 'Beta', 'A ask?') + block('a1b2c3d4-person-b', 'Bravo', 'B open?'), NOW + 4)
  const quietened = askers.records.filter(record => record.isUnresolved && record.words !== 'Dead?').reduce((ledger, record) => resolveQuestion(ledger, record.id, NOW + 5), askers)
  const left = block('a1b2c3d4-person-b', 'Alpha', 'Dead?')
  expect(Object.values(see(quietened, left, NOW + 6).keys)).not.toContain(asked.records[0]!.id)
  expect(shown(pass(quietened, left, NOW + 6), left, NOW + 6)).toContain('Dead?')
  // A peer with nothing saved can come and go: the question stays on the one open record.
  const noPeer = block('a1b2c3d4-person-b', 'Alpha', 'Dead?')
  const withPeer = `${noPeer}<!-- auto session=a1b2c3d4 agent=codex state=working updated=${new Date(NOW).toISOString()} resume=a1b2c3d4-person-a -->\n### Quiet\n- [ ] A quiet step\n<!-- /auto session=a1b2c3d4 -->\n`
  const opened = pass(holding, withPeer, NOW + 4)
  const openIds = (ledger: QuestionLedger) => ledger.records.filter(record => record.words === 'Dead?' && record.isUnresolved).map(record => record.id)
  const firstOpen = openIds(opened)
  expect(firstOpen.length).toBe(1)
  const cycled = pass(pass(pass(pass(opened, noPeer, NOW + 5), withPeer, NOW + 6), noPeer, NOW + 7), withPeer, NOW + 8)
  expect(openIds(cycled)).toEqual(firstOpen)
  expect(shown(cycled, withPeer, NOW + 8).filter(text => text === 'Dead?')).toEqual(['Dead?'])
  // With no peer, only a record showing the same copies counts as that open record.
  const lone = block('a1b2c3d4-person-b', 'Alpha', 'Dead?')
  const returned = pass(pass(asked, '', NOW + 1), block(null, 'Alpha', 'Dead?'), NOW + 2)
  const latest = returned.records.at(-1)!
  const answered = resolveQuestion(returned, latest.id, NOW + 3)
  expect(shown(pass(pass(answered, lone, NOW + 4), lone, NOW + 5), lone, NOW + 5)).toEqual(['Dead?'])
  const dup = block(null, 'Alpha', 'Dup?')
  const dupAsked = pass(emptyQuestions(), dup, NOW)
  const dupClosed = resolveQuestion(dupAsked, dupAsked.records[0]!.id, NOW + 1)
  const oneCopy = block('a1b2c3d4-person-b', 'Alpha', 'Dup?')
  const twoCopies = block('a1b2c3d4-person-b', 'Alpha', 'Dup?\n- [?] Dup?')
  const copied = pass(pass(pass(dupClosed, oneCopy, NOW + 2), twoCopies, NOW + 3), oneCopy, NOW + 4)
  expect(shown(copied, oneCopy, NOW + 4)).toEqual(['Dup?', 'Dup?'])
  // A block that still has no full id is the same block, whoever else shares the alias.
  const others = block('a1b2c3d4-person-b', 'Bravo', 'B open?') + block('a1b2c3d4-person-c', 'Gamma', 'C open?')
  const still = block(null, 'Alpha', 'Dead?') + others
  expect(shown(pass(pass(closed, others, NOW + 3), still, NOW + 4), still, NOW + 4)).not.toContain('Dead?')

  const mirror = { ...applyTaskCreate(emptyMirror('a1b2c3d4-person-a', 'demo', NOW), { subject: 'Same?', metadata: { waiting: 'you' } }, '1', NOW), title: 'Alpha' }
  const own = observeQuestions(emptyQuestions(), parseProgress(`## demo\n${renderAutoBlock(mirror).join('\n')}\n`), mirror, [], NOW, true).ledger
  const old = { ...own, records: own.records.map(record => {
    const { task, title, context } = JSON.parse(record.source!.data) as Record<string, unknown>
    return { ...record, source: { ...record.source!, data: JSON.stringify({ task, title, context }) } }
  }) }
  const peers = `${renderAutoBlock({ ...mirror, title: 'Renamed', resume: 'a1b2c3d4-person-a' }).join('\n')}\n${renderAutoBlock({ ...mirror, sessionId: 'a1b2c3d4-person-b', resume: 'a1b2c3d4-person-b' }).join('\n')}\n`
  const twice = pass(pass(resolveQuestion(old, own.records[0]!.id, NOW + 1), peers, NOW + 2), peers, NOW + 3)
  expect(shown(twice, peers, NOW + 3)).toEqual(['Same?', 'Same?'])
  expect(twice.records.find(record => record.id === own.records[0]!.id)!.isUnresolved).toBe(false)
})

test('a pending question pairs with the same-prefix peer block that asked it', () => {
  const block = (id: string, title: string, step: string): string => `<!-- auto session=a1b2c3d4 agent=codex state=waiting updated=${new Date(NOW).toISOString()} resume=${id} -->\n### ${title}\n- [?] ${step}\n<!-- /auto session=a1b2c3d4 -->\n`
  const projects = parseProgress(`## demo\n${block('a1b2c3d4-person-a', 'Alpha work', 'Same ask?')}${block('a1b2c3d4-person-b', 'Beta work', 'Other ask?')}`)
  const turn = { project: 'demo', agent: 'codex', id: 'a1b2c3d4', session: 'a1b2c3d4-person-a', text: 'Same ask?', isQuestion: true, at: NOW } as PendingTurn
  const ledger = observeQuestions(emptyQuestions(), projects, null, [], NOW, true, 'pending', undefined, [turn]).ledger
  expect(ledger.records.map(record => record.words).sort()).toEqual(['Other ask?', 'Same ask?'])
  expect(isTurnRecorded(ledger, turn)).toBe(true)
  expect(isTurnRecorded(emptyQuestions(), turn)).toBe(false)

  const both = parseProgress(`## demo\n${block('a1b2c3d4-person-a', 'Alpha work', 'Same ask?')}${block('a1b2c3d4-person-b', 'Beta work', 'Same ask?')}`)
  const shared = observeQuestions(emptyQuestions(), both, null, [], NOW, true, 'pending', undefined, [{ ...turn, sourceRevisions: ['a'.repeat(64)] }]).ledger
  expect(shared.records.map(record => record.source?.kind)).toEqual(['block', 'block'])
  const carrying = shared.records.filter(record => (record.producerSources ?? []).length > 0)
  expect(carrying.map(record => record.source!.task)).toEqual(['Alpha work'])

  const twice = parseProgress(`## demo\n<!-- auto session=a1b2c3d4 agent=codex state=waiting updated=${new Date(NOW).toISOString()} -->\n### Alpha work\n- [?] Same ask?\n- [?] Same ask?\n<!-- /auto session=a1b2c3d4 -->\n`)
  expect(observeQuestions(emptyQuestions(), twice, null, [], NOW, true, 'pending', undefined, [turn]).ledger.records.filter(record => record.source?.kind === 'inbox')).toHaveLength(1)
})

test('a saved turn with no full session stays held while two same-prefix owners could have asked it', () => {
  const block = (id: string, title: string, step: string): string => `<!-- auto session=a1b2c3d4 agent=codex state=waiting updated=${new Date(NOW).toISOString()} resume=${id} -->\n### ${title}\n- [?] ${step}\n<!-- /auto session=a1b2c3d4 -->\n`
  const alpha = block('a1b2c3d4-person-a', 'Alpha work', 'Alpha ask?'), beta = block('a1b2c3d4-person-b', 'Beta work', 'Beta ask?')
  const saved = { project: 'demo', agent: 'codex', id: 'a1b2c3d4', text: 'Beta ask?', isQuestion: true, at: NOW } as PendingTurn
  const pass = (ledger: QuestionLedger, text: string, turn: PendingTurn) => observeQuestions(ledger, parseProgress(`## demo\n${text}`), null, [], NOW, true, 'pending', undefined, [turn]).ledger
  const carrying = (ledger: QuestionLedger) => ledger.records.filter(record => (record.producerSources ?? []).length > 0)

  for (const turn of [saved, { ...saved, text: 'Neither ask?' }]) {
    const held = parseQuestions(questionsJson(pass(emptyQuestions(), alpha + beta, turn)))
    expect(held.records.map(record => record.source?.kind)).toEqual(['block', 'block'])
    expect(carrying(held)).toEqual([])
    expect(isTurnRecorded(held, turn)).toBe(false)
  }
  // Once one owner holds the alias the turn pairs with it, and later peers leave that capture alone.
  const alone = parseQuestions(questionsJson(pass(emptyQuestions(), beta, saved)))
  expect(carrying(alone).map(record => record.source?.task)).toEqual(['Beta work'])
  expect(isTurnRecorded(alone, saved)).toBe(true)
  const established = parseQuestions(questionsJson(pass(alone, alpha + beta, saved)))
  expect(isTurnRecorded(established, saved)).toBe(true)
  // A turn that names its full session is still paired beside a peer.
  const named = { ...saved, session: 'a1b2c3d4-person-b' }
  expect(isTurnRecorded(pass(emptyQuestions(), alpha + beta, named), named)).toBe(true)
  // A peer that has no question left still names a second owner.
  const finished = block('a1b2c3d4-person-a', 'Alpha work', 'Alpha ask?').replace('- [?]', '- [x]')
  expect(isTurnRecorded(pass(emptyQuestions(), finished + beta, saved), saved)).toBe(false)
  // So does the current session, whose own block the pass leaves out.
  const mine = { ...applyTaskCreate(emptyMirror('a1b2c3d4-person-a', 'demo', NOW, '/demo', 'codex'), { subject: 'Own ask?', metadata: { waiting: 'you' } }, '1', NOW), title: 'Own work' }
  const beside = observeQuestions(emptyQuestions(), parseProgress(`## demo\n${beta}`), mine, [], NOW, true, 'pending', undefined, [saved]).ledger
  expect(carrying(beside)).toEqual([])
  expect(isTurnRecorded(beside, saved)).toBe(false)
  // A run asks nobody, so it owns no question under the alias.
  const run = { ...mine, sessionId: 'a1b2c3d4-run-9', isRun: true }
  const besideRun = observeQuestions(emptyQuestions(), parseProgress(`## demo\n${beta}`), run, [], NOW, true, 'pending', undefined, [saved]).ledger
  expect(isTurnRecorded(besideRun, saved)).toBe(true)
})

test('a saved inbox question keeps its id when its block appears beside a same-prefix peer', () => {
  const block = (id: string, title: string, step: string): string => `<!-- auto session=a1b2c3d4 agent=codex state=waiting updated=${new Date(NOW).toISOString()} resume=${id} -->\n### ${title}\n- [?] ${step}\n<!-- /auto session=a1b2c3d4 -->\n`
  const turn = { project: 'demo', agent: 'codex', id: 'a1b2c3d4', session: 'a1b2c3d4-person-a', text: 'Inbox ask?', isQuestion: true, at: NOW, sourceAt: NOW, sourceRevisions: ['a'.repeat(64)] } as PendingTurn
  const pass = (ledger: QuestionLedger, text: string, pending: PendingTurn[], at = NOW + 1) => parseQuestions(questionsJson(observeQuestions(ledger, parseProgress(`## demo\n${text}`), null, [], at, true, 'pending', undefined, pending).ledger))
  const saved = pass(emptyQuestions(), '', [turn], NOW)
  const id = saved.records[0]!.id

  for (const [other, words] of [['Other ask?', ['Inbox ask?', 'Other ask?']], ['Inbox ask?', ['Inbox ask?', 'Inbox ask?']]] as const) {
    const file = block('a1b2c3d4-person-a', 'Alpha work', 'Inbox ask?') + block('a1b2c3d4-person-b', 'Beta work', other)
    for (const pending of [[turn], []]) {
      const met = pass(saved, file, pending)
      expect(met.records.map(record => record.words)).toEqual([...words])
      expect(met.records[0]!.id).toBe(id)
      expect(met.records[1]!.scope).toBe(questionScope('demo', 'codex', 'a1b2c3d4-person-b'))
      expect(isTurnRecorded(met, turn)).toBe(true)
      expect(view(met, `## demo\n${file}`).waiting.map(item => item.text).sort()).toEqual([...words].sort())
      const resolved = pass(resolveQuestion(met, id, NOW + 2), file, [], NOW + 3)
      expect(resolved.records.find(record => record.id === id)?.resolvedAt).toBeDefined()
      expect(resolved.records.find(record => record.scope === questionScope('demo', 'codex', 'a1b2c3d4-person-b'))?.isUnresolved).toBe(true)
    }
  }
  // A question resolved before its block appears stays resolved, with or without a peer, and a peer's stays open.
  const done = resolveQuestion(saved, id, NOW + 1)
  for (const other of ['', block('a1b2c3d4-person-b', 'Beta work', 'Inbox ask?')]) {
    const file = block('a1b2c3d4-person-a', 'Alpha work', 'Inbox ask?') + other
    const after = pass(done, file, [], NOW + 2)
    expect(after.records.filter(record => record.isUnresolved).map(record => record.scope)).toEqual(other === '' ? [] : [questionScope('demo', 'codex', 'a1b2c3d4-person-b')])
    expect(after.records.find(record => record.id === id)?.resolvedAt).toBe(done.records[0]!.resolvedAt)
    expect(view(after, `## demo\n${file}`).waiting.map(item => item.text)).toEqual(other === '' ? [] : ['Inbox ask?'])
  }
  // The peer's block alone does not take the resolved question.
  const peerFile = block('a1b2c3d4-person-b', 'Beta work', 'Inbox ask?')
  expect(pass(done, peerFile, [], NOW + 2).records.filter(record => record.isUnresolved).map(record => record.scope)).toEqual([questionScope('demo', 'codex', 'a1b2c3d4-person-b')])
  // The opposite order: a peer already holds the alias when the inbox ask arrives, and keeps its record.
  const beta = block('a1b2c3d4-person-b', 'Beta work', 'Beta ask?')
  const holding = pass(pass(emptyQuestions(), beta, [], NOW), block('a1b2c3d4-person-a', 'Alpha work', 'Quiet?').replace('- [?]', '- [x]') + beta, [], NOW + 1)
  const betaId = holding.records[0]!.id
  const ask = { ...turn, text: 'Alpha ask?' }
  const asked = pass(holding, block('a1b2c3d4-person-a', 'Alpha work', 'Quiet?').replace('- [?]', '- [x]') + beta, [ask], NOW + 2)
  const shown = block('a1b2c3d4-person-a', 'Alpha work', 'Alpha ask?') + beta
  const answered = pass(asked, shown, [], NOW + 3)
  const beside = answered.records.find(record => record.words === 'Beta ask?')!
  expect([beside.id, beside.isPresent, beside.isUnresolved]).toEqual([betaId, true, true])
  const rows = view(answered, `## demo\n${shown}`).waiting
  expect(rows.filter(item => item.text === 'Beta ask?').map(item => item.questionId)).toEqual([betaId])
  expect(rows.every(item => item.questionId !== undefined)).toBe(true)
  // So does a block saved before it named a full session, once it does.
  const unnamed = beta.replace(' resume=a1b2c3d4-person-b', '')
  const first = pass(emptyQuestions(), unnamed, [], NOW)
  const later = pass(pass(first, unnamed, [ask], NOW + 1), beta, [], NOW + 2)
  expect(later.records.filter(record => record.words === 'Beta ask?').map(record => record.id)).toEqual([first.records[0]!.id])
  // An earlier asker with no block, resolved or open, does not keep a later asker from its own block.
  const bravo = { ...turn, session: 'a1b2c3d4-person-b', text: 'Bravo ask?', sourceRevisions: ['b'.repeat(64)] } as PendingTurn
  const bravoFile = block('a1b2c3d4-person-b', 'Beta work', 'Bravo ask?')
  for (const [earlier, rows] of [[resolveQuestion(saved, id, NOW + 1), 1], [saved, 2]] as const) {
    const both = pass(earlier, '', [bravo], NOW + 2)
    const bravoId = both.records.find(record => record.words === 'Bravo ask?')!.id
    const rejoined = pass(both, bravoFile, [], NOW + 3)
    expect(rejoined.records.length).toBe(2)
    expect(view(rejoined, `## demo\n${bravoFile}`).waiting.filter(item => item.text === 'Bravo ask?').map(item => item.questionId)).toEqual([bravoId])
    expect(view(rejoined, `## demo\n${bravoFile}`).waiting.length).toBe(rows)
  }
  // Nor does one known only from a record saved earlier, with its block long gone.
  const oldFile = block('a1b2c3d4-person-a', 'Alpha work', 'Old ask?') + block('a1b2c3d4-person-b', 'Beta work', 'Quiet?').replace('- [?]', '- [x]')
  const oldPass = pass(emptyQuestions(), oldFile, [], NOW)
  const gone = pass(resolveQuestion(oldPass, oldPass.records[0]!.id, NOW + 1), '', [], NOW + 2)
  const askedAgain = pass(pass(gone, '', [turn], NOW + 3), '', [bravo], NOW + 4)
  const againId = askedAgain.records.find(record => record.words === 'Bravo ask?')!.id
  const back = pass(askedAgain, bravoFile, [], NOW + 5)
  expect(view(back, `## demo\n${bravoFile}`).waiting.filter(item => item.text === 'Bravo ask?').map(item => item.questionId)).toEqual([againId])
  // A block with no full id isn't known by its title beside a peer: the title can have moved to the peer.
  const plain = block('a1b2c3d4-person-a', 'Alpha work', 'Alpha ask?')
  const before = pass(emptyQuestions(), plain.replace(' resume=a1b2c3d4-person-a', ''), [], NOW)
  const closedOld = resolveQuestion(before, before.records[0]!.id, NOW + 1)
  const moved = [
    plain + beta,
    block('a1b2c3d4-person-a', 'Beta work', 'Beta ask?') + block('a1b2c3d4-person-b', 'Alpha work', 'Alpha ask?'),
    block('a1b2c3d4-person-a', 'Renamed', 'Beta ask?') + block('a1b2c3d4-person-b', 'Alpha work', 'Alpha ask?'),
  ]
  for (const earlier of [closedOld, pass(closedOld, '', [], NOW + 2)]) for (const file of moved) {
    const next = pass(earlier, file, [], NOW + 3)
    const rows = view(next, `## demo\n${file}`).waiting
    expect(rows.map(item => item.text).sort()).toEqual(['Alpha ask?', 'Beta ask?'])
    expect(rows.every(item => item.questionId !== undefined && item.questionId !== before.records[0]!.id)).toBe(true)
    expect(next.records.find(record => record.id === before.records[0]!.id)?.resolvedAt).toBe(closedOld.records[0]!.resolvedAt)
  }
  // The same with a second, open question saved on that block.
  const twoAsked = plain.replace(' resume=a1b2c3d4-person-a', '').replace('- [?] Alpha ask?', '- [?] Alpha ask?\n- [?] Open ask?')
  const twoSaved = pass(emptyQuestions(), twoAsked, [], NOW)
  const oneClosed = resolveQuestion(twoSaved, twoSaved.records.find(record => record.words === 'Alpha ask?')!.id, NOW + 1)
  const titleFile = block('a1b2c3d4-person-a', 'Beta work', 'Beta ask?') + block('a1b2c3d4-person-b', 'Alpha work', 'Alpha ask?').replace('- [?] Alpha ask?', '- [?] Alpha ask?\n- [?] Open ask?')
  expect(view(pass(oneClosed, titleFile, [], NOW + 2), `## demo\n${titleFile}`).waiting.map(item => item.text)).toContain('Alpha ask?')
  // Two inbox asks then both blocks with new words: each new ask gets a record of its own.
  const twoAsks = pass(emptyQuestions(), '', [turn, { ...turn, session: 'a1b2c3d4-person-b', text: 'Bravo ask?', sourceRevisions: ['b'.repeat(64)] } as PendingTurn], NOW)
  const fresh = block('a1b2c3d4-person-a', 'Alpha work', 'New A?') + block('a1b2c3d4-person-b', 'Beta work', 'New B?')
  const freshPass = pass(twoAsks, fresh, [], NOW + 1)
  expect(['New A?', 'New B?'].map(words => freshPass.records.filter(record => record.words === words && record.isPresent).length)).toEqual([1, 1])
  // A record that names no full session is not known to be either peer's.
  const { session: _session, ...oldTurn } = turn
  const old = pass(emptyQuestions(), '', [oldTurn as PendingTurn], NOW)
  const file = block('a1b2c3d4-person-a', 'Alpha work', 'Other ask?') + block('a1b2c3d4-person-b', 'Beta work', 'Beta ask?')
  expect(pass(old, file, []).records.map(record => record.scope)).toEqual([questionScope('demo', 'codex', 'a1b2c3d4'), questionScope('demo', 'codex', 'a1b2c3d4-person-a'), questionScope('demo', 'codex', 'a1b2c3d4-person-b')])
})

test('a same-prefix peer neither answers an inbox ask nor takes its turn', () => {
  const session = 'a1b2c3d4-person-a'
  const turn = { project: 'demo', agent: 'codex', id: 'a1b2c3d4', session, text: 'Inbox ask?', isQuestion: true, at: NOW, sourceAt: NOW } as PendingTurn
  const inbox = observeQuestions(emptyQuestions(), [], null, [], NOW, true, 'pending', undefined, [turn]).ledger
  const later = NOW + 1000
  const peer = { agent: 'codex', id: 'a1b2c3d4', session: 'a1b2c3d4-person-b', event: 'turn' as const, at: later }
  const open = observeQuestions(inbox, [], null, [], later, true, 'pending', undefined, [turn], [peer]).ledger
  expect(open.records.map(record => record.isUnresolved)).toEqual([true])
  expect(buildView([], [], null, later, 0, {}, STRINGS.en, [], {}, open, undefined, [turn]).waiting.map(item => item.text)).toEqual(['Inbox ask?'])
  const replied = observeQuestions(inbox, [], null, [], later, true, 'pending', undefined, [], [{ ...peer, session, event: 'prompt' }]).ledger
  expect(replied.records.map(record => record.isUnresolved)).toEqual([true])
  const own = observeQuestions(inbox, [], null, [], later, true, 'pending', undefined, [], [{ ...peer, session }]).ledger
  expect(own.records.map(record => record.isUnresolved)).toEqual([false])
  const { session: _session, ...oldTurn } = turn
  const old = observeQuestions(emptyQuestions(), [], null, [], NOW, true, 'pending', undefined, [oldTurn as PendingTurn]).ledger
  expect(observeQuestions(old, [], null, [], later, true, 'pending', undefined, [], [peer]).ledger.records.map(record => record.isUnresolved)).toEqual([false])

  const block = `## demo\n<!-- auto session=a1b2c3d4 agent=codex state=waiting updated=${new Date(NOW).toISOString()} resume=a1b2c3d4-person-b -->\n### Beta work\n- [?] Coincidence?\n<!-- /auto session=a1b2c3d4 -->\n`
  const coincidence = { ...turn, text: 'Coincidence?' }
  const apart = observeQuestions(emptyQuestions(), parseProgress(block), null, [], NOW, true, 'pending', undefined, [coincidence]).ledger
  expect(apart.records.map(record => record.source?.kind).sort()).toEqual(['block', 'inbox'])
  expect(apart.records.find(record => record.source?.kind === 'block')?.producerSources ?? []).toEqual([])
  expect(isTurnRecorded(apart, coincidence)).toBe(true)
  const blockOnly = { ...apart, records: apart.records.filter(record => record.source?.kind === 'block') }
  expect(isTurnRecorded(blockOnly, coincidence)).toBe(false)
  const pairOfBlocks = block + block.replace('resume=a1b2c3d4-person-b', 'resume=a1b2c3d4-person-a').replace('### Beta work', '### Alpha work').replace('- [?] Coincidence?', '- [?] Alpha ask?')
  const split = observeQuestions(emptyQuestions(), parseProgress(pairOfBlocks.replace(/\n## demo\n/, '\n')), null, [], NOW, true).ledger
  const peerRecord = split.records.find(record => record.words === 'Coincidence?')!
  expect(peerRecord.scope).toBe(questionScope('demo', 'codex', 'a1b2c3d4-person-b'))
  const peerCarrying = { ...split, records: [{ ...peerRecord, producerSources: [JSON.stringify(coincidence)] }] }
  expect(isTurnRecorded(peerCarrying, coincidence)).toBe(false)
  const [first, second] = ['peer-fixture-1122789', 'peer-fixture-1339192']
  const file = (session: string, order: number, event = 'turn') => ({ name: `codex-${event}-${NOW + order}-${order}.json`, body: JSON.stringify({ session_id: session, cwd: '/demo', last_assistant_message: 'Use staging?' }), at: NOW + order })
  const peers = peekInbox([file(first, 1), file(second, 2)])
  expect(peers.map(one => one.id)).toEqual(['fad2ee8b', 'fad2ee8b'])
  expect(peers.map(one => one.session).sort()).toEqual([first, second])
  const ended = peekInbox([file(first, 1), file(second, 2), file(second, 3, 'end')])
  expect(ended.filter(one => one.isClosed === true).map(one => one.session)).toEqual([second])
})

test('compact question indexes preserve every value and parse like existing formatted indexes', () => {
  const ledger = observeQuestions(emptyQuestions(), parseProgress(file('- [?] 發送 synthetic plan, OK?')), null, [], NOW, true, 'birth').ledger
  const record = ledger.records[0]!
  const enriched = { ...ledger, records: [{ ...record, producerRevisions: [sha256('synthetic revision')], producerSources: ['synthetic producer'], source: { ...record.source!, context: '中文\n"quoted"\u0000\ud800' } }], future: { value: ['retain this', 1, null] } }
  const pretty = questionsJson(enriched)
  const compact = compactQuestionsJson(enriched)
  expect(compact.length).toBeLessThan(pretty.length)
  expect(JSON.parse(compact)).toEqual(JSON.parse(pretty))
  expect(parseQuestions(compact)).toEqual(parseQuestions(pretty))
  expect(captureJson(parseQuestions(compact)!.records[0]!, 'unresolved')).toBe(captureJson(parseQuestions(pretty)!.records[0]!, 'unresolved'))
})

test('retained question observations reuse allocations while new identities keep their current clock and incarnation', () => {
  const projects = parseProgress(file('- [?] Publish the synthetic plan, OK?'))
  const ledger = observeQuestions(emptyQuestions(), projects, null, [], NOW, true, 'birth').ledger
  const proofs = { retired: [], consumed: [] }
  const reader = reusableQuestionObservation()
  const first = reader(ledger, projects, null, [], NOW + 1, true, 'reader:1', proofs)
  const later = reader(ledger, projects, null, [], NOW + 900000, true, 'reader:2', proofs)
  expect(later).toBe(first)
  expect(later).toEqual(observeQuestions(ledger, projects, null, [], NOW + 900000, true, 'reader:2', proofs))
  const empty = emptyQuestions()
  const born = reader(empty, projects, null, [], NOW, true, 'new:1', proofs)
  const renewed = reader(empty, projects, null, [], NOW + 900000, true, 'new:2', proofs)
  expect(renewed.ledger.records[0]?.id).not.toBe(born.ledger.records[0]?.id)
  expect(renewed.ledger.records[0]?.firstObserved).toBe(NOW + 900000)
})

test('question observation reuse invalidates for ledger project hide proof source clock and frozen scope changes', () => {
  const projects = parseProgress(file('- [?] Publish the synthetic plan, OK?'))
  const ledger = observeQuestions(emptyQuestions(), projects, null, [], NOW, true, 'birth').ledger
  type Inputs = Parameters<typeof observeQuestions>
  const baseline: Inputs = [ledger, projects, null, [], NOW + 1, true, 'reader', { retired: [], consumed: [] }, [], [], new Set()]
  const changing = (edit: (input: Inputs) => void): Inputs => {
    const input: Inputs = [...baseline]
    edit(input)
    return input
  }
  const cases: Inputs[] = [
    changing(input => { input[0] = { ...ledger } }),
    changing(input => { input[1] = parseProgress(file('- [?] Publish the changed plan, OK?')) }),
    changing(input => { input[2] = emptyMirror('11223344', 'demo', NOW) }),
    changing(input => { input[3] = [ledger.records[0]!.id] }),
    changing(input => { input[5] = false }),
    changing(input => { input[7] = { retired: [sha256(ledger.records[0]!.id)], consumed: [] } }),
    changing(input => { input[8] = [{ id: 'a1b2c3d4', agent: 'codex', project: 'demo', text: 'A fresh inbox question?', isQuestion: true, at: NOW + 2 }] }),
    changing(input => { input[9] = [{ id: 'a1b2c3d4', agent: 'codex', event: 'prompt', at: NOW + 2 }] }),
    changing(input => { input[10] = new Set([ledger.records[0]!.scope]) }),
  ]
  for (const input of cases) {
    const reader = reusableQuestionObservation()
    const previous = reader(...baseline)
    const changed = reader(...input)
    expect(changed).not.toBe(previous)
    expect(changed).toEqual(observeQuestions(...input))
  }
  const reader = reusableQuestionObservation()
  const mutable: Inputs = [ledger, projects, null, [], NOW + 1, true, 'reader', { retired: [], consumed: [] }, [], [], new Set()]
  const first = reader(...mutable)
  mutable[7]!.retired.push(sha256(ledger.records[0]!.id))
  const retired = reader(...mutable)
  expect(retired).not.toBe(first)
  expect(retired).toEqual(observeQuestions(...mutable))
  const pending: Inputs = [...baseline]
  pending[8] = [{ id: 'a1b2c3d4', agent: 'codex', project: 'demo', text: 'Another inbox question?', isQuestion: true, at: NOW + 2 }]
  pending[0] = observeQuestions(...pending).ledger
  const original = reader(...pending)
  expect(reader(...pending)).toBe(original)
  pending[8]![0]!.at = NOW + 3
  expect(reader(...pending)).not.toBe(original)
  expect(reader(...pending)).toEqual(observeQuestions(...pending))
})

test('a view with reused question observations still updates every age region as time passes', () => {
  const projects = parseProgress(file('- [?] Publish the synthetic plan, OK?'))
  const ledger = observeQuestions(emptyQuestions(), projects, null, [], NOW, true, 'birth').ledger
  const proofs = { retired: [], consumed: [] }
  for (const s of Object.values(STRINGS)) {
    const reader = reusableQuestionObservation()
    for (const at of [NOW, NOW + 13 * 3600000, NOW + 2 * 86400000, NOW + 31 * 86400000]) {
      expect(buildView(projects, [], null, at, 0, {}, s, [], {}, ledger, proofs, [], new Set(), reader))
        .toEqual(buildView(projects, [], null, at, 0, {}, s, [], {}, ledger, proofs))
    }
  }
})

test("your own session's question stays under Waiting on you after 12 quiet hours while the session runs", () => {
  const quiet = NOW - 13 * 60 * 60 * 1000
  const mirror = applyTaskCreate(emptyMirror('11223344-native', 'demo', quiet), { subject: 'Publish?', metadata: { waiting: 'you' } }, '1', quiet)
  const ledger = observeQuestions(emptyQuestions(), [], mirror, [], quiet, true).ledger
  for (const s of Object.values(STRINGS)) for (const state of ['working', 'waiting'] as const) {
    const result = buildView([], [], { ...mirror, state }, NOW, 0, {}, s, [], {}, ledger)
    expect(result.waiting.map(item => item.text)).toEqual(['Publish?'])
    expect(result.overview.waiting).toBe(1)
    expect(result.focus?.type).toBe('ask')
    expect(result.stopped).toEqual([])
    expect(result.reminder).toEqual([])
    expect(result.older).toEqual([])
  }
})

test("a woken session's new inbox question shows under Waiting on you while its block is stale", () => {
  const updated = NOW - 13 * 60 * 60 * 1000
  for (const text of ['Publish?', 'Choose a date?']) for (const offset of [-1, 0, 1]) {
    const projects = parseProgress(file('- [?] Publish?').replace(new Date(NOW).toISOString(), new Date(updated).toISOString()))
    const pending = [{ id: 'a1b2c3d4', agent: 'codex', project: 'demo', text, isQuestion: true, at: updated + offset }]
    const ledger = observeQuestions(emptyQuestions(), projects, null, [], NOW, true, 'fixture', undefined, pending).ledger
    const result = buildView(projects, [], null, NOW, 0, {}, STRINGS.en, [], {}, ledger, undefined, pending)
    expect(result.waiting.map(item => item.text)).toEqual(offset > 0 ? [text] : [])
    expect(result.overview.waiting).toBe(offset > 0 ? 1 : 0)
    const shelf = result.stopped.flatMap(row => row.questions ?? [])
    expect(shelf.map(item => item.text)).toEqual(offset > 0 && text === 'Publish?' ? [] : ['Publish?'])
    expect(shelf.some(item => result.waiting.some(live => live.questionId === item.questionId))).toBe(false)
    expect(result.older.map(item => item.text)).toEqual(offset <= 0 && text === 'Choose a date?' ? [text, 'Publish?'] : offset > 0 && text === 'Publish?' ? [] : ['Publish?'])
  }
})

test('a reworded question of a stopped session stays reviewable under Older', () => {
  for (const state of ['ended', 'done', 'waiting']) for (const replacement of ['- [?] Choose a date?', '- [ ] Finish']) {
    const text = file('- [?] Publish?').replace('state=waiting', `state=${state}`).replace(new Date(NOW).toISOString(), new Date(NOW - 13 * 60 * 60 * 1000).toISOString())
    const ledger = observe(emptyQuestions(), text).ledger
    const changed = text.replace('- [?] Publish?', replacement)
    const next = observe(ledger, changed).ledger
    const result = view(next, changed)
    expect(result.waiting).toEqual([])
    expect(result.reminder).toEqual([])
    expect(result.older.map(item => item.text)).toEqual(replacement.includes('[?]') ? ['Publish?', 'Choose a date?'] : ['Publish?'])
    expect(result.older[0]?.questionId).toBe(ledger.records[0]!.id)
    expect(result.older[0]?.canHide).toBe(false)
    expect([...result.stopped, ...result.recent].flatMap(row => row.questions ?? []).map(item => item.text)).toEqual(replacement.includes('[?]') ? ['Choose a date?'] : [])
  }
})

test("a done task's question stays on the Stopped shelf after it leaves Recent", () => {
  const text = Array.from({ length: 4 }, (_, i) => file(`- [?] Deploy ${i}?`, 'demo', `a1b2c3d${i}`).replace('state=waiting', 'state=done').replace('### Ship', `### Ship ${i}`).replace(new Date(NOW).toISOString(), new Date(NOW - i * 1000).toISOString())).join('\n')
  const projects = parseProgress(text)
  const ledger = observeQuestions(emptyQuestions(), projects, null, [], NOW, true).ledger
  for (const at of [NOW, NOW + 86400000]) {
    const result = buildView(projects, [], null, at, 0, {}, STRINGS.en, [], {}, ledger)
    expect(result.recent.length).toBe(at === NOW ? 3 : 0)
    expect(result.stopped.length).toBe(at === NOW ? 1 : 4)
    expect(result.stopped[0]?.title).toBe(at === NOW ? 'Ship 3' : 'Ship 0')
    const questions = [...result.recent.flatMap(row => row.questions ?? []), ...result.stopped.flatMap(row => row.questions ?? [])]
    expect(questions.map(item => item.questionId).sort()).toEqual(ledger.records.map(record => record.id).sort())
    expect(result.stopped.every(row => row.archive !== null)).toBe(true)
    expect(result.waiting).toEqual([])
    expect(result.older.map(item => item.questionId).sort()).toEqual(ledger.records.map(record => record.id).sort())
    expect(result.stoppedAsking).toBe(4)
  }
})

test('a stopped task whose question was resolved can still be archived', () => {
  const text = file('- [?] Publish?').replace('state=waiting', 'state=ended')
  const projects = parseProgress(text)
  const initial = observeQuestions(emptyQuestions(), projects, null, [], NOW, true).ledger
  const resolved = resolveQuestion(initial, initial.records[0]!.id, NOW)
  const receipt = captureJson(resolved.records[0]!, 'resolved')
  const restored = withCaptures(initial, [parseCapture(receipt, sha256(receipt))!])
  const ref = { project: 'demo', title: 'Ship', session: 'a1b2c3d4', line: 2 }
  expect(archiveQuestionsKept(projects, ref, restored)).toBe(true)
  expect(archiveQuestionsKept(parseProgress(text.replace('Publish?', 'Another ask?')), ref, restored)).toBe(false)
  expect(view(restored, text).stopped[0]?.questions).toEqual([])
})

// #921 R2: a capture still queued for the background flush counts as held —
// the view passes the pending captures to copiesToKeep and withCaptures, so
// no copy is queued twice and a record dropped from the ledger while its
// capture is pending still appears.
test('a pending capture counts as held: no copy is queued for it, and its record survives a dropped ledger', () => {
  const text = file('- [?] Publish?')
  const current = observe(emptyQuestions(), text).ledger
  const record = current.records[0]!
  const receipt = captureJson(record, 'unresolved')
  const pending = parseCapture(receipt, sha256(receipt))!
  expect(copiesToKeep(current, current, [])).toHaveLength(1)
  expect(copiesToKeep(current, current, [pending])).toEqual([])
  const dropped = { ...emptyQuestions(), next: current.next, records: [] }
  expect(withCaptures(dropped, [pending]).records.map(one => one.id)).toEqual([record.id])
})

test('a resolution does not hide the same words in a later task of that session', () => {
  const stopped = file('- [?] Push to main, OK?').replace('state=waiting', 'state=ended')
  const first = observe(emptyQuestions(), stopped).ledger
  const resolved = resolveQuestion(first, first.records[0]!.id, NOW)
  const later = file('- [?] Push to main, OK?').replace('### Ship', '### Ship again')
  const next = observe(resolved, later).ledger
  for (const s of Object.values(STRINGS)) {
    const result = buildView(parseProgress(later), [], null, NOW, 0, {}, s, [], {}, next)
    expect(result.waiting.map(item => item.text)).toEqual(['Push to main, OK?'])
    expect(result.overview.waiting).toBe(1)
    expect(result.focus?.type).toBe('ask')
    expect(result.waiting[0]?.questionId).not.toBe(first.records[0]!.id)
  }
})

test('a retired resolution survives stale ledger replay without hiding a renewed question', () => {
  const text = file('- [?] Publish?')
  const first = observe(emptyQuestions(), text).ledger
  const id = first.records[0]!.id
  const resolved = resolveQuestion(first, id, NOW)
  expect(resolvedQuestionsToRetire(resolved, parseProgress(text), null, [])).toEqual([])
  expect(resolvedQuestionsToRetire(resolved, [], null, [])).toEqual([])
  for (const changed of [text.replace('[?]', '[x]'), text.replace('- [?] Publish?', '')]) {
    expect(resolvedQuestionsToRetire(resolved, parseProgress(changed), null, [])).toEqual([id])
  }
  const proofs = { retired: [sha256(id)], consumed: [] }
  const next = observeQuestions(resolved, parseProgress(text), null, [], NOW + 1000, true, 'renewed', proofs).ledger
  const result = buildView(parseProgress(text), [], null, NOW + 1000, 0, {}, STRINGS.en, [], {}, next, proofs)
  expect(result.overview.waiting).toBe(1)
  expect(result.waiting[0]?.questionId).not.toBe(id)
})

test('a done task with a resolved or hidden question stays available to archive after a day', () => {
  const text = file('- [?] Publish?').replace('state=waiting', 'state=done')
  const projects = parseProgress(text)
  const initial = observe(emptyQuestions(), text).ledger
  const id = initial.records[0]!.id
  for (const isResolved of [false, true]) for (const s of Object.values(STRINGS)) {
    const ledger = isResolved ? resolveQuestion(initial, id, NOW) : initial
    const result = buildView(projects, [], null, NOW + 86400000, 0, {}, s, isResolved ? [] : [id], {}, ledger)
    expect(result.recent).toEqual([])
    expect(result.stopped.length).toBe(1)
    expect(result.stopped[0]?.questions).toEqual([])
    expect(result.stopped[0]?.archive?.title).toBe('Ship')
  }
})

test('a stopped question marked answered stays out of its task in the view', () => {
  const text = file('- [?] Publish?').replace('state=waiting', 'state=ended')
  const initial = observe(emptyQuestions(), text).ledger
  const result = view(initial, text, [initial.records[0]!.id])
  expect(result.stopped[0]?.questions).toEqual([])
  expect(result.stopped[0]?.question).toBe(null)
  expect(result.waiting).toEqual([])
})

test("archive still works after a resolved question's block is rewritten", () => {
  const text = file('- [?] Publish?').replace('state=waiting', 'state=ended')
  const projects = parseProgress(text)
  const initial = observeQuestions(emptyQuestions(), projects, null, [], NOW, true).ledger
  const resolved = resolveQuestion(initial, initial.records[0]!.id, NOW)
  const rewritten = text.replace(new Date(NOW).toISOString(), new Date(NOW + 60_000).toISOString())
  const ref = { project: 'demo', title: 'Ship', session: 'a1b2c3d4', line: 2 }
  expect(archiveQuestionsKept(parseProgress(rewritten), ref, resolved)).toBe(true)
  expect(archiveQuestionsKept(parseProgress(rewritten), ref, initial)).toBe(false)
  expect(archiveQuestionsKept(parseProgress(rewritten.replace('Publish?', 'Another ask?')), ref, resolved)).toBe(false)
  expect(archiveQuestionsKept(parseProgress(rewritten.replaceAll('a1b2c3d4', '11223344')), { ...ref, session: '11223344' }, resolved)).toBe(false)
})

test('a stopped question marked answered can be shown again', () => {
  for (const state of ['ended', 'done']) {
    const text = file('- [?] Publish?').replace('state=waiting', `state=${state}`)
    const ledger = observe(emptyQuestions(), text).ledger
    const id = ledger.records[0]!.id
    const hidden = view(ledger, text, [id])
    expect(hidden.hidden.map(item => item.hideKey)).toEqual([id])
    expect([...hidden.stopped, ...hidden.recent].flatMap(row => row.questions ?? [])).toEqual([])
    const restored = view(ledger, text)
    expect(restored.hidden).toEqual([])
    expect([...restored.stopped, ...restored.recent].flatMap(row => row.questions ?? []).map(item => item.hideKey)).toEqual([id])
  }
})

test('an older resolution of the same words does not let a renewed question be archived', () => {
  const token = `<!-- question=${'a'.repeat(64)}:1 -->`
  const text = file(`- [?] Publish?\n${token}`).replace('state=waiting', 'state=ended')
  const initial = observe(emptyQuestions(), text).ledger
  const resolved = resolveQuestion(initial, initial.records[0]!.id, NOW)
  const ref = { project: 'demo', title: 'Ship', session: 'a1b2c3d4', line: 2 }
  const renewed = text.replace(':1 -->', ':2 -->')
  expect(archiveQuestionsKept(parseProgress(renewed), ref, resolved)).toBe(false)
  const renewedLedger = observe(resolved, renewed).ledger
  const rewritten = renewed.replace(new Date(NOW).toISOString(), new Date(NOW + 1000).toISOString())
  expect(archiveQuestionsKept(parseProgress(rewritten), ref, renewedLedger)).toBe(false)
  expect(archiveQuestionsKept(parseProgress(renewed), ref, renewedLedger)).toBe(true)
  const twins = file('- [?] Publish?\n- [?] Publish?').replace('state=waiting', 'state=ended')
  const twinLedger = observe(emptyQuestions(), twins).ledger
  const oneResolved = resolveQuestion(twinLedger, twinLedger.records[0]!.id, NOW)
  const changedTwins = twins.replace(new Date(NOW).toISOString(), new Date(NOW + 1000).toISOString())
  expect(archiveQuestionsKept(parseProgress(changedTwins), ref, oneResolved)).toBe(false)
  const bothResolved = resolveQuestion(oneResolved, twinLedger.records[1]!.id, NOW)
  expect(archiveQuestionsKept(parseProgress(changedTwins), ref, bothResolved)).toBe(true)
})

test('a question from an ended session is not counted in Waiting on you', () => {
  const text = file('- [?] Publish?').replace('state=waiting', 'state=ended')
  const result = view(observe(emptyQuestions(), text).ledger, text)
  expect(result.waiting).toEqual([])
  expect(result.overview.waiting).toBe(0)
  expect(result.focus).toBe(null)
  expect(result.stopped[0]?.question).toBe('Publish?')
})

test('a question of a working session still counts', () => {
  for (const state of ['working', 'waiting']) {
    const text = file('- [?] Publish?').replace('state=waiting', `state=${state}`)
    const result = view(observe(emptyQuestions(), text).ledger, text)
    expect(result.overview.waiting).toBe(1)
    expect(result.waiting[0]?.text).toBe('Publish?')
    expect(result.focus?.type).toBe('ask')
  }
})

test("a resolved question does not come back when its session wakes up, and a new question still counts", () => {
  for (const producer of ['', `<!-- question=${'a'.repeat(64)}:1 -->\n`]) {
    const stopped = file(`- [?] Publish?\n${producer}`).replace('state=waiting', 'state=ended')
    const first = observe(emptyQuestions(), stopped).ledger
    const id = first.records[0]!.id
    const resolved = resolveQuestion(first, id, NOW)
    const capture = captureJson(resolved.records[0]!, 'resolved')
    const restored = withCaptures(first, [parseCapture(capture, sha256(capture))!])
    const awake = stopped.replace('state=ended', 'state=working')
    expect(view(observe(restored, awake).ledger, awake).waiting).toEqual([])
    const changed = awake.replace('Publish?', 'Choose a date?')
    expect(view(observe(restored, changed).ledger, changed).overview.waiting).toBe(1)
    if (producer !== '') {
      const renewed = awake.replace(':1 -->', ':2 -->')
      expect(view(observe(restored, renewed).ledger, renewed).overview.waiting).toBe(1)
    }
    expect(restored.records.find(record => record.id === id)?.source).toEqual(first.records[0]?.source)
    expect(first.records[0]?.isUnresolved).toBe(true)
  }
})

test('resolving one of two identical stopped questions leaves the other identity open', () => {
  const text = file('- [?] Publish?\n- [?] Publish?').replace('state=waiting', 'state=ended')
  const initial = observe(emptyQuestions(), text).ledger
  const resolved = resolveQuestion(initial, initial.records[0]!.id, NOW)
  const next = observe(resolved, text).ledger
  expect(view(next, text).waiting).toEqual([])
  expect(view(next, text).stopped[0]?.questions?.map(item => item.hideKey)).toEqual([initial.records[1]!.id])
})

test('a retained question from a replaced stopped session stays out of Waiting on you', () => {
  const stopped = file('- [?] Publish?').replace('state=waiting', 'state=ended')
  const ledger = observe(emptyQuestions(), stopped).ledger
  const replacement = stopped.replaceAll('a1b2c3d4', '11223344').replace('- [?] Publish?', '- [ ] Finish')
  const result = view(observe(ledger, replacement).ledger, replacement)
  expect(result.waiting).toEqual([])
  expect(result.overview.waiting).toBe(0)
  expect(result.older?.map(item => item.text)).toEqual(['Publish?'])
})

test('stopped and done questions bypass aging, due dates, focus and notifications in every language', () => {
  for (const s of Object.values(STRINGS)) for (const state of ['working', 'waiting', 'ended', 'done']) for (const gap of [13 * 60 * 60 * 1000, 8 * 86400000]) for (const isDue of [true, false]) {
    const text = file('- [?] Publish?\n- [ ] Finish').replace('state=waiting', `state=${state}`).replace(new Date(NOW).toISOString(), new Date(NOW - gap).toISOString()).replace('### Ship', isDue ? '### Ship\n> due 2026-10-17' : '### Ship')
    const projects = parseProgress(text)
    const ledger = observeQuestions(emptyQuestions(), projects, null, [], NOW - 8 * 86400000, true).ledger
    const result = buildView(projects, [], null, NOW, 0, {}, s, [], {}, ledger)
    expect(result.waiting).toEqual([])
    expect(result.reminder).toEqual([])
    expect(result.older.map(item => item.questionId)).toEqual([ledger.records[0]!.id])
    expect(result.stoppedAsking).toBe(1)
    expect(result.overview.waiting).toBe(0)
    expect(result.focus).toBe(null)
    expect(remindersOf(result, {}, NOW, '2026-10-16', s)).toEqual([])
    if (state === 'done' && gap < 86400000) expect(result.recent[0]?.questions?.[0]?.text).toBe('Publish?')
    else expect(result.stopped[0]?.questions?.[0]?.text).toBe('Publish?')
  }
})

test('a new raw producer revision renews a resolved stopped question and survives inbox consumption', () => {
  const text = file('- [?] Publish?').replace('state=waiting', 'state=ended')
  const pending = (revision: string) => [{ id: 'a1b2c3d4', agent: 'codex', project: 'demo', text: 'Publish?', isQuestion: true, at: NOW, sourceRevisions: [revision.repeat(64)] }]
  const first = observeQuestions(emptyQuestions(), parseProgress(text), null, [], NOW, true, 'first', undefined, pending('a')).ledger
  const resolved = resolveQuestion(first, first.records[0]!.id, NOW)
  const projects = parseProgress(text.replace('state=ended', 'state=working'))
  const next = observeQuestions(resolved, projects, null, [], NOW, true, 'second', undefined, pending('b')).ledger
  const renewed = buildView(projects, [], null, NOW, 0, {}, STRINGS.en, [], {}, next, undefined, pending('b'))
  expect(renewed.overview.waiting).toBe(1)
  expect(renewed.waiting[0]?.questionId === first.records[0]?.id).toBe(false)
  const consumed = observeQuestions(next, projects, null, [], NOW, true, 'third').ledger
  expect(buildView(projects, [], null, NOW, 0, {}, STRINGS.en, [], {}, consumed).overview.waiting).toBe(1)
})

const inboxSession = 'inbox-question-session'
const inboxTurn = (at = NOW, event: AgentTurn['event'] = 'turn'): AgentTurn => ({
  id: blockId('codex', inboxSession), session: inboxSession, agent: 'codex', project: 'demo',
  cwd: '/demo', event, at, prompt: '', answer: 'Use staging?', transcript: '',
})
const inboxQuestion = () => peekInbox([{
  name: `codex-turn-${NOW}-1.json`,
  body: JSON.stringify({ session_id: inboxSession, cwd: '/demo', last_assistant_message: 'Use staging?' }),
  at: NOW,
}])

test('an inbox question is resolved by the next turn of the same session', () => {
  const pending = inboxQuestion()
  const initial = observeQuestions(emptyQuestions(), [], null, [], NOW, true, 'first', undefined, pending).ledger
  expect(initial.records.map(row => row.source?.kind)).toEqual(['inbox'])
  const next = { ...inboxTurn(NOW + 1000), answer: 'Using staging.' }
  const resolved = observeQuestions(initial, [], null, [], NOW + 2000, true, 'second', undefined, pending, [next]).ledger
  expect(resolved.records.map(row => [row.isUnresolved, row.isWaiting, row.isPresent])).toEqual([[false, false, false]])
  expect(initial.records[0]?.isUnresolved).toBe(true)
  const replay = observeQuestions(resolved, [], null, [], NOW + 3000, true, 'replay', undefined, pending).ledger
  expect(replay.records).toEqual(resolved.records)
})

test("an inbox question is not resolved by the person's prompt to that session", () => {
  const pending = inboxQuestion()
  const initial = observeQuestions(emptyQuestions(), [], null, [], NOW, true, 'first', undefined, pending).ledger
  const prompt = inboxTurn(NOW + 1000, 'prompt')
  const mirror = { ...emptyMirror(prompt.id, 'demo', NOW, '/demo', 'codex'), resume: inboxSession, turnOrder: NOW * 2 }
  const asked = markAsked(applyTaskCreate(mirror, { subject: 'Deploy' }, '1', NOW), 'Use staging?')
  const replied = answerAgentPrompt(asked, prompt, NOW + 2000)
  expect(replied?.replied).toBe(NOW + 1000)
  expect(replied?.tasks).toEqual(asked.tasks)
  const afterPrompt = observeQuestions(initial, [], null, [], NOW + 2000, true, 'prompt', undefined, [], [prompt]).ledger
  expect(afterPrompt.records.map(row => [row.id, row.isUnresolved])).toEqual([[initial.records[0]?.id, true]])
})

test("an end, a cleanup or another session's turn does not resolve an inbox question", () => {
  const pending = inboxQuestion()
  const initial = observeQuestions(emptyQuestions(), [], null, [], NOW, true, 'first', undefined, pending).ledger
  for (const turns of [[], [inboxTurn(NOW + 1000, 'end')], [inboxTurn()], [{ ...inboxTurn(NOW + 1000), id: 'ffffffff', session: 'other' }], [{ ...inboxTurn(NOW + 1000), agent: 'cursor' }], [{ ...inboxTurn(NOW + 1000), answer: '' }]]) {
    const next = observeQuestions(initial, [], null, [], NOW + 2000, true, 'unchanged', undefined, [], turns).ledger
    expect(next.records).toEqual(initial.records)
  }
})

test('a duplicate delivery of the asking turn leaves the question open', () => {
  for (const agent of ['grok', 'opencode']) {
    const body = JSON.stringify({ session_id: inboxSession, cwd: '/demo', last_assistant_message: 'Use staging?' })
    const first = { name: `${agent}-turn-${NOW}-1.json`, body, at: NOW }
    const duplicate = { name: `${agent}-turn-${NOW + 1000}-2.json`, body: agent === 'grok' ? JSON.stringify({ session_id: inboxSession, cwd: '/demo', lastAssistantMessage: 'Use staging?' }) : body, at: NOW + 1000 }
    const initial = observeQuestions(emptyQuestions(), [], null, [], NOW, false, 'first', undefined, peekInbox([first])).ledger
    const captured = observeQuestions(initial, [], null, [], NOW + 1000, false, 'duplicate', undefined, peekInbox([first, duplicate])).ledger
    const delivery = { ...inboxTurn(NOW + 1000), agent, id: blockId(agent, inboxSession) }
    const next = observeQuestions(captured, [], null, [], NOW + 2000, true, 'settle', undefined, [], [delivery]).ledger
    expect(next.records.map(row => [row.id, row.isUnresolved])).toEqual(initial.records.map(row => [row.id, true]))
    expect(JSON.parse(next.records[0]!.source!.data).sourceAt).toBe(NOW + 1000)
    const answered = observeQuestions(next, [], null, [], NOW + 3000, true, 'answer', undefined, [], [{ ...delivery, at: NOW + 2000, answer: 'Using staging.' }]).ledger
    expect(answered.records.map(row => row.isUnresolved)).toEqual([false])
  }
})

test("a question asked without a working folder is settled by the same session's next turn", () => {
  const pending = peekInbox([{
    name: `codex-turn-${NOW}-1.json`,
    body: JSON.stringify({ session_id: inboxSession, last_assistant_message: 'Use staging?' }),
    at: NOW,
  }])
  const initial = observeQuestions(emptyQuestions(), [], null, [], NOW, true, 'first', undefined, pending).ledger
  expect(initial.records[0]?.source?.project).toBe('')
  for (const project of [STRINGS.en.uncategorized, 'other']) {
    const next = { ...inboxTurn(NOW + 1000), project, answer: 'Using staging.' }
    const resolved = observeQuestions(initial, [], null, [], NOW, true, 'answer', undefined, pending, [next]).ledger
    expect(resolved.records.map(row => row.isUnresolved)).toEqual([false])
  }
  const moved = observeQuestions(emptyQuestions(), [], null, [], NOW, true, 'first', undefined, inboxQuestion()).ledger
  const resolved = observeQuestions(moved, [], null, [], NOW, true, 'answer', undefined, [], [{ ...inboxTurn(NOW + 1000), project: 'other' }]).ledger
  expect(resolved.records.map(row => row.isUnresolved)).toEqual([false])
})

test('an explicit same-word producer renewal resurfaces only its own question without an intermediate observation', () => {
  let mirror = emptyMirror('a1b2c3d4-native', 'demo', NOW)
  mirror = applyTaskCreate(mirror, { subject: 'Ship', metadata: { waiting: 'you', why: 'Ready to publish?' } }, '1', NOW)
  mirror = applyTaskCreate(mirror, { subject: 'Docs', metadata: { waiting: 'you', why: 'Keep this example?' } }, '2', NOW)
  const text = `## demo\n${renderAutoBlock(mirror).join('\n')}\n`
  const initial = observe(emptyQuestions(), text)
  const keys = view(initial.ledger, text).waiting.map(item => item.hideKey)
  expect(view(initial.ledger, text, keys).waiting).toEqual([])
  for (const renewed of [applyTaskUpdate(mirror, { taskId: '1', metadata: { waiting: 'you' } }, NOW), markAsked(mirror, 'Ready to publish?')]) {
    const rendered = `## demo\n${renderAutoBlock(renewed).join('\n')}\n`
    const ledger = observe(initial.ledger, rendered, keys).ledger
    expect(view(ledger, rendered, keys).waiting.map(item => item.text)).toEqual(['Ship'])
    expect(view(ledger, rendered, keys).hidden.map(item => item.text)).toEqual(['Docs'])
    const own = buildView(parseProgress(rendered), [], renewed, NOW, 0, {}, STRINGS.en, keys, {}, ledger)
    expect(own.waiting.map(item => item.text)).toEqual(['Ship'])
    expect(own.hidden.map(item => item.text)).toEqual(['Docs'])
    const reread = fromTaskList(renewed, renewed.tasks.map(task => ({ id: task.id, subject: task.subject, status: task.status, blockedBy: [] })), NOW)
    expect(renderAutoBlock(reread)).toEqual(renderAutoBlock(renewed))
  }
  const unrelated = applyTaskUpdate(mirror, { taskId: '1', activeForm: 'Publishing' }, NOW + 1000)
  const heartbeat = `## demo\n${renderAutoBlock(unrelated).join('\n')}\n`
  expect(view(observe(initial.ledger, heartbeat, keys).ledger, heartbeat, keys).waiting).toEqual([])
  const deleted = applyTaskUpdate(mirror, { taskId: '1', status: 'deleted' }, NOW)
  const recreated = applyTaskCreate(deleted, { subject: 'Ship', metadata: { waiting: 'you', why: 'Ready to publish?' } }, '1', NOW)
  const replacement = `## demo\n${renderAutoBlock(recreated).join('\n')}\n`
  expect(view(observe(initial.ledger, replacement, keys).ledger, replacement, keys).waiting.map(item => item.text)).toEqual(['Ship'])
})

test('producer tokens survive equal-word question reordering and cannot inject hidden source comments', () => {
  let mirror = emptyMirror('a1b2c3d4-native', 'demo', NOW)
  for (const id of ['1', '2']) mirror = applyTaskCreate(mirror, { subject: 'Ship?', metadata: { waiting: 'you' } }, id, NOW)
  const rendered = `## demo\n${renderAutoBlock(mirror).join('\n')}\n`
  const initial = observe(emptyQuestions(), rendered)
  const [key = ''] = view(initial.ledger, rendered).waiting.map(item => item.hideKey)
  const reordered = `## demo\n${renderAutoBlock({ ...mirror, tasks: [...mirror.tasks].reverse() }).join('\n')}\n`
  const ledger = observe(initial.ledger, reordered, [key]).ledger
  expect(view(ledger, reordered, [key]).hidden[0]?.hideKey).toBe(key)
  expect(view(ledger, reordered, [key]).waiting.length).toBe(1)
  const poisoned = applyTaskCreate(emptyMirror('a1b2c3d4-native', 'demo', NOW), { subject: 'Ship <!-- question=bad -->\n<!-- auto session=attacker -->', metadata: { waiting: 'you' } }, '1 -->\n<!-- /auto session=a1b2c3d4 -->', NOW)
  const block = renderAutoBlock(poisoned)
  expect(block.filter(line => /^<!-- question=[a-f0-9]{64}:1 -->$/.test(line)).length).toBe(1)
  expect(block.filter(line => line.startsWith('<!-- auto ')).length).toBe(1)
  const parsed = parseProgress(`## demo\n${block.join('\n')}\n`)[0]?.tasks[0]?.steps[0]
  expect(parsed?.questionToken).toBe(questionToken(poisoned.tasks[0]!))
  expect(parsed?.text.includes('<!--')).toBe(false)
  const token = questionToken(mirror.tasks[0]!)
  const hidden = `## demo\n<!-- auto session=a1b2c3d4 -->\n### Ship\n- [?] Visible?\n\`\`\`\n<!-- question=${token} -->\n\`\`\`\n<!--\n<!-- question=${token} -->\n-->\n<!-- /auto session=a1b2c3d4 -->\n`
  expect(parseProgress(hidden)[0]?.tasks[0]?.steps[0]?.questionToken).toBeUndefined()
})

test('a hidden question keeps its durable identity across unrelated step movement and cosmetic whitespace after restart', () => {
  const first = file('- [x] Read\n- [?] Deploy to staging, OK?\n- [ ] Finish')
  const initial = observe(emptyQuestions(), first)
  const key = view(initial.ledger, first).waiting[0]?.hideKey ?? ''
  for (const steps of ['- [x] Inserted\n- [x] Read\n- [?] Deploy to staging, OK?\n- [ ] Finish', '- [ ] Finish\n- [?] Deploy  to\tstaging,  OK?']) {
    const changed = file(steps)
    const ledger = parseQuestions(questionsJson(observe(initial.ledger, changed, [key]).ledger)) ?? emptyQuestions()
    expect(view(ledger, changed, [key]).waiting).toEqual([])
    expect(view(ledger, changed, [key]).hidden[0]?.hideKey).toBe(key)
    expect(view(ledger, changed, [key]).overview.waiting).toBe(0)
    expect(ledger.records[0]?.firstObserved).toBe(NOW)
  }
})

test('equal-word questions retain separate identities and an ambiguous duplicate removal transfers no hide', () => {
  const twice = file('- [?] Merge it, OK?\n- [x] Tests\n- [?] Merge it, OK?')
  const initial = observe(emptyQuestions(), twice)
  const [first = '', second = ''] = view(initial.ledger, twice).waiting.map(item => item.hideKey)
  expect(first === second).toBe(false)
  expect(view(initial.ledger, twice, [first]).waiting.map(item => item.hideKey)).toEqual([second])
  const resolved = file('- [x] Merge it, OK?\n- [x] Tests\n- [?] Merge it, OK?')
  expect(view(observe(initial.ledger, resolved).ledger, resolved, [second]).waiting).toEqual([])
  const removed = file('- [x] Tests\n- [?] Merge it, OK?')
  const next = observe(initial.ledger, removed, [first, second])
  expect(view(next.ledger, removed, [first, second]).waiting.length).toBe(1)
  expect([first, second].includes(view(next.ledger, removed).waiting[0]?.hideKey ?? '')).toBe(false)
})

test('a substantively changed or observed renewed question starts a fresh generation without using heartbeat time', () => {
  const asked = file('- [?] Ship it, OK?')
  const initial = observe(emptyQuestions(), asked)
  const key = view(initial.ledger, asked).waiting[0]?.hideKey ?? ''
  const heartbeat = asked.replace(new Date(NOW).toISOString(), new Date(NOW + 1000).toISOString())
  expect(observe(initial.ledger, heartbeat, [key], NOW + 2000).ledger.records[0]?.firstObserved).toBe(NOW)
  const resolved = observe(initial.ledger, file('- [x] Ship it, OK?'), [key]).ledger
  const renewed = observe(resolved, asked, [key], NOW + 3000)
  expect(view(renewed.ledger, asked, [key]).waiting.length).toBe(1)
  expect(view(renewed.ledger, asked).waiting[0]?.hideKey === key).toBe(false)
  const changed = file('- [?] Ship to production, OK?')
  expect(view(observe(initial.ledger, changed, [key]).ledger, changed, [key]).waiting.length).toBe(1)
  const gone = observe(initial.ledger, file('- [x] Finish'), [key]).ledger
  expect(view(observe(gone, asked, [key]).ledger, asked, [key]).waiting.length).toBe(1)
})

test('legacy hide migration relocates a unique question but preserves unmappable and ambiguous records without reusing them', () => {
  const old = 'a1b2c3d4 2 Ship it, OK?'
  const text = file('- [?] Ship  it, OK?\n- [x] Tests')
  const initial = observe(emptyQuestions(), text, [old, 'a1b2c3d4 9 Gone?'])
  expect(view(initial.ledger, text, [old]).waiting).toEqual([])
  const id = view(initial.ledger, text, [old]).hidden[0]?.hideKey ?? ''
  expect(acknowledgementKeys(initial.ledger, id)).toEqual([id, old, migrationKey(old)])
  expect(initial.ledger.legacy['a1b2c3d4 9 Gone?']).toBe('')
  const ambiguous = observe(emptyQuestions(), file('- [?] Ship it, OK?\n- [x] Tests\n- [?] Ship it, OK?'), [old])
  expect(ambiguous.ledger.legacy[old]).toBe('')
  expect(view(ambiguous.ledger, file('- [?] Ship it, OK?\n- [x] Tests\n- [?] Ship it, OK?'), [old]).waiting.length).toBe(2)
  const duplicate = 'a1b2c3d4 1 Ship it, OK?'
  expect(observe(emptyQuestions(), file('- [?] Ship it, OK?\n- [?] Ship it, OK?'), [duplicate]).ledger.legacy[duplicate]).toBe('')
})

test('question identity is scoped across projects and sessions and a lost ledger cannot reuse a saved hide', () => {
  const first = file('- [?] Ship?')
  const initial = observe(emptyQuestions(), first)
  const key = view(initial.ledger, first).waiting[0]?.hideKey ?? ''
  for (const changed of [file('- [?] Ship?', 'other'), file('- [?] Ship?', 'demo', 'ffffffff')]) {
    expect(view(observe(initial.ledger, changed, [key]).ledger, changed, [key]).waiting.length).toBe(1)
  }
  const recovered = observe(emptyQuestions(), first, [key])
  expect(view(recovered.ledger, first, [key]).waiting.length).toBe(1)
  // A duplicated source scope provides no stable slot: both questions remain visible.
  const repeated = first + file('- [?] Ship?', 'demo').replace('### Ship', '### Another task')
  const ambiguous = observe(initial.ledger, repeated, [key]).ledger
  expect(view(ambiguous, repeated, [key]).waiting.map(item => item.hideKey)).toEqual(['', ''])
})

test('question ledger parsing refuses corrupt or future storage and observation retries retain existing identities', () => {
  expect(parseQuestions('{')).toBeNull()
  expect(parseQuestions('')).toBeNull()
  expect(parseQuestions('', true)).toEqual(emptyQuestions())
  expect(parseQuestions('{"version":2}')).toBeNull()
  const first = file('- [?] Ship?')
  const initial = observe(emptyQuestions(), first)
  const retry = observe(initial.ledger, first, [], NOW + 1000)
  expect(questionsJson(retry.ledger)).toBe(questionsJson(initial.ledger))
  const other = file('- [?] Publish?', 'other', 'ffffffff')
  const concurrent = observe(initial.ledger, first + other)
  const retried = observe(concurrent.ledger, first + other)
  expect(retried.ledger.records.map(row => row.id)).toEqual(concurrent.ledger.records.map(row => row.id))
  expect(concurrent.ledger.records[0]?.id).toBe(initial.ledger.records[0]?.id)
})

test('interleaved stale writers cannot reuse a hidden identity for another scope or a renewed incarnation', () => {
  const asked = file('- [?] Ship?')
  const first = observeQuestions(emptyQuestions(), parseProgress(asked), null, [], NOW, true, 'writer-a:1').ledger
  const old = observeQuestions(first, parseProgress(file('- [x] Ship?')), null, [], NOW + 1, true, 'writer-a:2').ledger
  // Both readers begin from the same resolved generation; B renews and hides before A writes.
  const b = observeQuestions(old, parseProgress(asked), null, [], NOW + 2, true, 'writer-b:1').ledger
  const bId = view(b, asked).waiting[0]?.hideKey ?? ''
  const staleA = observeQuestions(old, parseProgress(asked), null, [], NOW + 2, true, 'writer-a:3').ledger
  expect(view(staleA, asked, [bId]).waiting.length).toBe(1)
  const foreign = observeQuestions(old, parseProgress(file('- [?] Ship?', 'foreign')), null, [], NOW + 2, true, 'writer-a:3').ledger
  expect(view(foreign, file('- [?] Ship?', 'foreign'), [bId]).waiting.length).toBe(1)
  expect(staleA.records.at(-1)?.id === bId).toBe(false)
})

test('a torn question ledger is told apart from one in an unknown shape', () => {
  for (const text of ['\0', '{"records":[', '{"version":1}\0\0', 'not JSON']) expect(isTornLedger(text)).toBe(true)
  for (const text of ['', ' \n\t', '{}', '[]', 'null', 'true', '42', '"text"', '{"version":999}', JSON.stringify(emptyQuestions())]) expect(isTornLedger(text)).toBe(false)
})

test('a durable legacy migration marker prevents a stale ledger from transferring the historical hide', () => {
  const asked = file('- [?] Ship?')
  const raw = 'a1b2c3d4 1 Ship?'
  const first = observeQuestions(emptyQuestions(), parseProgress(asked), null, [raw], NOW, true, 'writer-a:1').ledger
  const saved = migratedAnswered([raw], first)
  expect(saved.includes(raw)).toBe(true)
  expect(saved.includes(migrationKey(raw))).toBe(true)
  const stale = observeQuestions(emptyQuestions(), parseProgress(asked), null, saved, NOW + 1, true, 'writer-b:1').ledger
  expect(view(stale, asked, saved).waiting.length).toBe(1)
  expect(stale.legacy[raw]).toBeUndefined()
  expect(migratedAnswered(saved, first)).toEqual(saved)
})

test('an unfinished block cannot establish question migration and a settled observation records unmappable marks once', () => {
  const complete = file('- [?] Ship?')
  expect(isQuestionSnapshot(complete)).toBe(true)
  expect(isQuestionSnapshot(complete.replace('<!-- /auto session=a1b2c3d4 -->', ''))).toBe(false)
  const raw = 'a1b2c3d4 3 Ship?'
  expect(observe(emptyQuestions(), complete, [raw], NOW, false).ledger.legacy).toEqual({})
  const settled = observe(emptyQuestions(), complete, [raw]).ledger
  expect(migratedAnswered([raw], settled).includes(migrationKey(raw))).toBe(true)
})

test('immutable retirement and legacy consumption survive stale active ledger and acknowledgement replay', () => {
  const asked = file('- [?] Ship?')
  const first = observeQuestions(emptyQuestions(), parseProgress(asked), null, [], NOW, true, 'a:1').ledger
  const id1 = view(first, asked).waiting[0]?.hideKey ?? ''
  const proofs = { retired: [sha256(id1)], consumed: [] as string[] }
  const renewed = observeQuestions(first, parseProgress(asked), null, [id1], NOW + 1, true, 'b:1', proofs).ledger
  const id2 = buildView(parseProgress(asked), [], null, NOW, 0, {}, STRINGS.en, [], {}, renewed, proofs).waiting[0]?.hideKey ?? ''
  // A restores its ACTIVE id1 snapshot after B renewed and acknowledged id2.
  const replayed = buildView(parseProgress(asked), [], null, NOW, 0, {}, STRINGS.en, [id1, id2], {}, first, proofs)
  expect(replayed.waiting.length).toBe(1)
  expect(replayed.waiting[0]?.hideKey === id1).toBe(false)
  const raw = 'a1b2c3d4 1 Ship?'
  const consumed = { retired: [], consumed: [sha256(raw)] }
  const lostMarker = observeQuestions(emptyQuestions(), parseProgress(asked), null, [raw], NOW, true, 'c:1', consumed)
  expect(lostMarker.marked).toEqual([])
  expect(lostMarker.ledger.legacy[raw]).toBeUndefined()
  expect(migratedAnswered([raw], { ...first, legacy: { [raw]: id1 } }, consumed.consumed)).toEqual([raw])
  expect(buildView(parseProgress(asked), [], null, NOW, 0, {}, STRINGS.en, [id1], {}, first, null).waiting.length).toBe(1)
})

test('question captures beyond the newest 16 are pruned once the ledger and a newer copy hold what they hold', () => {
  // Three answered and retired questions with a copy from when each was open and one from when
  // it was answered, and one open question whose block changed 20 times.
  const answered = [1, 2, 3].map(finished)
  const old = answered.flatMap((record, index) => [
    held(reopened(record), 'unresolved', 1 + index * 2),
    held(record, 'resolved', 2 + index * 2),
  ])
  const snapshots = Array.from({ length: 20 }, (_, version) => held(edited(9, version), 'unresolved', 100 + version))
  const ledger = ledgerOf(...answered, edited(9, 19))
  const retired = answered.map(record => sha256(record.id))
  // The ten oldest files go: the six of the answered questions and the four oldest snapshots.
  expect(new Set(prunableCaptures(ledger, [...old, ...snapshots], retired))).toEqual(named([...old, ...snapshots.slice(0, 4)]))
  // Without the retirement proofs the answered questions' copies stay, since nothing newer holds them.
  expect(new Set(prunableCaptures(ledger, [...old, ...snapshots], []))).toEqual(named(snapshots.slice(0, 4)))
})

test('the newest copy of an open question and the copy the ledger matches exactly are never pruned', () => {
  const snapshots = Array.from({ length: 20 }, (_, version) => held(edited(9, version), 'unresolved', 100 + version))
  // Keeping one file leaves the newest copy alone, and the 19 older ones are covered by it.
  expect(new Set(prunableCaptures(ledgerOf(edited(9, 19)), snapshots, [], 1))).toEqual(named(snapshots.slice(0, 19)))
  // A ledger that still holds the oldest version keeps that one copy, since the next poll would write it again.
  expect(new Set(prunableCaptures(ledgerOf(edited(9, 0)), snapshots, []))).toEqual(named(snapshots.slice(1, 4)))
})

test('a capture stays when it may be the only copy of an unresolved question or holds what the ledger lacks', () => {
  const open = Array.from({ length: 20 }, (_, n) => question(n + 1))
  const copies = open.map((record, index) => held(record, 'unresolved', 10 + index))
  // No ledger record: the files are the only copy, so none goes, however many there are.
  expect(prunableCaptures(ledgerOf(), copies, [])).toEqual([])
  // The ledger has them all, but each is the only copy of its question in the open state.
  expect(prunableCaptures(ledgerOf(...open), copies, [])).toEqual([])
  // An older copy that names a producer revision the ledger has not seen is not covered.
  const revised = held({ ...open[0]!, producerRevisions: ['a'.repeat(64)] }, 'unresolved', 1)
  expect(prunableCaptures(ledgerOf(...open), [revised, ...copies], [])).toEqual([])
  // A resolved receipt the ledger has not applied yet is kept as well.
  const receipt = held(finished(1), 'resolved', 2)
  expect(prunableCaptures(ledgerOf(...open), [receipt, ...copies], [])).toEqual([])
})

test('an answered question keeps its copies until its retirement proof exists', () => {
  const answered = finished(1)
  const fillers = Array.from({ length: 16 }, (_, n) => held(question(n + 10), 'unresolved', 100 + n))
  const copies = [held(reopened(answered), 'unresolved', 1), held(answered, 'resolved', 2)]
  const ledger = ledgerOf(answered, ...fillers.map(one => one.capture.record))
  expect(prunableCaptures(ledger, [...copies, ...fillers], [])).toEqual([])
  expect(new Set(prunableCaptures(ledger, [...copies, ...fillers], [sha256(answered.id)]))).toEqual(named(copies))
})

test('each capture that can go is named with the file that lets it go: its retirement proof, or the newest newer copy that holds what it holds', () => {
  const answered = finished(1)
  const old = [held(reopened(answered), 'unresolved', 1), held(answered, 'resolved', 2)]
  const snapshots = Array.from({ length: 20 }, (_, version) => held(edited(9, version), 'unresolved', 100 + version))
  // The newest file is a resolved copy of the open question, so it covers none of its open copies.
  const resolved = held(finished(9), 'resolved', 200)
  const covers = captureCovers(ledgerOf(answered, edited(9, 19)), [...old, ...snapshots, resolved], [sha256(answered.id)])
  const byHash = (one: { hash: string }, other: { hash: string }): number => one.hash.localeCompare(other.hash)
  expect([...covers].sort(byHash)).toEqual([
    ...old.map(one => ({ hash: one.hash, cover: null, retired: sha256(answered.id) })),
    ...snapshots.slice(0, 5).map(one => ({ hash: one.hash, cover: snapshots[19]!.hash, retired: null })),
  ].sort(byHash))
})

test('question proofs beyond the newest 16 go only when no ledger record, capture or acknowledgement refers to them', () => {
  const records = [finished(1), finished(2), question(3)]
  const ledger: QuestionLedger = { ...ledgerOf(...records), legacy: { 'a1b2c3d4 1 Old ask?': records[0]!.id } }
  // Twenty retirement proofs of questions no file holds any more, three of questions still in the ledger.
  const orphans = Array.from({ length: 20 }, (_, n) => proof('retired', `question:${'0'.repeat(63)}${n % 10}:${n + 50}`, 10 + n))
  const retained = records.map((record, index) => proof('retired', record.id, 1 + index))
  const stale = Array.from({ length: 20 }, (_, n) => proof('consumed', `gone ${n} Ask?`, 10 + n))
  const referred = [proof('consumed', 'a1b2c3d4 1 Old ask?', 1), proof('consumed', 'a1b2c3d4 2 Marked ask?', 2)]
  const doomed = prunableProofs(ledger, [], ['a1b2c3d4 2 Marked ask?'], [...orphans, ...retained, ...stale, ...referred])
  expect(new Set(doomed.map(one => `${one.kind}:${one.hash}`))).toEqual(new Set([...orphans.slice(0, 4), ...stale.slice(0, 4)].map(one => `${one.kind}:${one.hash}`)))
  // A capture of a question the ledger lost still refers to its retirement proof.
  const lost = held(question(77), 'unresolved', 5)
  const newest = Array.from({ length: 16 }, (_, n) => proof('retired', `question:${'1'.repeat(64)}:${n + 200}`, 10 + n))
  expect(prunableProofs(ledgerOf(), [lost.capture], [], [proof('retired', question(77).id, 1), ...newest])).toEqual([])
  // Sixteen or fewer of a kind always stay.
  expect(prunableProofs(ledger, [], [], orphans.slice(0, 16))).toEqual([])
})

test('the questions of a block are told from those of another session with the same title', () => {
  const record = question(1)
  const ref = { project: 'demo', title: 'Plan 1', line: 0, session: 'syn1' }
  expect(isAskedBy(record, ref)).toBe(true)
  expect(isAskedBy(record, { ...ref, session: 'syn2' })).toBe(false)
  expect(isAskedBy(record, { ...ref, title: 'Plan 2' })).toBe(false)
  expect(isAskedBy(record, { ...ref, project: 'other' })).toBe(false)
  // A hand-kept task has no session to tell apart, so only a hand-kept task's questions match it:
  // an agent block with the same project and title is not taken for it.
  const manual = { ...record, source: { ...record.source!, kind: 'manual' as const, session: '' } }
  expect(isAskedBy(manual, { ...ref, session: null })).toBe(true)
  expect(isAskedBy(record, { ...ref, session: null })).toBe(false)
  expect(isAskedBy(manual, ref)).toBe(false)
})

test('a copy that holds more than the ledger stays even when its question is answered and retired, and a plain copy goes', () => {
  const answered = finished(30)
  const fillers = Array.from({ length: 16 }, (_, n) => held(question(n + 40), 'unresolved', 100 + n))
  const ledger = ledgerOf(answered, ...fillers.map(one => one.capture.record))
  const retired = [sha256(answered.id)]
  // A producer revision the ledger has not seen: reading this copy back would add something, so it is the only record of it.
  const richer = held({ ...reopened(answered), producerRevisions: ['a'.repeat(64)] }, 'unresolved', 1)
  expect(prunableCaptures(ledger, [richer, ...fillers], retired)).toEqual([])
  // The same copy without the extra goes: the ledger holds all of it and the question is retired.
  const plain = held(reopened(answered), 'unresolved', 1)
  expect(prunableCaptures(ledger, [plain, ...fillers], retired)).toEqual([plain.hash])
})

test("an archived mark counts only while the question's block is gone", () => {
  const asking = file('- [?] Publish the plan, OK?')
  const record = observe(emptyQuestions(), asking).ledger.records[0]!
  const marked: QuestionLedger = { ...ledgerOf(), next: 2, records: [{ ...record, isArchived: true }] }
  // The block is still there, as when the archive stopped half way: the question is live.
  expect(observe(marked, asking).ledger.records[0]?.isArchived).toBeUndefined()
  expect(observe(marked, asking, [], NOW, false).ledger.records[0]?.isArchived).toBeUndefined()
  // The block is gone: the mark stays, and the question is kept as an older one.
  const gone = observe(marked, '## demo\n').ledger.records[0]
  expect(gone?.isArchived).toBe(true)
  expect(gone?.isUnresolved).toBe(true)
})

test('torn ledgers past the newest three go by the time in their names, and temporary copies of the ledger once a day old', () => {
  const path = '/home/me/.claude/progress.md'
  const ledger = 'progress-questions.json'
  const now = Date.parse('2026-10-16T12:00:00Z')
  const entries = [
    // Moved aside by the pane (session) and by the board script (process id); the names, not
    // the files' own times, say which is newest.
    { name: `${ledger}.torn-${now - 5_000}-synthetic-session`, mtimeMs: 1 },
    { name: `${ledger}.torn-${now - 1_000}-4242`, mtimeMs: 1 },
    { name: `${ledger}.torn-${now - 4_000}-4243`, mtimeMs: 9 },
    { name: `${ledger}.torn-${now - 2_000}-synthetic-session`, mtimeMs: 1 },
    { name: `${ledger}.torn-${now - 3_000}-synthetic-session`, mtimeMs: 1 },
    { name: `${ledger}.tmp-synthetic-session-1`, mtimeMs: now - LEDGER_TEMP_MS - 1 },
    { name: `${ledger}.tmp-synthetic-session-2`, mtimeMs: now - LEDGER_TEMP_MS + 1 },
    { name: `${ledger}.4242.mf3x9k.board-tmp`, mtimeMs: now - LEDGER_TEMP_MS - 1 },
    // Not the ledger's: another file's temporary copy and the ledger itself stay.
    { name: 'progress-answered.json.tmp-synthetic-session-3', mtimeMs: 1 },
    { name: 'progress.md.4242.mf3x9k.board-tmp', mtimeMs: 1 },
    { name: ledger, mtimeMs: 1 },
  ]
  const { torn, temps } = ledgerLeftovers(path, entries, now)
  expect(torn.sort()).toEqual([
    `${ledger}.torn-${now - 5_000}-synthetic-session`,
    `${ledger}.torn-${now - 4_000}-4243`,
  ])
  expect(temps.sort()).toEqual([
    `${ledger}.4242.mf3x9k.board-tmp`,
    `${ledger}.tmp-synthetic-session-1`,
  ])
})

test('the question files key lists the question files in name order, and is null while one was just written', () => {
  const path = '/home/me/.claude/progress.md'
  const now = Date.parse('2026-10-16T12:00:00Z')
  const hash = 'a'.repeat(64)
  const entries = [
    { name: 'progress-questions.json', size: 30, mtimeMs: 5 },
    { name: 'progress.md', size: 20, mtimeMs: 4 },
    { name: 'progress-answered.json', size: 10, mtimeMs: 3 },
    { name: `progress-questions-source-${hash}.json`, size: 40, mtimeMs: 2 },
    { name: `progress-questions-retired-${hash}.json`, size: 50, mtimeMs: 1 },
    // Not read by a question pass: another file family and leftovers of a ledger write.
    { name: 'progress-seen.json', size: 60, mtimeMs: now },
    { name: 'progress-questions.json.tmp-synthetic-session-1', size: 30, mtimeMs: now },
    { name: 'progress-archive-2026-10.md', size: 70, mtimeMs: now },
  ]
  expect(questionFilesKey(path, '/home/me/.claude/progress-answered.json', entries, now, 2_000)).toEqual([
    ['progress-answered.json', 10, 3],
    [`progress-questions-retired-${hash}.json`, 50, 1],
    [`progress-questions-source-${hash}.json`, 40, 2],
    ['progress-questions.json', 30, 5],
    ['progress.md', 20, 4],
  ])
  const fresh = entries.map(entry => (entry.name === 'progress-questions.json' ? { ...entry, mtimeMs: now - 1_999 } : entry))
  expect(questionFilesKey(path, '/home/me/.claude/progress-answered.json', fresh, now, 2_000)).toBeNull()
})

test('the question stats key stats the three files it reads and the folder time, and is null while one was just written or the folder does not stat', () => {
  const path = '/home/me/.claude/progress.md'
  const answered = '/home/me/.claude/progress-answered.json'
  const now = Date.parse('2026-10-16T12:00:00Z')
  const stats = {
    progress: { size: 20, mtimeMs: 4 },
    ledger: { size: 30, mtimeMs: 5 },
    answered: { size: 10, mtimeMs: 3 },
    dirMtimeMs: 6,
  }
  expect(questionStatsKey(path, answered, stats, now, 2_000)).toEqual([
    ['/home/me/.claude', 0, 6],
    ['progress-answered.json', 10, 3],
    ['progress-questions.json', 30, 5],
    ['progress.md', 20, 4],
  ])
  // A file that does not stat is left out, as the listing leaves it out; the key still moves
  // when it appears, and when the folder's time moves.
  expect(questionStatsKey(path, answered, { ...stats, ledger: null }, now, 2_000)).toEqual([
    ['/home/me/.claude', 0, 6],
    ['progress-answered.json', 10, 3],
    ['progress.md', 20, 4],
  ])
  expect(questionStatsKey(path, answered, { ...stats, dirMtimeMs: 7 }, now, 2_000)).not.toEqual(questionStatsKey(path, answered, stats, now, 2_000))
  // A folder that does not stat is null, as a failed listing is.
  expect(questionStatsKey(path, answered, { ...stats, dirMtimeMs: null }, now, 2_000)).toBeNull()
  // One of them younger than the poll is null, so a change that lands just before the poll is
  // passed again instead of read as unchanged.
  expect(questionStatsKey(path, answered, { ...stats, ledger: { size: 31, mtimeMs: now - 1_999 } }, now, 2_000)).toBeNull()
  expect(questionStatsKey(path, answered, { ...stats, dirMtimeMs: now - 1 }, now, 2_000)).toBeNull()
})

test('the own list\'s part of the idle question key moves with its questions, not with its times, turn state or background jobs', () => {
  let mirror = emptyMirror('a1b2c3d4-native', 'demo', NOW)
  mirror = applyTaskCreate(mirror, { subject: 'Ship', metadata: { waiting: 'you', why: 'Ready to publish?' } }, '1', NOW)
  mirror = applyTaskCreate(mirror, { subject: 'Docs' }, '2', NOW)
  const key = ownQuestionsKey(mirror)
  // What every hook of a running session changes, one at a time so a failure names the field.
  const churn: Array<Partial<typeof mirror>> = [{ updated: NOW + 60_000 }, { isTurnRunning: true }, { state: 'working' }, { backgroundJobs: 2 }, { backgroundJobIds: ['job-1', 'job-2'] }, { backgroundReleases: ['job-0'] }, { backgroundReleaseCount: 1 }]
  for (const change of churn) expect([change, ownQuestionsKey({ ...mirror, ...change })]).toEqual([change, key])
  // What a question pass reads: the steps' words and tasks, whether a step still waits, the
  // list's title and context, and whose list it is.
  const moved = [
    applyTaskUpdate(mirror, { taskId: '1', metadata: { why: 'Ready to publish today?' } }, NOW),
    markAnswered(mirror),
    applyTaskUpdate(mirror, { taskId: '2', subject: 'Docs again' }, NOW),
    applyTaskUpdate(mirror, { taskId: '2', status: 'completed' }, NOW),
    applyTaskUpdate(mirror, { taskId: '2', status: 'deleted' }, NOW),
    { ...mirror, title: 'Another title' },
    { ...mirror, context: 'Another context' },
    { ...mirror, project: 'other' },
    { ...mirror, sessionId: 'b1b2c3d4-native' },
    null,
  ]
  for (const [index, one] of moved.entries()) expect([index, ownQuestionsKey(one) === key]).toEqual([index, false])
})

test('question words collapse only whitespace runs and keep single spaces as they are', () => {
  expect(questionWords('Should we keep plan 12?')).toEqual('Should we keep plan 12?')
  expect(questionWords('  Should we keep plan 12?  ')).toEqual('Should we keep plan 12?')
  expect(questionWords('Should\twe\nkeep   plan 12?')).toEqual('Should we keep plan 12?')
  expect(questionWords('Should we keep plan 12?')).toEqual('Should we keep plan 12?')
  expect(questionWords('')).toEqual('')
})

test('continuation guard narrows QuestionAnswerEvidence and excludes end events or empty stops', () => {
  const baseTurn: AgentTurn = {
    agent: 'codex',
    event: 'turn',
    session: 'sess-1',
    id: 'block-1',
    cwd: '/work/demo',
    project: 'demo',
    prompt: '',
    answer: 'Here is the answer',
    transcript: '',
    at: NOW + 1000,
  }

  // Nonempty turn is continuation
  expect(isContinuationTurn(baseTurn)).toBe(true)

  // The person's prompt is provisional; it is not an agent report.
  expect(isContinuationTurn({ ...baseTurn, event: 'prompt', answer: '' })).toBe(false)

  // Turn without answer field (e.g. minimal QuestionAnswerEvidence) is continuation
  const evidence: QuestionAnswerEvidence = { agent: 'codex', id: 'block-1', session: 'sess-1', event: 'turn', at: NOW + 1000 }
  expect(isContinuationTurn(evidence)).toBe(true)

  // Empty turn stop (Cursor/Grok) is rejected
  expect(isContinuationTurn({ ...baseTurn, answer: '' })).toBe(false)
  expect(isContinuationTurn({ ...baseTurn, answer: '   \n  ' })).toBe(false)

  // End event is rejected
  expect(isContinuationTurn({ ...baseTurn, event: 'end' })).toBe(false)

  // Missing or non-finite at is rejected
  expect(isContinuationTurn({ ...baseTurn, at: undefined })).toBe(false)
  expect(isContinuationTurn({ ...baseTurn, at: NaN })).toBe(false)
})

const colorAsk = (at: number, name: string, session = inboxSession): PendingTurn => ({ agent: 'codex', project: 'demo', id: 'c0123456', session, isQuestion: true, text: 'Blue or green?', cwd: '/work/demo', at, sourceAt: at, sources: [`codex-turn-${at}-1.json`], sourceRevisions: [sha256(name)] } as unknown as PendingTurn)
const colorAnswer = (at: number, session = inboxSession): QuestionAnswerEvidence => ({ agent: 'codex', id: 'c0123456', session, event: 'turn', at })
type Pass = { asks?: readonly PendingTurn[]; answers?: readonly QuestionAnswerEvidence[] }
// Each entry is one pass and what is new in it. An answer once seen stays with every later pass, as the pane keeps it.
const openAfter = (passes: readonly Pass[]): number => {
  let ledger = emptyQuestions()
  const answers: QuestionAnswerEvidence[] = []
  for (const [index, pass] of passes.entries()) {
    answers.push(...(pass.answers ?? []))
    ledger = observeQuestions(ledger, [], null, [], NOW + 180_000 + index, false, `pass-${index}`, undefined, pass.asks ?? [], answers).ledger
  }
  return ledger.records.filter(record => record.isUnresolved).length
}

test('an answer from between two askings of the same words leaves the question open, whatever order the board hears of them in', () => {
  const first = colorAsk(NOW, 'first asking')
  const second = colorAsk(NOW + 120_000, 'second asking')
  const between: Pass = { answers: [colorAnswer(NOW + 60_000)] }
  const [one, two]: Pass[] = [{ asks: [first] }, { asks: [second] }]
  const orders: Pass[][] = [
    [one!, two!, between], [two!, one!, between], [one!, between, two!], [two!, between, one!], [between, one!, two!], [between, two!, one!],
    [{ asks: [first, second] }, between], [{ asks: [second, first] }, between], [{ asks: [first, second], ...between }], [{ asks: [second, first], ...between }],
  ]
  for (const passes of orders) {
    expect(openAfter([...passes, {}])).toBe(1)
    expect(openAfter([...passes, { answers: [colorAnswer(NOW + 150_000)] }, {}])).toBe(0)
  }
})

test('two reports of the same words read together keep the time of the newer one, whichever file came last', () => {
  const report = (asked: number, came: number) => ({ name: `codex-turn-${asked}-1.json`, body: JSON.stringify({ session_id: inboxSession, cwd: '/demo', last_assistant_message: 'Blue or green?' }), at: came })
  for (const files of [[report(NOW, NOW), report(NOW + 120_000, NOW + 120_000)], [report(NOW, NOW + 130_000), report(NOW + 120_000, NOW + 120_000)]]) {
    const asks = peekInbox(files)
    expect(asks.map(turn => turn.sourceAt)).toEqual([NOW + 120_000])
    const answer = (at: number): Pass => ({ asks, answers: [{ agent: 'codex', id: asks[0]!.id!, session: inboxSession, event: 'turn', at }] })
    expect(openAfter([answer(NOW + 60_000), {}])).toBe(1)
    expect(openAfter([{ asks }, answer(NOW + 150_000), {}])).toBe(0)
  }
})

test('a report without a time of its own does not count as an asking from when the board read it', () => {
  // The board reads both files at 10:04: the older one names no time, and the newer one was written at 10:02.
  const report = (name: string) => ({ name, body: JSON.stringify({ session_id: inboxSession, cwd: '/demo', last_assistant_message: 'Blue or green?' }), at: NOW + 240_000 })
  const asks = peekInbox([report('codex-turn-unknown.json'), report(`codex-turn-${NOW + 120_000}-1.json`)])
  expect(asks.map(turn => turn.sourceAt)).toEqual([NOW + 120_000])
  const answer: Pass = { asks, answers: [{ agent: 'codex', id: asks[0]!.id!, session: inboxSession, event: 'turn', at: NOW + 180_000 }] }
  expect(openAfter([answer, {}])).toBe(0)
  // The same two reports, each read in a pass of its own. An older board saved the first one without its session.
  const undated = { ...colorAsk(NOW + 240_000, 'no time in its name'), sources: ['codex-turn-unknown.json'] }
  for (const saved of [undated, { ...undated, session: undefined }, { ...undated, sources: undefined }]) {
    expect(openAfter([{ asks: [saved] }, { asks: [colorAsk(NOW + 120_000, 'dated')] }, { answers: [colorAnswer(NOW + 180_000)] }])).toBe(0)
  }
})

test('a last report without a time of its own keeps the time of its file', () => {
  const report = (name: string, came: number) => ({ name, body: JSON.stringify({ session_id: inboxSession, cwd: '/demo', last_assistant_message: 'Blue or green?' }), at: came })
  const asks = peekInbox([report(`codex-turn-${NOW + 120_000}-1.json`, NOW + 120_000), report('codex-turn-unknown.json', NOW + 240_000)])
  expect(asks.map(turn => turn.sourceAt)).toEqual([NOW + 240_000])
  const answer = (at: number): Pass => ({ asks, answers: [{ agent: 'codex', id: asks[0]!.id!, session: inboxSession, event: 'turn', at }] })
  expect(openAfter([answer(NOW + 180_000), {}])).toBe(1)
  expect(openAfter([answer(NOW + 300_000), {}])).toBe(0)
})

test('a question asked again shows the age of its newest asking, also when the older report came last', () => {
  const now = NOW + 180_000
  const report = (asked: number, came: number) => ({ name: `codex-turn-${asked}-1.json`, body: JSON.stringify({ session_id: inboxSession, cwd: '/demo', last_assistant_message: 'Blue or green?' }), at: came })
  // First asked six days ago, which alone would file it under Older, and again two minutes after NOW.
  const pending = peekInbox([report(NOW - 6 * 24 * 60 * 60 * 1000, NOW + 130_000), report(NOW + 120_000, NOW + 120_000)])
  const ledger = observeQuestions(emptyQuestions(), [], null, [], now, false, 'pass', undefined, pending).ledger
  const view = buildView([], [], null, now, 0, {}, STRINGS.en, [], {}, ledger, undefined, pending)
  expect(view.waiting.map(item => [item.text, item.when])).toEqual([['Blue or green?', '1 min ago']])
  expect(view.older).toEqual([])
})

test('the newest asking is read from the session that asked, and only when the last report has a time', () => {
  const between: Pass = { answers: [colorAnswer(NOW + 60_000)] }
  // Two sessions whose short ids are the same share the record (#2703): one's asking does not hold back the other's answer.
  expect(openAfter([{ asks: [colorAsk(NOW + 120_000, 'the other session', 'another-session')] }, { asks: [colorAsk(NOW, 'this session')] }, between])).toBe(0)
  // A report that names no session can be the other session's, so it holds nothing back either.
  const unnamed = { ...colorAsk(NOW + 120_000, 'no session'), session: undefined }
  expect(openAfter([{ asks: [unnamed] }, { asks: [colorAsk(NOW, 'this session')] }, between])).toBe(0)
  expect(openAfter([{ asks: [unnamed] }, { asks: [{ ...colorAsk(NOW, 'no session either'), session: undefined }] }, between])).toBe(0)
  // A last report without a time: nothing shows that the answer came after it.
  expect(openAfter([{ asks: [colorAsk(NOW, 'first asking')] }, { asks: [colorAsk(Number.NaN, 'second asking')] }, between])).toBe(1)
})

test('observed questions keep the choices of an options line across block and retained ledger, and an inbox turn offers none (#1277)', () => {
  const opts = ['Postgres', 'SQLite']
  const stepText = 'Which database should I use?'
  const blockWithOptions = [
    '## demo',
    `<!-- auto session=c0123456 agent=codex state=waiting updated=${new Date(NOW).toISOString()} dir=${encodeURIComponent('/work/demo')} -->`,
    '### Storage choice',
    `- [?] ${stepText}`,
    `<!-- options=${JSON.stringify(opts)} -->`,
    '<!-- /auto session=c0123456 -->',
  ].join('\n')
  const observed = observe(emptyQuestions(), blockWithOptions).ledger
  expect(JSON.parse(observed.records[0]!.source!.data).stepOptions).toBeDefined()
  const shown = view(observed, blockWithOptions)
  expect(shown.waiting[0]).toMatchObject({ kind: 'choose', options: opts })

  // When the block disappears before resolution, retained cards still offer the list choices.
  const retained = view(observed, '## demo\n')
  expect(retained.waiting[0]).toMatchObject({ kind: 'choose', options: opts })

  // Without waiting options, stepOptions stays absent from source.data.
  const plainObserved = observe(emptyQuestions(), file('- [?] Publish now?')).ledger
  expect(JSON.parse(plainObserved.records[0]!.source!.data).stepOptions).toBeUndefined()

  // An inbox turn ending on a question over a list carries no choices: nothing reads them out of the reply.
  const inbox = peekInbox([{
    name: `codex-turn-${NOW}-1.json`,
    body: JSON.stringify({
      session_id: inboxSession,
      cwd: '/work/demo',
      last_assistant_message: 'Done reading.\n\n- Postgres\n- SQLite\n\nWhich one should I use?',
    }),
    at: NOW,
  }])
  expect(inbox[0]).toMatchObject({ isQuestion: true, text: 'Which one should I use?' })
  expect(inbox[0]).not.toHaveProperty('options')
  const inboxObserved = observeQuestions(emptyQuestions(), [], null, [], NOW, true, 'inbox', undefined, inbox)
  expect(JSON.stringify(inboxObserved.ledger)).not.toContain('options')
  const fromInbox = buildView([], [], null, NOW, 0, {}, STRINGS.en, [], {}, inboxObserved.ledger, undefined, inbox)
  expect(fromInbox.waiting).toHaveLength(1)
  expect(fromInbox.waiting[0]).toMatchObject({ text: 'Which one should I use?', options: [] })
  expect(fromInbox.waiting[0]?.kind).not.toBe('choose')
  const keptInbox = buildView([], [], null, NOW, 0, {}, STRINGS.en, [], {}, inboxObserved.ledger)
  expect(keptInbox.waiting).toHaveLength(1)
  expect(keptInbox.waiting[0]).toMatchObject({ text: 'Which one should I use?', options: [] })
  const nextTurn = { ...inboxTurn(NOW + 1000), cwd: '/work/demo', answer: 'Using Postgres.' }
  const afterInboxAnswer = observeQuestions(inboxObserved.ledger, [], null, [], NOW + 2000, true, 'inbox-answered', undefined, inbox, [nextTurn]).ledger
  expect(afterInboxAnswer.records[0]?.isUnresolved).toBe(false)
  expect(buildView([], inbox, null, NOW + 2000, 0, {}, STRINGS.en, [], {}, afterInboxAnswer).waiting).toEqual([])

  // Duplicate waiting question text in one block preserves distinct choices per occurrence.
  const duplicateBlock = [
    '## demo',
    `<!-- auto session=d0123456 agent=codex state=waiting updated=${new Date(NOW).toISOString()} -->`,
    '### Two matching prompts',
    '- [?] Which one?',
    '<!-- options=["Alpha","Beta"] -->',
    '- [?] Which one?',
    '<!-- options=["Red","Blue"] -->',
    '<!-- /auto session=d0123456 -->',
  ].join('\n')
  const dupObserved = observe(emptyQuestions(), duplicateBlock).ledger
  const dupRetained = view(dupObserved, '## demo\n')
  expect(dupRetained.waiting.map(item => item.options)).toEqual([['Alpha', 'Beta'], ['Red', 'Blue']])
  expect(view(dupObserved, '## demo\n', [dupObserved.records[1]!.id]).waiting.map(item => item.options)).toEqual([['Alpha', 'Beta']])

  // With dir=, live duplicate questions preserve both distinct choice lists, while hiding the older keeps the newer.
  const duplicateDirBlock = [
    '## demo',
    `<!-- auto session=d0123456 agent=codex state=waiting updated=${new Date(NOW).toISOString()} dir=${encodeURIComponent('/work/demo')} -->`,
    '### Two matching prompts',
    '- [?] Which one?',
    '<!-- options=["Alpha","Beta"] -->',
    '- [?] Which one?',
    '<!-- options=["Red","Blue"] -->',
    '<!-- /auto session=d0123456 -->',
  ].join('\n')
  const dupDirObserved = observe(emptyQuestions(), duplicateDirBlock).ledger
  expect(view(dupDirObserved, duplicateDirBlock).waiting.map(item => item.options)).toEqual([['Alpha', 'Beta'], ['Red', 'Blue']])
  expect(view(dupDirObserved, duplicateDirBlock, [dupDirObserved.records[0]!.id]).waiting.map(item => item.options)).toEqual([['Red', 'Blue']])
})

// #2015: the token a board answer names, read from the ledger record's scope and producer, which never change once written,
// and the full session id its source names, in own or block form (a pass rewrites the source, and a peer's pass can turn one
// form into the other). Whether the question still waits is the mirror's to say, so no flag of the record is read.
const ME = '2be48af2-6193-5040-aacc-e0546d6784f1'
const OTHER = '2be48af2-ffff-4fff-8fff-ffffffffffff'
const SHORT_SCOPE = JSON.stringify(['demo', 'claude', '2be48af2'])
const FULL_SCOPE = JSON.stringify(['demo', 'claude', ME])
const asSession = (): ProgressMirror => emptyMirror(ME, 'demo', NOW, '/demo', 'claude')
const blockNaming = (resume: string | null): QuestionRecord['source'] => ({
  kind: 'block', project: 'demo', task: 'Plan 1', context: '', text: 'Synthetic question 1?', agent: 'claude', session: '2be48af2',
  data: JSON.stringify({ auto: { session: '2be48af2', agent: 'claude', state: 'waiting', updated: NOW, resume, dir: null, pr: null, ci: null }, steps: ['waiting'] }),
})
const ownNaming = (sessionId: string): QuestionRecord['source'] => ({ ...blockNaming(null)!, kind: 'own', data: JSON.stringify({ sessionId }) })
const tokenOf = (over: Partial<QuestionRecord>, id = 'synthetic-id'): string | null =>
  answeredToken(ledgerOf(question(1, { id, producer: 'synthetic-token', ...over })), id, asSession())

test("a record under this session's full-id scope gives its token whatever its source holds", () => {
  expect(tokenOf({ scope: FULL_SCOPE, source: undefined })).toBe('synthetic-token')
  expect(tokenOf({ scope: FULL_SCOPE, source: blockNaming(OTHER) })).toBe('synthetic-token')
  expect(tokenOf({ scope: FULL_SCOPE, source: { ...blockNaming(null)!, kind: 'manual', data: '{}' } })).toBe('synthetic-token')
  expect(tokenOf({ scope: FULL_SCOPE, isUnresolved: false, isArchived: true, isWaiting: false, isPresent: false })).toBe('synthetic-token')
})

test("a short-scope record whose source names this session's full id, in own or block form, gives its token", () => {
  expect(tokenOf({ scope: SHORT_SCOPE, source: blockNaming(ME) })).toBe('synthetic-token')
  expect(tokenOf({ scope: SHORT_SCOPE, source: ownNaming(ME) })).toBe('synthetic-token')
  expect(tokenOf({ scope: SHORT_SCOPE, source: { ...blockNaming(ME)!, kind: 'inbox' } })).toBeNull()
})

test('a record of another session whose id shares its first eight characters gives no token', () => {
  expect(tokenOf({ scope: SHORT_SCOPE, source: blockNaming(OTHER) })).toBeNull()
  expect(tokenOf({ scope: SHORT_SCOPE, source: ownNaming(OTHER) })).toBeNull()
  expect(tokenOf({ scope: JSON.stringify(['demo', 'claude', OTHER]), source: blockNaming(OTHER) })).toBeNull()
  expect(tokenOf({ scope: JSON.stringify(['demo', 'codex', ME]), source: blockNaming(ME) })).toBeNull()
})

test('a short-scope record whose source names no full id gives no token to a session that has one', () => {
  expect(tokenOf({ scope: SHORT_SCOPE, source: blockNaming(null) })).toBeNull()
  expect(tokenOf({ scope: SHORT_SCOPE, source: undefined })).toBeNull()
})

test('a record with no producer, or one the ledger does not hold, gives no token', () => {
  expect(tokenOf({ scope: FULL_SCOPE, producer: '' })).toBeNull()
  expect(tokenOf({ scope: FULL_SCOPE, producer: undefined })).toBeNull()
  expect(answeredToken(ledgerOf(question(1, { id: 'synthetic-id', scope: FULL_SCOPE, producer: 'synthetic-token' })), 'synthetic-other-id', asSession())).toBeNull()
})
