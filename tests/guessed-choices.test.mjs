import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

const loader = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(new URL('../hooks/', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return next(`${specifier}.ts`, context)
  return next(specifier, context)
} })
const { askOf, guessBinding } = await import('../hooks/ask.ts')
const { applyTaskCreate, applyTaskUpdate, applyTodoWrite, emptyMirror, fromTaskList, markAnswered, questionToken, stampGuessed } = await import('../hooks/mirror.ts')
const { answerTurns, applyDigest, applyLateDigest, clearAsked, lastQuestion, markAsked, parseDigest, withReplyQuestion } = await import('../hooks/digest.ts')
const { emptyQuestions, observeQuestions, resolveQuestion } = await import('../hooks/questions.ts')
const { parseProgress } = await import('../hooks/parse.ts')
const { buildView } = await import('../hooks/view.ts')
const { putCodexBlock } = await import('../hooks/codex.ts')
const { renderAutoBlock, stepWords } = await import('../hooks/blocks.ts')
const { splitStepText } = await import('../hooks/step-words.ts')
const { answersOf, boardItems, fingerprint } = await import('../hooks/board.ts')
const { serveAction, serveModel } = await import('../hooks/serve.ts')
const { isSameAskDrawn } = await import('../hooks/ask.ts')
const { ZH_TW } = await import('../hooks/i18n.ts')
const { EN } = await import('../hooks/strings-en.ts')
const { ZH_CN } = await import('../hooks/strings-zh-cn.ts')
loader.deregister()

const NOW = Date.parse('2026-11-29T08:00:00Z')
const asked = (mirror, id, subject, why) => applyTaskCreate(mirror, { subject, metadata: { waiting: 'you', ...(why === undefined ? {} : { why }) } }, id, NOW)

// The five renderings of one waiting step: the own pane from the mirror, the file row
// from the written block with a saved ledger and without one, the retained card from
// the ledger alone, and the inbox preview from a turn carrying the shown line. Each
// fixture here waits on one step only, so each view holds one waiting item.
const surfacesOf = (mirror, line) => {
  const block = `## demo\n${renderAutoBlock(mirror, ZH_TW).join('\n')}`
  const projects = parseProgress(block)
  const ledger = observeQuestions(emptyQuestions(), projects, null, [], NOW, true, 'preview').ledger
  const own = buildView([], [], mirror, NOW, 0, {}, ZH_TW, [], {}, emptyQuestions(), { retired: [], consumed: [] }, [])
  const filed = buildView(projects, [], null, NOW, 0, {}, ZH_TW, [], {}, ledger, { retired: [], consumed: [] }, [])
  const ledgerless = buildView(projects, [], null, NOW, 0, {}, ZH_TW, [], {}, emptyQuestions(), { retired: [], consumed: [] }, [])
  const retained = buildView([], [], null, NOW, 0, {}, ZH_TW, [], {}, ledger, { retired: [], consumed: [] }, [])
  const turn = { id: 'abcdef01', session: 'abcdef01', agent: 'claude', project: 'demo', text: line, isQuestion: true, at: NOW, sourceAt: NOW }
  const previewed = observeQuestions(ledger, [], null, [], NOW, false, 'preview', { retired: [], consumed: [] }, [turn])
  const preview = buildView([], [], null, NOW, 0, {}, ZH_TW, [], {}, previewed.ledger, { retired: [], consumed: [] }, [turn])
  const one = (view, where) => {
    assert.equal(view.waiting.length, 1, where)
    return view.waiting[0]
  }
  return { block, ledger, own: one(own, 'own pane'), filed: one(filed, 'file row'), ledgerless: one(ledgerless, 'file row without a ledger'), retained: one(retained, 'retained card'), preview: one(preview, 'inbox preview') }
}

const replyOnEverySurface = (surfaces) => {
  for (const [where, item] of [['own pane', surfaces.own], ['file row', surfaces.filed], ['file row without a ledger', surfaces.ledgerless], ['retained card', surfaces.retained], ['inbox preview', surfaces.preview]]) {
    assert.equal(item?.kind, 'reply', where)
    assert.deepEqual(item?.options, [], where)
  }
  assert.equal(surfaces.block.includes('<!-- options=[] -->'), true, 'the written block carries the refusal')
}

test('a subject-only TaskUpdate drops guessed buttons under the new words (#1500)', () => {
  const created = asked(emptyMirror('abcdef01', 'demo', NOW), '1', 'Postgres or SQLite?')
  assert.deepEqual(created.tasks[0]?.guessed, { producer: questionToken(created.tasks[0]), subject: 'Postgres or SQLite?', note: '', options: ['Postgres', 'SQLite'] })
  const updated = applyTaskUpdate(created, { taskId: '1', subject: 'MySQL or MariaDB?' }, NOW)
  const task = updated.tasks[0]
  assert.deepEqual(task?.guessed, { producer: questionToken(task), subject: 'MySQL or MariaDB?', note: '', options: ['MySQL', 'MariaDB'] })
  assert.deepEqual(askOf(task.subject, task.why ?? '', { guessed: task.guessed, producer: questionToken(task) }).options, ['MySQL', 'MariaDB'])
  // A rewording to words with no choice shows the reply box, and the old binding offered to
  // the new words is rejected outright: no buttons read from the earlier question.
  const reworded = applyTaskUpdate(updated, { taskId: '1', subject: 'Tell me about the migration' }, NOW)
  const plain = reworded.tasks[0]
  assert.equal(plain?.guessed, undefined)
  assert.deepEqual(askOf(plain.subject, plain.why ?? '', { guessed: task?.guessed, producer: questionToken(plain) }), { kind: 'reply', options: [], command: null, link: null })
  assert.deepEqual(askOf(plain.subject, plain.why ?? '', { guessed: plain?.guessed, producer: questionToken(plain) }), { kind: 'reply', options: [], command: null, link: null })
})

test('asking a second waiting step leaves the first step\'s guessed buttons untouched (#1500)', () => {
  let mirror = asked(emptyMirror('abcdef01', 'demo', NOW), '1', 'Postgres or SQLite?')
  mirror = asked(mirror, '2', 'Redis or Memcached?')
  const before = mirror.tasks[0]?.guessed
  assert.deepEqual(before, { producer: questionToken(mirror.tasks[0]), subject: 'Postgres or SQLite?', note: '', options: ['Postgres', 'SQLite'] })
  mirror = applyTaskUpdate(mirror, { taskId: '2', metadata: { waiting: 'you', why: 'Redis or Memcached?' } }, NOW)
  assert.deepEqual(mirror.tasks[0]?.guessed, before)
  assert.deepEqual(mirror.tasks[1]?.guessed?.options, ['Redis', 'Memcached'])
})

test('a digest ask step never carries the reply\'s choices onto the summarizer\'s different question (#1500)', () => {
  // The turn ends on the database question, listing its choices; the summarizer's ASK
  // field names a different question. Both enter the production transition: the reply's
  // question fills the digest only when the summary names none. Here the summary names
  // one, so the reply's choices must not transfer.
  const reply = 'I compared both engines. Postgres or SQLite?'
  const question = lastQuestion(reply)
  assert.equal(question, 'Postgres or SQLite?')
  const parsed = parseDigest('TITLE: Cache check\nCONTEXT: demo\nDONE: compared the engines\nNEXT: store the choice\nASK: memory or disk?')
  assert.notEqual(parsed, null)
  const digest = withReplyQuestion({ title: '', context: '', done: '', next: '', ask: '', why: '', ...parsed }, question)
  assert.equal(digest.ask, 'memory or disk?')
  const mirror = applyDigest(emptyMirror('abcdef01', 'demo', NOW), digest, NOW)
  const step = mirror.tasks.find(task => task.waiting === 'you')
  // The ask step is a producer ask of its own: it carries a revision, and its binding names it (#2106).
  assert.match(step?.questionRevision ?? '', /^[1-9]\d*$/)
  assert.notEqual(questionToken(step), '')
  assert.deepEqual(step?.guessed, { producer: questionToken(step), subject: 'memory or disk?', note: 'memory or disk?', options: ['memory', 'disk'] })
  // Rendered, not just stored: the own pane shows only the digest question's buttons.
  const view = buildView([], [], mirror, NOW, 0, {}, ZH_TW, [], {}, emptyQuestions(), { retired: [], consumed: [] }, [])
  const mine = view.waiting.find(item => item.key === `mine::${step?.id}`)
  assert.equal(mine?.kind, 'choose')
  assert.deepEqual(mine?.options, ['memory', 'disk'])
  assert.equal(view.waiting.some(item => JSON.stringify(item.options ?? []) === JSON.stringify(['Postgres', 'SQLite'])), false)
  // And when the summary names no question, the reply's own question is the step:
  // the production fallback fills the digest from the reply, and its buttons are the
  // step's own, rendered too.
  const silent = parseDigest('TITLE: Cache check\nCONTEXT: demo\nDONE: compared the engines\nNEXT: store the choice')
  assert.notEqual(silent, null)
  const fallback = withReplyQuestion({ title: '', context: '', done: '', next: '', ask: '', why: '', ...silent }, question)
  assert.equal(fallback.ask, 'Postgres or SQLite?')
  const fallbackMirror = applyDigest(emptyMirror('abcdef01', 'demo', NOW), fallback, NOW)
  const fallbackStep = fallbackMirror.tasks.find(task => task.waiting === 'you')
  assert.deepEqual(fallbackStep?.guessed?.options, ['Postgres', 'SQLite'])
  const fallbackView = buildView([], [], fallbackMirror, NOW, 0, {}, ZH_TW, [], {}, emptyQuestions(), { retired: [], consumed: [] }, [])
  const fallbackMine = fallbackView.waiting.find(item => item.key === `mine::${fallbackStep?.id}`)
  assert.equal(fallbackMine?.kind, 'choose')
  assert.deepEqual(fallbackMine?.options, ['Postgres', 'SQLite'])
})

test('an inbox preview with no bound record offers no guessed buttons (#1500)', () => {
  const turn = { id: 'sess1', session: 'sess1', agent: 'codex', project: 'demo', text: 'Postgres or SQLite?', isQuestion: true, at: NOW, sourceAt: NOW }
  const view = buildView([], [], null, NOW, 0, {}, ZH_TW, [], {}, emptyQuestions(), { retired: [], consumed: [] }, [turn])
  assert.equal(view.waiting.length, 1)
  assert.equal(view.waiting[0]?.kind, 'reply')
  assert.deepEqual(view.waiting[0]?.options, [])
})

test('a why-only update drops guessed buttons when the shown note changes (#1500)', () => {
  let mirror = asked(emptyMirror('abcdef01', 'demo', NOW), '1', 'Pick one', 'Postgres or SQLite?')
  mirror = applyTaskUpdate(mirror, { taskId: '1', metadata: { why: 'MySQL or MariaDB?' } }, NOW)
  const task = mirror.tasks[0]
  assert.deepEqual(task?.guessed, { producer: questionToken(task), subject: 'Pick one', note: 'MySQL or MariaDB?', options: ['MySQL', 'MariaDB'] })
  assert.deepEqual(askOf(task.subject, task.why ?? '', { guessed: task.guessed, producer: questionToken(task) }), { kind: 'choose', options: ['MySQL', 'MariaDB'], command: null, link: null })
  // A note with no choice leaves no binding: the step falls back to the reply box.
  mirror = applyTaskUpdate(mirror, { taskId: '1', metadata: { why: 'Tell me about the migration' } }, NOW)
  const plain = mirror.tasks[0]
  assert.equal(plain?.guessed, undefined)
  assert.deepEqual(askOf(plain.subject, plain.why ?? '', { guessed: plain?.guessed, producer: questionToken(plain) }), { kind: 'reply', options: [], command: null, link: null })
})

test('a TodoWrite reorder does not move guessed buttons to another step\'s words (#1500)', () => {
  let mirror = asked(emptyMirror('abcdef01', 'demo', NOW), '1', 'Postgres or SQLite?')
  mirror = asked(mirror, '2', 'Redis or Memcached?')
  mirror = applyTodoWrite(mirror, [
    { content: 'Redis or Memcached?', status: 'pending', activeForm: '' },
    { content: 'Postgres or SQLite?', status: 'pending', activeForm: '' },
  ], NOW)
  assert.equal(mirror.tasks[0]?.guessed, undefined)
  assert.equal(mirror.tasks[1]?.guessed, undefined)
  mirror = applyTaskUpdate(mirror, { taskId: '2', metadata: { waiting: 'you' } }, NOW)
  assert.deepEqual(mirror.tasks[1]?.guessed?.options, ['Postgres', 'SQLite'])
  assert.equal(mirror.tasks[0]?.guessed, undefined)
})

test('a guessed list of ten or with a bad entry offers no buttons, not nine (#1500)', () => {
  const ten = 'A1, B2, C3, D4, E5, F6, G7, H8, I9, or J10?'
  // The binder records the refusal as a present-but-empty binding, so the gate offers the reply
  // box rather than a shorter list or a yes and no.
  assert.deepEqual(guessBinding('', ten, '')?.options, [])
  assert.deepEqual(askOf(ten, '', { guessed: guessBinding('', ten, '') }).options, [])
  assert.equal(askOf(ten, '', { guessed: guessBinding('', ten, '') }).kind, 'reply')
  assert.deepEqual(guessBinding('', `A or ${'x'.repeat(121)}?`, '')?.options, [])
  // A bad entry before the final pair poisons the whole list: no shorter list survives.
  const badMid = `A, ${'B'.repeat(121)}, C, or D?`
  assert.deepEqual(guessBinding('', badMid, '')?.options, [])
  assert.deepEqual(askOf(badMid, '', { guessed: guessBinding('', badMid, '') }), { kind: 'reply', options: [], command: null, link: null })
  // A refused list stays refused under a stated confirm kind: no yes and no.
  assert.deepEqual(askOf(ten, '', { guessed: guessBinding('', ten, ''), ask: 'confirm' }), { kind: 'reply', options: [], command: null, link: null })
  // And under a wait subject: a refused list never offers the wait action either.
  const waitTen = 'Wait for A1, B2, C3, D4, E5, F6, G7, H8, I9, or J10?'
  assert.deepEqual(askOf(waitTen, '', { guessed: guessBinding('', waitTen, '') }), { kind: 'reply', options: [], command: null, link: null })
})

test('re-asking the same words under a new revision does not revive old guessed buttons (#1500)', () => {
  const guessed = { producer: 'abc:1', subject: 'Pick', note: 'Postgres or SQLite?', options: ['Postgres', 'SQLite'] }
  assert.deepEqual(askOf('Pick', 'Postgres or SQLite?', { guessed, producer: 'abc:1' }), { kind: 'choose', options: ['Postgres', 'SQLite'], command: null, link: null })
  assert.deepEqual(askOf('Pick', 'Postgres or SQLite?', { guessed, producer: 'abc:2' }), { kind: 'reply', options: [], command: null, link: null })
  assert.deepEqual(askOf('Pick', 'MySQL or MariaDB?', { guessed, producer: 'abc:1' }), { kind: 'reply', options: [], command: null, link: null })
})

test('a ledger record keeps no guessed binding across a wording change on source move (#1500)', () => {
  const block = text => parseProgress(`## demo\n<!-- auto session=a1b2c3d4 agent=codex state=waiting updated=${new Date(NOW).toISOString()} -->\n### T\n- [?] ${text}\n<!-- /auto session=a1b2c3d4 -->`)
  const first = observeQuestions(emptyQuestions(), block('Postgres or SQLite?'), null, [], NOW, true, 'preview')
  const record = first.ledger.records.find(one => one.words === 'Postgres or SQLite?')
  assert.deepEqual(record?.guessed?.options, ['Postgres', 'SQLite'])
  const turn = { id: 'sess9', session: 'sess9', agent: 'codex', project: 'demo', text: 'Postgres or SQLite?', isQuestion: true, at: NOW, sourceAt: NOW }
  const kept = observeQuestions(first.ledger, [], null, [], NOW, false, 'preview', { retired: [], consumed: [] }, [turn])
  assert.equal(kept.ledger.records.find(one => one.id === record?.id)?.guessed?.options.join('|'), 'Postgres|SQLite')
  const moved = observeQuestions(first.ledger, [], null, [], NOW, false, 'preview', { retired: [], consumed: [] }, [{ ...turn, text: 'MySQL or MariaDB?' }])
  const fresh = moved.ledger.records.find(one => one.words === 'MySQL or MariaDB?')
  assert.equal(fresh?.guessed, undefined)
  assert.equal(moved.ledger.records.some(one => one.words !== 'Postgres or SQLite?' && JSON.stringify(one.guessed?.options ?? []) === JSON.stringify(['Postgres', 'SQLite'])), false)
})

test('markAsked for a second step leaves the first step\'s guessed buttons untouched (#1500)', () => {
  let mirror = asked(emptyMirror('abcdef01', 'demo', NOW), '1', 'Postgres or SQLite?')
  mirror = asked(mirror, '2', 'Redis or Memcached?')
  const before = mirror.tasks[0]?.guessed
  const firstRevision = mirror.tasks[0]?.questionRevision
  const secondRevision = mirror.tasks[1]?.questionRevision
  const secondToken = questionToken(mirror.tasks[1])
  const marked = markAsked(mirror, 'Redis or Memcached?')
  // The first step is untouched whole: same binding, same revision.
  assert.deepEqual(marked.tasks[0]?.guessed, before)
  assert.equal(marked.tasks[0]?.questionRevision, firstRevision)
  // The asked step is really re-stamped, not returned unchanged: its revision
  // advances and its binding carries the new producer token.
  const second = marked.tasks[1]
  assert.notEqual(second?.questionRevision, secondRevision)
  assert.notEqual(questionToken(second), secondToken)
  assert.deepEqual(second?.guessed, { producer: questionToken(second), subject: 'Redis or Memcached?', note: '', options: ['Redis', 'Memcached'] })
})

test('a TaskList reload keeps guessed buttons under unchanged words, and drops them under new words (#1500)', () => {
  const mirror = asked(emptyMirror('abcdef01', 'demo', NOW), '1', 'Postgres or SQLite?')
  const before = mirror.tasks[0]?.guessed
  const synced = fromTaskList(mirror, [{ id: '1', subject: 'Postgres or SQLite?', status: 'pending', blockedBy: [] }], NOW)
  assert.deepEqual(synced.tasks[0]?.guessed, before)
  const view = buildView([], [], synced, NOW, 0, {}, ZH_TW, [], {}, emptyQuestions(), { retired: [], consumed: [] }, [])
  const mine = view.waiting.find(item => item.key === 'mine::1')
  assert.equal(mine?.kind, 'choose')
  assert.deepEqual(mine?.options, ['Postgres', 'SQLite'])
  const edited = fromTaskList(mirror, [{ id: '1', subject: 'MySQL or MariaDB?', status: 'pending', blockedBy: [] }], NOW)
  assert.deepEqual(edited.tasks[0]?.guessed, { producer: questionToken(edited.tasks[0]), subject: 'MySQL or MariaDB?', note: '', options: ['MySQL', 'MariaDB'] })
  // Rendered too: the own pane shows the new words' buttons, never the old ones.
  const editedView = buildView([], [], edited, NOW, 0, {}, ZH_TW, [], {}, emptyQuestions(), { retired: [], consumed: [] }, [])
  const editedMine = editedView.waiting.find(item => item.key === 'mine::1')
  assert.equal(editedMine?.kind, 'choose')
  assert.deepEqual(editedMine?.options, ['MySQL', 'MariaDB'])
})

test('every surface reads the same bound record for one question (#1500)', () => {
  // One producer: the task's own binding, written to its block, read back into the
  // ledger, and rendered everywhere from that same record — never re-derived per
  // surface from a separate fixture.
  const mirror = asked(emptyMirror('abcdef01', 'demo', NOW), '1', 'Postgres or SQLite?')
  const task = mirror.tasks[0]
  assert.deepEqual(task?.guessed, { producer: questionToken(task), subject: 'Postgres or SQLite?', note: '', options: ['Postgres', 'SQLite'] })
  // The own pane reads the task's binding.
  const own = buildView([], [], mirror, NOW, 0, {}, ZH_TW, [], {}, emptyQuestions(), { retired: [], consumed: [] }, [])
  const mine = own.waiting.find(item => item.key === 'mine::1')
  assert.equal(mine?.kind, 'choose')
  assert.deepEqual(mine?.options, ['Postgres', 'SQLite'])
  // The written block carries the same binding: the ledger record stamped from the
  // block's own words is the task's binding whole, same producer and words.
  const text = `## demo\n${renderAutoBlock(mirror, ZH_TW).join('\n')}`
  const projects = parseProgress(text)
  const ledger = observeQuestions(emptyQuestions(), projects, null, [], NOW, true, 'preview').ledger
  assert.deepEqual(ledger.records[0]?.guessed, task?.guessed)
  assert.equal(mine?.questionId, ledger.records[0]?.id)
  // The block's own row, from the same record.
  const filed = buildView(projects, [], null, NOW, 0, {}, ZH_TW, [], {}, ledger, { retired: [], consumed: [] }, [])
  const row = filed.waiting.find(item => item.questionId === ledger.records[0]?.id)
  assert.equal(row?.kind, 'choose')
  assert.deepEqual(row?.options, ['Postgres', 'SQLite'])
  // The retained card once the block is gone: the same record id, same buttons.
  const kept = buildView([], [], null, NOW, 0, {}, ZH_TW, [], {}, ledger, { retired: [], consumed: [] }, [])
  const retained = kept.waiting.find(item => item.key.startsWith('retained::'))
  assert.equal(retained?.questionId, ledger.records[0]?.id)
  assert.equal(retained?.kind, 'choose')
  assert.deepEqual(retained?.options, ['Postgres', 'SQLite'])
  // The terminal board and the page read the same waiting item.
  const item = boardItems(filed, []).find(one => one.key.startsWith('ask:'))
  assert.deepEqual(answersOf(item.ask ?? item, ZH_TW), ['Postgres', 'SQLite'])
  assert.deepEqual(serveModel(filed, [], ZH_TW).asks[0]?.answers, ['Postgres', 'SQLite'])
  // The inbox preview, once the block is gone: the turn carries the same words in
  // the same session, and the record it inherits holds the same binding whole.
  const turn = { id: 'abcdef01', session: 'abcdef01', agent: 'claude', project: 'demo', text: 'Postgres or SQLite?', isQuestion: true, at: NOW, sourceAt: NOW }
  const previewed = observeQuestions(ledger, [], null, [], NOW, false, 'preview', { retired: [], consumed: [] }, [turn])
  const preview = buildView([], [], null, NOW, 0, {}, ZH_TW, [], {}, previewed.ledger, { retired: [], consumed: [] }, [turn])
  const inbox = preview.waiting.find(one => one.key.startsWith('inbox::'))
  assert.equal(inbox?.kind, 'choose')
  assert.deepEqual(inbox?.options, ['Postgres', 'SQLite'])
  assert.deepEqual(previewed.ledger.records.find(one => one.id === inbox?.questionId)?.guessed, task?.guessed)
})

test('a Codex block binds guessed buttons only through observation (#1500)', () => {
  const report = { session: 'sess-codex-1', turn: null, state: 'waiting', title: 'T', project: 'demo', steps: ['- [?] Postgres or SQLite?'], asked: 0, askedRevision: '1', updated: new Date(NOW).toISOString(), agent: 'codex' }
  const text = putCodexBlock('## demo\n', report, 'a1'.repeat(32))
  assert.equal(text.includes('<!-- options='), false)
  const projects = parseProgress(text)
  const ledger = observeQuestions(emptyQuestions(), projects, null, [], NOW, true, 'preview').ledger
  assert.deepEqual(ledger.records[0]?.guessed?.options, ['Postgres', 'SQLite'])
  assert.equal(ledger.records[0]?.guessed?.subject, 'Postgres or SQLite?')
  const view = buildView(projects, [], null, NOW, 0, {}, ZH_TW, [], {}, ledger, { retired: [], consumed: [] }, [])
  const row = view.waiting.find(item => item.text === 'Postgres or SQLite?')
  assert.equal(row?.kind, 'choose')
  assert.deepEqual(row?.options, ['Postgres', 'SQLite'])
})

test('a kept inbox question stays unbound after its turn goes away (#1500)', () => {
  const turn = { id: 'sess1', session: 'sess1', agent: 'codex', project: 'demo', text: 'Postgres or SQLite?', isQuestion: true, at: NOW, sourceAt: NOW }
  // The first-seen inbox turn starts unbound, and its record is saved that way.
  const first = observeQuestions(emptyQuestions(), [], null, [], NOW, false, 'preview', { retired: [], consumed: [] }, [turn])
  const record = first.ledger.records.find(one => one.words === 'Postgres or SQLite?')
  assert.equal(record?.guessed, undefined)
  // The turn goes away: the kept record must stay unbound, not gain a binding
  // derived from its saved inbox text.
  const kept = observeQuestions(first.ledger, [], null, [], NOW, false, 'preview', { retired: [], consumed: [] }, [])
  assert.equal(kept.ledger.records.find(one => one.id === record?.id)?.guessed, undefined)
  // Rendered: the retained card shows the reply box.
  const view = buildView([], [], null, NOW, 0, {}, ZH_TW, [], {}, kept.ledger, { retired: [], consumed: [] }, [])
  const retained = view.waiting.find(item => item.key === `retained::${record?.id}`)
  assert.equal(retained?.kind, 'reply')
  assert.deepEqual(retained?.options, [])
})

test('a TaskCreate with an explicitly empty options list offers no guessed buttons (#1500)', () => {
  const mirror = applyTaskCreate(emptyMirror('abcdef01', 'demo', NOW), { subject: 'Postgres or SQLite?', metadata: { waiting: 'you', options: [] } }, '1', NOW)
  const task = mirror.tasks[0]
  // The refusal is bound to the reply box, not derived from the words.
  assert.deepEqual(task?.guessed, { producer: questionToken(task), subject: 'Postgres or SQLite?', note: '', options: [] })
  const view = buildView([], [], mirror, NOW, 0, {}, ZH_TW, [], {}, emptyQuestions(), { retired: [], consumed: [] }, [])
  const mine = view.waiting.find(item => item.key === 'mine::1')
  assert.equal(mine?.kind, 'reply')
  assert.deepEqual(mine?.options, [])
  // A stated confirm kind does not revive a yes and no over the refusal, in the
  // gate or on the pane.
  assert.deepEqual(askOf(task.subject, task.why ?? '', { ask: 'confirm', guessed: task.guessed, producer: questionToken(task) }), { kind: 'reply', options: [], command: null, link: null })
  const confirmed = applyTaskCreate(emptyMirror('abcdef01', 'demo', NOW), { subject: 'Postgres or SQLite?', metadata: { waiting: 'you', ask: 'confirm', options: [] } }, '1', NOW)
  const confirmedView = buildView([], [], confirmed, NOW, 0, {}, ZH_TW, [], {}, emptyQuestions(), { retired: [], consumed: [] }, [])
  const confirmedMine = confirmedView.waiting.find(item => item.key === 'mine::1')
  assert.equal(confirmedMine?.kind, 'reply')
  assert.deepEqual(confirmedMine?.options, [])
  // A later update that gives a real list clears the refusal: the list wins.
  const listed = applyTaskUpdate(mirror, { taskId: '1', metadata: { options: ['A', 'B'] } }, NOW)
  const listedView = buildView([], [], listed, NOW, 0, {}, ZH_TW, [], {}, emptyQuestions(), { retired: [], consumed: [] }, [])
  const listedMine = listedView.waiting.find(item => item.key === 'mine::1')
  assert.equal(listedMine?.kind, 'choose')
  assert.deepEqual(listedMine?.options, ['A', 'B'])
  // A refused list under a wait subject offers the reply box in the own pane too,
  // never the wait action: the refusal routes through the gate on every surface.
  const waiting = applyTaskCreate(emptyMirror('abcdef01', 'demo', NOW), { subject: 'Wait for Postgres or SQLite?', metadata: { waiting: 'you', ask: 'confirm', options: [] } }, '1', NOW)
  const waitingView = buildView([], [], waiting, NOW, 0, {}, ZH_TW, [], {}, emptyQuestions(), { retired: [], consumed: [] }, [])
  const waitingMine = waitingView.waiting.find(item => item.key === 'mine::1')
  assert.equal(waitingMine?.kind, 'reply')
  assert.deepEqual(waitingMine?.options, [])
})

test('an explicit list always suppresses a guessed binding, including a refused one', () => {
  const guessed = { producer: '', subject: 'Pick', note: 'Postgres or SQLite?', options: ['Postgres', 'SQLite'] }
  assert.deepEqual(askOf('Pick', 'Postgres or SQLite?', { options: ['A', 'B'], guessed }).options, ['A', 'B'])
  assert.deepEqual(askOf('Pick', 'Postgres or SQLite?', { options: [], guessed }), { kind: 'reply', options: [], command: null, link: null })
})

test('a refused step written to its block reads back with no guessed buttons (#1500)', () => {
  const mirror = applyTaskCreate(emptyMirror('abcdef01', 'demo', NOW), { subject: 'Postgres or SQLite?', metadata: { waiting: 'you', options: [] } }, '1', NOW)
  const text = renderAutoBlock(mirror, ZH_TW).join('\n')
  // The refusal survives the file: the block carries the empty options line.
  assert.equal(text.includes('<!-- options=[] -->'), true)
  // Read back without the own mirror: the file-backed board shows the reply box,
  // never the words' buttons.
  const projects = parseProgress(text)
  const view = buildView(projects, [], null, NOW, 0, {}, ZH_TW, [], {}, emptyQuestions(), { retired: [], consumed: [] }, [])
  const row = view.waiting.find(item => item.text === 'Postgres or SQLite?')
  assert.equal(row?.kind, 'reply')
  assert.deepEqual(row?.options, [])
})

test('clearing an options list keeps a confirmation instead of refusing it (#1500)', () => {
  // A null list clears the list: the confirmation the task stated stays a
  // confirmation, and no refusal is stamped from the cleared list.
  const mirror = applyTaskCreate(emptyMirror('abcdef01', 'demo', NOW), { subject: 'Ready to proceed?', metadata: { waiting: 'you', ask: 'confirm', options: ['Yes', 'No'] } }, '1', NOW)
  const cleared = applyTaskUpdate(mirror, { taskId: '1', metadata: { options: null } }, NOW)
  const task = cleared.tasks[0]
  assert.deepEqual(task?.options, [])
  assert.equal(task?.optionsRefused, undefined)
  assert.equal(task?.ask, 'confirm')
  assert.deepEqual(askOf(task.subject, task.why ?? '', { ask: task.ask, guessed: task.guessed, producer: questionToken(task) }).kind, 'confirm')
  const view = buildView([], [], cleared, NOW, 0, {}, ZH_TW, [], {}, emptyQuestions(), { retired: [], consumed: [] }, [])
  assert.equal(view.waiting.find(item => item.key === 'mine::1')?.kind, 'confirm')
  // Clearing a refusal clears the refusal too: the words guess again.
  const refused = applyTaskCreate(emptyMirror('abcdef01', 'demo', NOW), { subject: 'Postgres or SQLite?', metadata: { waiting: 'you', options: [] } }, '1', NOW)
  const unrefused = applyTaskUpdate(refused, { taskId: '1', metadata: { options: null } }, NOW)
  const freed = unrefused.tasks[0]
  assert.equal(freed?.optionsRefused, undefined)
  assert.deepEqual(freed?.guessed?.options, ['Postgres', 'SQLite'])
  // An explicitly empty list still refuses: null clears, [] refuses.
  const kept = applyTaskUpdate(mirror, { taskId: '1', metadata: { options: [] } }, NOW)
  assert.equal(kept.tasks[0]?.optionsRefused, true)
})

test('a fresh closing question whose list differs from the shown line is refused on every surface (#1500)', () => {
  // One pending task whose explicitly empty list was already answered: the next
  // closing reply asks a new question on the reused step. The shown line's list
  // is the answered subject's, the question's own is different, so the row is
  // stored as refused: the reply box on every surface, never the answered
  // question's buttons, and the refusal is written to the block.
  let mirror = applyTaskCreate(emptyMirror('abcdef01', 'demo', NOW), { subject: 'Postgres or SQLite?', metadata: { waiting: 'you', options: [] } }, '1', NOW)
  assert.equal(mirror.tasks[0]?.optionsRefused, true)
  mirror = markAnswered(mirror)
  const fresh = markAsked(mirror, 'MySQL or MariaDB?')
  const task = fresh.tasks.find(one => one.id === '1')
  assert.equal(task?.lineRefused, true)
  assert.deepEqual(task?.guessed, { producer: questionToken(task), subject: 'Postgres or SQLite?', note: 'MySQL or MariaDB?', options: [] })
  assert.deepEqual(askOf(task.subject, task.why ?? '', { guessed: task.guessed, producer: questionToken(task) }), { kind: 'reply', options: [], command: null, link: null })
  replyOnEverySurface(surfacesOf(fresh, 'Postgres or SQLite? — MySQL or MariaDB?'))
  // A fresh question with no list of its own is refused the same way: the shown
  // line's list never survives onto it either.
  const choiceless = markAsked(mirror, 'When will it land?')
  const plain = choiceless.tasks.find(one => one.id === '1')
  assert.equal(plain?.lineRefused, true)
  assert.deepEqual(plain?.guessed, { producer: questionToken(plain), subject: 'Postgres or SQLite?', note: 'When will it land?', options: [] })
  replyOnEverySurface(surfacesOf(choiceless, 'Postgres or SQLite? — When will it land?'))
  // A still-waiting re-ask of the same words keeps its own refusal.
  const waiting = applyTaskCreate(emptyMirror('abcdef01', 'demo', NOW), { subject: 'Postgres or SQLite?', metadata: { waiting: 'you', options: [] } }, '1', NOW)
  const reAsked = markAsked(waiting, 'Postgres or SQLite?')
  assert.equal(reAsked.tasks[0]?.optionsRefused, true)
  assert.deepEqual(reAsked.tasks[0]?.guessed?.options, [])
})

test('a fresh closing question with no list of its own is refused on every surface (#1500)', () => {
  // The same answered step, and a work step with a list in its title: a closing
  // question with no list of its own is refused on both, so no surface offers
  // the step's list for a question that never asked for it.
  let mirror = applyTaskCreate(emptyMirror('abcdef01', 'demo', NOW), { subject: 'Postgres or SQLite?', metadata: { waiting: 'you', options: [] } }, '1', NOW)
  mirror = markAnswered(mirror)
  const choiceless = markAsked(mirror, 'When will it land?')
  const plain = choiceless.tasks.find(one => one.id === '1')
  assert.equal(plain?.lineRefused, true)
  assert.deepEqual(plain?.guessed?.options, [])
  replyOnEverySurface(surfacesOf(choiceless, 'Postgres or SQLite? — When will it land?'))
  const work = applyTaskUpdate(applyTaskCreate(emptyMirror('abcdef01', 'demo', NOW), { subject: 'Postgres or SQLite?' }, '1', NOW), { taskId: '1', status: 'in_progress' }, NOW)
  const asked = markAsked(work, 'When will it land?')
  const step = asked.tasks.find(one => one.id === '1')
  assert.equal(step?.lineRefused, true)
  assert.deepEqual(step?.guessed?.options, [])
  replyOnEverySurface(surfacesOf(asked, 'Postgres or SQLite? — When will it land?'))
})

test('a re-ask, a TaskList reload and an unrelated update leave a refused fresh question unchanged on every surface (#1500)', () => {
  // Row 1's state first: the reply box and the empty options line, everywhere.
  let mirror = applyTaskCreate(emptyMirror('abcdef01', 'demo', NOW), { subject: 'Postgres or SQLite?', metadata: { waiting: 'you', options: [] } }, '1', NOW)
  mirror = markAnswered(mirror)
  mirror = markAsked(mirror, 'MySQL or MariaDB?')
  const line = 'Postgres or SQLite? — MySQL or MariaDB?'
  replyOnEverySurface(surfacesOf(mirror, line))
  // A re-ask in the same words: the still-waiting branch re-stamps the refusal
  // instead of re-deriving the answered question's list.
  const reAsked = markAsked(mirror, 'MySQL or MariaDB?')
  const reAskedTask = reAsked.tasks.find(one => one.id === '1')
  assert.equal(reAskedTask?.lineRefused, true)
  assert.deepEqual(reAskedTask?.guessed?.options, [])
  replyOnEverySurface(surfacesOf(reAsked, line))
  // A TaskList reload under unchanged words: the rebuild keeps the refusal.
  const reloaded = fromTaskList(mirror, [{ id: '1', subject: 'Postgres or SQLite?', status: 'pending', blockedBy: [] }], NOW)
  const reloadedTask = reloaded.tasks.find(one => one.id === '1')
  assert.equal(reloadedTask?.lineRefused, true)
  assert.deepEqual(reloadedTask?.guessed?.options, [])
  replyOnEverySurface(surfacesOf(reloaded, line))
  // An unrelated TaskUpdate: the refused row is untouched whole.
  const withOther = applyTaskCreate(mirror, { subject: 'Write the guide' }, '2', NOW)
  const updated = applyTaskUpdate(withOther, { taskId: '2', subject: 'Write the migration guide' }, NOW)
  const kept = updated.tasks.find(one => one.id === '1')
  assert.equal(kept?.lineRefused, true)
  assert.deepEqual(kept?.guessed?.options, [])
  assert.equal(kept?.guessed?.subject, 'Postgres or SQLite?')
  assert.equal(kept?.guessed?.note, 'MySQL or MariaDB?')
  replyOnEverySurface(surfacesOf(updated, line))
})

test('clearing a refused fresh question lets the next wait offer the step\'s own list again (#1500)', () => {
  // Row 1's state, then the answer clears the wait: the refusal the fresh
  // question set goes with it, so a TaskUpdate that waits on the step again
  // offers the subject's own list, with no stale refusal on any surface.
  let mirror = applyTaskCreate(emptyMirror('abcdef01', 'demo', NOW), { subject: 'Postgres or SQLite?', metadata: { waiting: 'you', options: [] } }, '1', NOW)
  mirror = markAnswered(mirror)
  const fresh = markAsked(mirror, 'MySQL or MariaDB?')
  assert.equal(fresh.tasks.find(one => one.id === '1')?.lineRefused, true)
  const cleared = clearAsked(fresh)
  const clearedTask = cleared.tasks.find(one => one.id === '1')
  assert.equal(clearedTask?.waiting, null)
  assert.equal(clearedTask?.optionsRefused, undefined)
  assert.equal(clearedTask?.lineRefused, undefined)
  assert.equal(clearedTask?.carried, undefined)
  assert.equal(clearedTask?.guessed, undefined)
  const waited = applyTaskUpdate(cleared, { taskId: '1', metadata: { waiting: 'you' } }, NOW)
  const task = waited.tasks.find(one => one.id === '1')
  assert.equal(task?.optionsRefused, undefined)
  assert.deepEqual(task?.guessed?.options, ['Postgres', 'SQLite'])
  const surfaces = surfacesOf(waited, 'Postgres or SQLite?')
  for (const [where, item] of [['own pane', surfaces.own], ['file row', surfaces.filed], ['file row without a ledger', surfaces.ledgerless], ['retained card', surfaces.retained], ['inbox preview', surfaces.preview]]) {
    assert.equal(item?.kind, 'choose', where)
    assert.deepEqual(item?.options, ['Postgres', 'SQLite'], where)
  }
  assert.equal(surfaces.block.includes('<!-- options=[] -->'), false)
})

test('a closing question that asks for confirmation keeps the confirm kind on every surface (#1500)', () => {
  // A step with a list, answered, then a closing question with no list of its
  // own whose reading is a confirmation: no refusal is stored, no binding is
  // stamped, and no surface offers the answered subject's buttons for it.
  let mirror = applyTaskCreate(emptyMirror('abcdef01', 'demo', NOW), { subject: 'Postgres or SQLite?', metadata: { waiting: 'you', options: [] } }, '1', NOW)
  mirror = markAnswered(mirror)
  const asked = markAsked(mirror, 'Deploy now?')
  const task = asked.tasks.find(one => one.id === '1')
  assert.equal(task?.optionsRefused, undefined)
  assert.equal(task?.guessed, undefined)
  // The binder yields no binding for either side: the question's own reading is
  // a confirmation, and the shown line's list is the answered subject's, which
  // the note's own reading sets aside.
  assert.equal(guessBinding(questionToken(task), task.subject, task.why ?? ''), undefined)
  assert.equal(guessBinding(questionToken(task), 'Deploy now?', 'Deploy now?'), undefined)
  const surfaces = surfacesOf(asked, 'Postgres or SQLite? — Deploy now?')
  for (const [where, item] of [['own pane', surfaces.own], ['file row', surfaces.filed], ['file row without a ledger', surfaces.ledgerless], ['retained card', surfaces.retained], ['inbox preview', surfaces.preview]]) {
    assert.equal(item?.kind, 'confirm', where)
    assert.deepEqual(item?.options, [], where)
  }
  assert.equal(surfaces.block.includes('<!-- options='), false)
})

// Two turns summed up, each asking the same words: a card drawn for the first question,
// pressed after the second is asked, must not answer the second (#2106).
const DIGEST_ASK = 'Postgres or SQLite?'
const digestAsk = (mirror, ask, at) => applyDigest(mirror, { title: 'Cache check', context: 'demo', done: '', next: '', ask, why: '' }, at)
const digestDraw = (mirror, ledger) => {
  const projects = parseProgress(`## demo\n${renderAutoBlock(mirror, ZH_TW).join('\n')}`)
  const observed = observeQuestions(ledger, projects, null, [], NOW, true, 'preview').ledger
  const own = buildView([], [], mirror, NOW, 0, {}, ZH_TW, [], {}, observed, { retired: [], consumed: [] }, [])
  const filed = buildView(projects, [], null, NOW, 0, {}, ZH_TW, [], {}, observed, { retired: [], consumed: [] }, [])
  const items = boardItems(filed, [], true, false)
  const card = items.find(one => one.type === 'ask')
  // The board once the block is gone: only the ledger's retained cards.
  const retainedItems = boardItems(buildView([], [], null, NOW, 0, {}, ZH_TW, [], {}, observed, { retired: [], consumed: [] }, []), [], true, false)
  const retained = retainedItems.filter(one => one.type === 'ask')
  return { ledger: observed, own: own.waiting.find(one => one.key.startsWith('mine::')), items, card, retainedItems, retained }
}
const LIVE = { id: 'conn-1', agent: 'claude', session: 'abcdef01', turn: 'turn-1', scope: 'live', state: 'waiting', seen: NOW }
const pressFrom = (drawn, items) => serveAction(items, { type: 'message', key: drawn.card.key, text: 'Postgres', fp: fingerprint(drawn.card, drawn.items), connection: LIVE.id, turn: LIVE.turn, session: LIVE.session, asked: drawn.card.ask.text }, ZH_TW, false, [LIVE], true)

test('a page press on the first digest question\'s card does not answer a second digest question with the same words (#2106)', () => {
  const first = digestDraw(digestAsk(emptyMirror('abcdef01', 'demo', NOW), DIGEST_ASK, NOW), emptyQuestions())
  assert.deepEqual(first.card?.ask.options, ['Postgres', 'SQLite'])
  const second = digestDraw(digestAsk(digestAsk(emptyMirror('abcdef01', 'demo', NOW), DIGEST_ASK, NOW), DIGEST_ASK, NOW + 1), first.ledger)
  assert.deepEqual(second.card?.ask.options, ['Postgres', 'SQLite'])
  // The second question's own card answers it, tied to its own record.
  assert.deepEqual(pressFrom(second, second.items), { type: 'message', connection: { id: LIVE.id, turn: LIVE.turn, agent: 'claude' }, text: 'Postgres', title: 'Cache check', answers: second.card.ask.questionId })
  // The first question's card, still on screen, is refused: it never sends to the second.
  assert.notEqual(second.card.ask.questionId, first.card.ask.questionId)
  assert.equal(pressFrom(first, second.items).type, 'refuse')
})

test('a second digest that reuses the first question\'s task id after an empty digest still gets a revision of its own (#2106)', () => {
  const firstMirror = digestAsk(emptyMirror('abcdef01', 'demo', NOW), DIGEST_ASK, NOW)
  const first = digestDraw(firstMirror, emptyQuestions())
  const emptied = applyDigest(firstMirror, { title: '', context: '', done: '', next: '', ask: '', why: '' }, NOW + 1)
  assert.equal(emptied.tasks.length, 0)
  const secondMirror = digestAsk(emptied, DIGEST_ASK, NOW + 2)
  // The same id and the same words: only the revision tells the two questions apart.
  assert.equal(secondMirror.tasks[0]?.id, firstMirror.tasks[0]?.id)
  assert.notEqual(secondMirror.tasks[0]?.questionRevision, firstMirror.tasks[0]?.questionRevision)
  const second = digestDraw(secondMirror, first.ledger)
  assert.equal(second.own?.key, first.own?.key)
  assert.notEqual(second.own?.questionId, first.own?.questionId)
  // The own pane: the card drawn for the first question is not the ask now drawn, so its press is refused.
  assert.equal(isSameAskDrawn(second.own, second.own), true)
  assert.equal(isSameAskDrawn(second.own, first.own), false)
  // The page and the terminal board: the same press guard refuses the first card.
  assert.equal(pressFrom(second, second.items).type, 'message')
  assert.equal(pressFrom(first, second.items).type, 'refuse')
})

test('a digest question\'s block carries its question line, read back as the same binding (#2106)', () => {
  const mirror = digestAsk(emptyMirror('abcdef01', 'demo', NOW), DIGEST_ASK, NOW)
  const step = mirror.tasks.find(task => task.waiting === 'you')
  const lines = renderAutoBlock(mirror, ZH_TW)
  assert.equal(lines.includes(`<!-- question=${questionToken(step)} -->`), true)
  const ledger = observeQuestions(emptyQuestions(), parseProgress(`## demo\n${lines.join('\n')}`), null, [], NOW, true, 'preview').ledger
  assert.equal(ledger.records.length, 1)
  assert.equal(ledger.records[0]?.producer, questionToken(step))
  assert.deepEqual(ledger.records[0]?.guessed, step?.guessed)
})

test('the first digest question\'s retained card is gone, and its press refused, once a second asks the same words (#2106)', () => {
  const firstMirror = digestAsk(emptyMirror('abcdef01', 'demo', NOW), DIGEST_ASK, NOW)
  const first = digestDraw(firstMirror, emptyQuestions())
  assert.equal(first.retained.length, 1)
  // The first question is dropped unanswered: the next turn asks the same words under a new step.
  const second = digestDraw(digestAsk(firstMirror, DIGEST_ASK, NOW + 1), first.ledger)
  assert.equal(second.ledger.records.find(one => one.id === first.card.ask.questionId)?.isUnresolved, false)
  assert.equal(second.retained.length, 1)
  assert.equal(second.retained[0]?.ask.questionId, second.card.ask.questionId)
  const press = (drawn, items) => serveAction(items, { type: 'message', key: drawn.key, text: 'Postgres', fp: fingerprint(drawn, items), connection: LIVE.id, turn: LIVE.turn, session: LIVE.session, asked: drawn.ask.text }, ZH_TW, false, [LIVE], true)
  // The second's own retained card is still pressable (the send itself may fail elsewhere);
  // the first's is refused as a changed line, so nothing is sent on its behalf.
  assert.notDeepEqual(press(second.retained[0], second.retainedItems), { type: 'refuse', note: ZH_TW.boardLineChanged })
  assert.deepEqual(serveAction(second.retainedItems, { type: 'message', key: first.retained[0].key, text: 'Postgres', fp: fingerprint(first.retained[0], first.retainedItems), connection: LIVE.id, turn: LIVE.turn, session: LIVE.session, asked: first.retained[0].ask.text }, ZH_TW, false, [LIVE], true), { type: 'refuse', note: ZH_TW.boardLineChanged })
})

test('a digest question asked again after the ledger resolved the first is offered as a new question (#2106)', () => {
  const firstMirror = digestAsk(emptyMirror('abcdef01', 'demo', NOW), DIGEST_ASK, NOW)
  const first = digestDraw(firstMirror, emptyQuestions())
  const resolved = resolveQuestion(first.ledger, first.card.ask.questionId, NOW + 1)
  const second = digestDraw(digestAsk(firstMirror, DIGEST_ASK, NOW + 2), resolved)
  // The second asking is drawn, with its buttons, on the own pane and the file row, under a new record.
  assert.equal(second.own?.kind, 'choose')
  assert.deepEqual(second.card?.ask.options, ['Postgres', 'SQLite'])
  assert.notEqual(second.card.ask.questionId, first.card.ask.questionId)
  assert.equal(pressFrom(second, second.items).type, 'message')
  assert.equal(pressFrom(first, second.items).type, 'refuse')
})

test('an answered digest question\'s record closes when the next digest asks the same words (#2106)', () => {
  const firstMirror = digestAsk(emptyMirror('abcdef01', 'demo', NOW), DIGEST_ASK, NOW)
  const first = digestDraw(firstMirror, emptyQuestions())
  // The person answered in chat; the answered state is never observed before the next turn asks again.
  const secondMirror = digestAsk(answerTurns(firstMirror), DIGEST_ASK, NOW + 2)
  const second = digestDraw(secondMirror, first.ledger)
  assert.equal(second.ledger.records.find(one => one.id === first.card.ask.questionId)?.isUnresolved, false)
  assert.equal(second.retained.length, 1)
  assert.equal(second.retained[0]?.ask.questionId, second.card.ask.questionId)
  assert.equal(pressFrom(first, second.items).type, 'refuse')
  assert.equal(pressFrom(second, second.items).type, 'message')
})

test('the own pane refuses a press on a digest question whose step id is gone (#2106 guard)', () => {
  const firstMirror = digestAsk(emptyMirror('abcdef01', 'demo', NOW), DIGEST_ASK, NOW)
  const first = digestDraw(firstMirror, emptyQuestions())
  const second = digestDraw(digestAsk(firstMirror, DIGEST_ASK, NOW + 1), first.ledger)
  assert.notEqual(second.own?.key, first.own?.key)
  assert.equal(isSameAskDrawn(second.own, second.own), true)
  assert.equal(isSameAskDrawn(second.own, first.own), false)
})

test('a late digest keeps the waiting digest question\'s revision (#2106 guard)', () => {
  const firstMirror = digestAsk(emptyMirror('abcdef01', 'demo', NOW), DIGEST_ASK, NOW)
  const late = applyLateDigest({ ...firstMirror, replied: NOW + 1 }, { title: '', context: '', done: 'checked the cache', next: '', ask: DIGEST_ASK, why: '' }, NOW + 2, ZH_TW)
  const waiting = late.tasks.filter(task => task.waiting === 'you')
  assert.equal(waiting.length, 1)
  assert.equal(waiting[0]?.questionRevision, firstMirror.tasks[0]?.questionRevision)
  assert.equal(late.questionSequence, firstMirror.questionSequence)
})

// #2105: a question `markAsked` carries into a reused step's note. The board marks it
// (`carried`), and with no offered list of its own it is compared on every stamp: the shown
// line's list against the question's own. An agent's `options: []` ends at a rewording unless
// the same update refuses again. Each check renders all five surfaces.
const taskOf = (mirror) => mirror.tasks.find(one => one.id === '1') ?? mirror.tasks[0]
const lineOf = (mirror) => stepWords(taskOf(mirror), ZH_TW)
const SURFACES = ['own', 'filed', 'ledgerless', 'retained', 'preview']
const NAMES = { own: 'own pane', filed: 'file row', ledgerless: 'file row without a ledger', retained: 'retained card', preview: 'inbox preview' }
// `kind` with `options` on every surface; a reply carries the written refusal, any other kind none.
const shows = (mirror, kind, options = [], where = '') => {
  const surfaces = surfacesOf(mirror, lineOf(mirror))
  for (const one of SURFACES) {
    assert.equal(surfaces[one]?.kind, kind, `${where} ${NAMES[one]}`)
    assert.deepEqual(surfaces[one]?.options, options, `${where} ${NAMES[one]}`)
  }
  assert.equal(surfaces.block.includes('<!-- options=[] -->'), kind === 'reply', `${where} block refusal`)
  return surfaces
}
const update = (mirror, metadata, extra = {}) => applyTaskUpdate(mirror, { taskId: '1', ...extra, ...(metadata === undefined ? {} : { metadata }) }, NOW)
const reload = (mirror, subject = taskOf(mirror).subject) => fromTaskList(mirror, [{ id: '1', subject, status: taskOf(mirror).status, blockedBy: [] }], NOW)
// An answered `Postgres or SQLite?` step, closed on `question` (states A, K and S).
const closedOn = (question) => markAsked(markAnswered(applyTaskCreate(emptyMirror('abcdef01', 'demo', NOW), { subject: 'Postgres or SQLite?', metadata: { waiting: 'you' } }, '1', NOW)), question)
// A `Write the guide` step in progress, closed on `MySQL or MariaDB?` (state C).
const guideClosed = () => markAsked(applyTaskUpdate(applyTaskCreate(emptyMirror('abcdef01', 'demo', NOW), { subject: 'Write the guide' }, '1', NOW), { taskId: '1', status: 'in_progress' }, NOW), 'MySQL or MariaDB?')
// An agent-created step whose list the agent refused (state D).
const refusedStep = (subject, metadata = {}) => applyTaskCreate(emptyMirror('abcdef01', 'demo', NOW), { subject, metadata: { waiting: 'you', options: [], ...metadata } }, '1', NOW)
const isLineRefused = (mirror, where) => {
  assert.equal(taskOf(mirror).carried, true, `${where} carried`)
  assert.equal(taskOf(mirror).lineRefused, true, `${where} line refused`)
}

test('a refused carried question stays refused through a re-ask, a reload and rewordings that keep its line different (#2105)', () => {
  const a = closedOn('MySQL or MariaDB?')
  const b = update(a, { options: [] })
  // Row 1: the closing itself, a re-ask, a reload, a bare wait and a stated confirm.
  for (const [where, mirror] of [['A', a], ['When', closedOn('When will it land?')], ['re-ask', markAsked(a, 'MySQL or MariaDB?')], ['reload', reload(a)], ['wait', update(a, { waiting: 'you' })], ['confirm', update(a, { ask: 'confirm' })]]) {
    isLineRefused(mirror, where)
    shows(mirror, 'reply', [], where)
  }
  // Row 2: a note or a subject rewording that keeps the line's list different, from A and B.
  for (const [state, start] of [['A', a], ['B', b]]) {
    for (const [where, mirror] of [['note', update(start, { why: 'Redis or Memcached?' })], ['subject', update(start, undefined, { subject: 'Redis or Memcached?' })], ['reload', reload(start, 'Redis or Memcached?')]]) {
      isLineRefused(mirror, `${state} ${where}`)
      assert.equal(taskOf(mirror).optionsRefused, undefined, `${state} ${where}: the agent's refusal ended`)
      shows(mirror, 'reply', [], `${state} ${where}`)
    }
  }
  // Row 3: a confirm refused with options: [] ends at the rewording, and the line refuses.
  for (const [state, start] of [['A', a], ['K', closedOn('Deploy now?')]]) {
    const mirror = update(update(start, { ask: 'confirm', options: [] }), { why: 'Redis or Memcached?' })
    isLineRefused(mirror, state)
    shows(mirror, 'reply', [], state)
  }
})

test('a carried question stays refused after options: null, with any note or kind (#2105)', () => {
  const a = closedOn('MySQL or MariaDB?')
  const b = update(a, { options: [] })
  // Rows 4 and 5: the issue's report and its neighbours, then a reload and a re-ask.
  for (const [where, meta] of [['null', { options: null }], ['wait', { options: null, waiting: 'you' }], ['choose', { options: null, ask: 'choose' }], ['report', { why: 'Redis or Memcached?', options: null }], ['when', { why: 'When will it land?', options: null }]]) {
    const mirror = update(a, meta)
    isLineRefused(mirror, where)
    shows(mirror, 'reply', [], where)
  }
  const cleared = update(a, { options: null })
  shows(reload(cleared), 'reply', [], 'reload')
  shows(markAsked(cleared, 'MySQL or MariaDB?'), 'reply', [], 're-ask')
  // Row 6: a stated confirm is refused too, the own pane included.
  for (const [where, meta] of [['confirm', { options: null, ask: 'confirm' }], ['confirm note', { options: null, ask: 'confirm', why: 'Redis or Memcached?' }]]) {
    const mirror = update(a, meta)
    isLineRefused(mirror, where)
    shows(mirror, 'reply', [], where)
  }
  // Row 7: from the agent's own refusal on the carried row.
  for (const [where, meta] of [['B null', { options: null }], ['B note', { options: null, why: 'Redis or Memcached?' }], ['B choose', { options: null, ask: 'choose' }], ['B confirm', { options: null, ask: 'confirm' }]]) {
    const mirror = update(b, meta)
    isLineRefused(mirror, where)
    shows(mirror, 'reply', [], where)
  }
  // Row 8: an explicit list is offered whole, and clearing it refuses the line again.
  for (const [state, start] of [['A', a], ['B', b]]) {
    const listed = update(start, { options: ['A', 'B'] })
    assert.equal(taskOf(listed).carried, true, state)
    const surfaces = shows(listed, 'choose', ['A', 'B'], `${state} list`)
    assert.equal(surfaces.block.includes('<!-- options=["A","B"] -->'), true, state)
    const again = update(listed, { options: null })
    isLineRefused(again, `${state} cleared`)
    shows(again, 'reply', [], `${state} cleared`)
  }
})

test('a carried question is compared again after a subject or a note rewording (#2105)', () => {
  const a = closedOn('MySQL or MariaDB?')
  const b = update(a, { options: [] })
  for (const [state, start] of [['A', a], ['B', b]]) {
    // Row 9: the subject takes the new question and the note is cleared: the carry ends.
    const moved = update(start, { why: null }, { subject: 'Redis or Memcached?' })
    assert.equal(taskOf(moved).carried, undefined, state)
    shows(moved, 'choose', ['Redis', 'Memcached'], `${state} moved`)
    // Row 10: a subject whose list agrees with the note's, or that holds none.
    for (const subject of ['MySQL or MariaDB?', 'Write the guide']) {
      const mirror = update(start, undefined, { subject })
      assert.equal(taskOf(mirror).carried, true, `${state} ${subject}`)
      assert.equal(taskOf(mirror).lineRefused, undefined, `${state} ${subject}`)
      shows(mirror, 'choose', ['MySQL', 'MariaDB'], `${state} ${subject}`)
    }
    // Row 11: a confirmation in the note: neither reading binds, so they agree.
    const confirm = update(start, { why: 'Deploy now?' })
    assert.equal(taskOf(confirm).carried, true, state)
    shows(confirm, 'confirm', [], `${state} confirm`)
  }
})

test('a reload that rewords a carried step is compared again, and a cleared note ends the carry (#2105)', () => {
  const a = closedOn('MySQL or MariaDB?')
  const b = update(a, { options: [] })
  for (const [state, start] of [['A', a], ['B', b]]) {
    // Row 12: the note is cleared, so the carry ends and the words guess as on any step.
    const bare = update(start, { why: null })
    assert.equal(taskOf(bare).carried, undefined, state)
    shows(bare, 'choose', ['Postgres', 'SQLite'], `${state} bare`)
    // Row 13: a reload then rewords it.
    shows(reload(bare, 'Redis or Memcached?'), 'choose', ['Redis', 'Memcached'], `${state} bare reload`)
    // Row 15: a note added again is not carried.
    const noted = update(bare, { why: 'Redis or Memcached?' })
    assert.equal(taskOf(noted).carried, undefined, state)
    shows(noted, 'choose', ['Postgres', 'SQLite'], `${state} noted`)
    // Row 14: a reload that rewords the subject keeps the note and compares again.
    for (const subject of ['MySQL or MariaDB?', 'Write the guide']) {
      const mirror = reload(start, subject)
      assert.equal(taskOf(mirror).carried, true, `${state} ${subject}`)
      shows(mirror, 'choose', ['MySQL', 'MariaDB'], `${state} reload ${subject}`)
    }
  }
})

test('an explicit list on a carried question is offered whole through a rewording and a reload (#2105)', () => {
  const listedOn = (mirror, where) => {
    assert.equal(taskOf(mirror).carried, true, where)
    assert.equal(taskOf(mirror).lineRefused, undefined, where)
    const surfaces = shows(mirror, 'choose', ['A', 'B'], where)
    assert.equal(surfaces.block.includes('<!-- options=["A","B"] -->'), true, where)
  }
  // Row 16: a list given, with or without a rewording or a stated choice.
  for (const [state, start] of [['A', closedOn('MySQL or MariaDB?')], ['K', closedOn('Deploy now?')]]) {
    listedOn(update(start, { options: ['A', 'B'] }), `${state} given`)
    listedOn(update(start, { why: 'Redis or Memcached?', options: ['A', 'B'] }), `${state} reworded`)
    listedOn(update(start, { ask: 'choose', options: ['A', 'B'] }), `${state} choose`)
  }
  // Row 17: a list kept through a note rewording, a subject rewording and a reload.
  const kept = update(closedOn('MySQL or MariaDB?'), { options: ['A', 'B'] })
  listedOn(update(kept, { why: 'Redis or Memcached?' }), 'note')
  listedOn(update(kept, undefined, { subject: 'Redis or Memcached?' }), 'subject')
  listedOn(reload(kept, 'Redis or Memcached?'), 'reload')
})

test('a line refusal writes options=[] over a list the stated kind does not offer (#2105)', () => {
  // Row 18: a confirm with a kept list offers no list, so the line is compared and refused,
  // and the block writes the refusal instead of the list.
  const mirror = update(closedOn('MySQL or MariaDB?'), { ask: 'confirm', options: ['A', 'B'] })
  isLineRefused(mirror, 'confirm list')
  const surfaces = shows(mirror, 'reply', [], 'confirm list')
  assert.equal(surfaces.block.includes('<!-- options=["A","B"] -->'), false)
})

test('a carried question with no stored refusal is refused once its line comes to differ (#2105)', () => {
  // Row 19: after a confirmation closing, a why-only update.
  const k = closedOn('Deploy now?')
  for (const why of ['Tell me the cache to use', 'Redis or Memcached?']) {
    const mirror = update(k, { why })
    isLineRefused(mirror, why)
    shows(mirror, 'reply', [], why)
  }
  // Row 20: after a closing in the same words, a note or a subject rewording.
  const s = closedOn('Postgres or SQLite?')
  for (const [where, mirror] of [['note', update(s, { why: 'Redis or Memcached?' })], ['subject', update(s, undefined, { subject: 'Redis or Memcached?' })]]) {
    isLineRefused(mirror, where)
    shows(mirror, 'reply', [], where)
  }
  // Row 21: a step with no list gains one, by an update and by a reload.
  const c = guideClosed()
  for (const [where, mirror] of [['update', update(c, undefined, { subject: 'Postgres or SQLite?' })], ['reload', reload(c, 'Postgres or SQLite?')]]) {
    isLineRefused(mirror, where)
    shows(mirror, 'reply', [], where)
  }
})

test('an agent refusal ends at a rewording (#2105)', () => {
  // Row 22: an agent-created refusal, reworded by subject, note or reload.
  const plain = refusedStep('Postgres or SQLite?')
  const noted = refusedStep('Pick one', { why: 'Postgres or SQLite?' })
  for (const [where, mirror] of [['subject', update(plain, undefined, { subject: 'Redis or Memcached?' })], ['reload', reload(plain, 'Redis or Memcached?')], ['note', update(noted, { why: 'Redis or Memcached?' })]]) {
    assert.equal(taskOf(mirror).optionsRefused, undefined, where)
    shows(mirror, 'choose', ['Redis', 'Memcached'], where)
  }
  // Rows 23 to 25: the agent's refusal on a carried step without a list.
  const c = update(guideClosed(), { options: [] })
  assert.equal(taskOf(c).optionsRefused, true)
  const redis = update(c, { why: 'Redis or Memcached?' })
  assert.equal(taskOf(redis).carried, true)
  shows(redis, 'choose', ['Redis', 'Memcached'], 'note list')
  shows(update(c, { why: 'Deploy now?' }), 'confirm', [], 'note confirm')
  shows(update(c, undefined, { subject: 'Draft the guide' }), 'choose', ['MySQL', 'MariaDB'], 'subject')
  shows(reload(c, 'Draft the guide'), 'choose', ['MySQL', 'MariaDB'], 'reload')
})

test('a rewording that carries options: [] keeps the refusal for the new words (#2105)', () => {
  const b = update(closedOn('MySQL or MariaDB?'), { options: [] })
  const c = update(guideClosed(), { options: [] })
  const d = refusedStep('Postgres or SQLite?')
  // Row 26: the same update refuses again, whatever the new words.
  for (const [state, start] of [['B', b], ["C'", c], ['D', d]]) {
    for (const [where, extra, meta] of [['subject', { subject: 'Redis or Memcached?' }, { options: [] }], ['note', {}, { why: 'Redis or Memcached?', options: [] }], ['confirm', {}, { why: 'Deploy now?', options: [] }], ['cleared', {}, { why: null, options: [] }]]) {
      const mirror = update(start, meta, extra)
      assert.equal(taskOf(mirror).optionsRefused, true, `${state} ${where}`)
      shows(mirror, 'reply', [], `${state} ${where}`)
    }
  }
  // Row 27: no rewording keeps it.
  for (const [state, start] of [["C'", c], ['D', d]]) {
    for (const [where, mirror] of [['reload', reload(start)], ['other field', update(start, { command: 'npm test' })]]) {
      assert.equal(taskOf(mirror).optionsRefused, true, `${state} ${where}`)
      shows(mirror, 'reply', [], `${state} ${where}`)
    }
  }
  // Row 28: options: null clears it, and the words guess again.
  shows(update(d, { options: null }), 'choose', ['Postgres', 'SQLite'], 'D null')
  const freed = update(c, { options: null })
  assert.equal(taskOf(freed).carried, true)
  shows(freed, 'choose', ['MySQL', 'MariaDB'], "C' null")
  // Row 29: a rewording ends the agent's refusal, and the carried line refuses instead.
  const moved = update(c, undefined, { subject: 'Postgres or SQLite?' })
  assert.equal(taskOf(moved).optionsRefused, undefined)
  isLineRefused(moved, 'moved')
  shows(moved, 'reply', [], 'moved')
})

test('a confirm refused with options: [] shows confirm after a rewording (#2105)', () => {
  // Row 30: an agent-created confirm.
  const d = refusedStep('Deploy now?', { ask: 'confirm' })
  shows(d, 'reply', [], 'refused')
  shows(update(d, undefined, { subject: 'Ship it now?' }), 'confirm', [], 'subject')
  shows(reload(d, 'Ship it now?'), 'confirm', [], 'reload')
  // Row 31: on a carried row, the readings agree.
  for (const [state, start, why] of [['A', closedOn('MySQL or MariaDB?'), 'Deploy now?'], ['K', closedOn('Deploy now?'), 'Ship it now?']]) {
    const mirror = update(update(start, { ask: 'confirm', options: [] }), { why })
    assert.equal(taskOf(mirror).carried, true, state)
    shows(mirror, 'confirm', [], state)
  }
})

test('a carried question on a step without a list keeps its own choices (#2105)', () => {
  const c = guideClosed()
  // Row 32: the closing itself, a cleared list and a reworded note.
  for (const [where, mirror, options] of [
    ['closing', c, ['MySQL', 'MariaDB']],
    ['null', update(c, { options: null }), ['MySQL', 'MariaDB']],
    ['null choose', update(c, { options: null, ask: 'choose' }), ['MySQL', 'MariaDB']],
    ['note', update(c, { why: 'Redis or Memcached?' }), ['Redis', 'Memcached']],
    ['note null', update(c, { why: 'Redis or Memcached?', options: null }), ['Redis', 'Memcached']],
    ['reload', reload(c, 'Draft the guide'), ['MySQL', 'MariaDB']],
  ]) {
    assert.equal(taskOf(mirror).carried, true, where)
    shows(mirror, 'choose', options, where)
  }
  // Row 33: a stated confirm shows as on main, surface by surface.
  for (const [where, meta, ownOptions] of [['null confirm', { options: null, ask: 'confirm' }, ['MySQL', 'MariaDB']], ['list confirm', { ask: 'confirm', options: ['A', 'B'] }, ['A', 'B']]]) {
    const mirror = update(c, meta)
    assert.equal(taskOf(mirror).carried, true, where)
    const surfaces = surfacesOf(mirror, lineOf(mirror))
    assert.equal(surfaces.own.kind, 'confirm', where)
    assert.deepEqual(surfaces.own.options, ownOptions, where)
    for (const one of SURFACES.slice(1)) {
      assert.equal(surfaces[one]?.kind, 'choose', `${where} ${NAMES[one]}`)
      assert.deepEqual(surfaces[one]?.options, ['MySQL', 'MariaDB'], `${where} ${NAMES[one]}`)
    }
    assert.equal(surfaces.block.includes('<!-- options='), false, where)
  }
  // Row 34: a confirmation in the note, and a subject list with the note cleared.
  const confirm = update(c, { why: 'Deploy now?' })
  assert.equal(taskOf(confirm).carried, true)
  shows(confirm, 'confirm', [], 'confirm')
  shows(update(c, { why: null }, { subject: 'Postgres or SQLite?' }), 'choose', ['Postgres', 'SQLite'], 'moved')
  shows(reload(update(c, { why: null }), 'Postgres or SQLite?'), 'choose', ['Postgres', 'SQLite'], 'cleared reload')
})

test('closing questions that need no refusal keep what they show, and the carry ends with the wait (#2105)', () => {
  // Row 35: a confirmation closing, then a cleared list; and from A a confirm note.
  const k = closedOn('Deploy now?')
  assert.equal(taskOf(k).carried, true)
  shows(k, 'confirm', [], 'K')
  shows(update(k, { options: null }), 'confirm', [], 'K null')
  shows(update(closedOn('MySQL or MariaDB?'), { why: 'Deploy now?', options: null, ask: 'confirm' }), 'confirm', [], 'A confirm')
  // Row 36: a closing in the answered words.
  const s = closedOn('Postgres or SQLite?')
  assert.equal(taskOf(s).carried, true)
  shows(s, 'choose', ['Postgres', 'SQLite'], 'S')
  shows(update(s, { options: null }), 'choose', ['Postgres', 'SQLite'], 'S null')
  // Row 37: no step to reuse, so the auto-question step is never carried.
  const auto = markAsked(emptyMirror('abcdef01', 'demo', NOW), 'MySQL or MariaDB?')
  assert.equal(auto.tasks[0]?.carried, undefined)
  shows(auto, 'choose', ['MySQL', 'MariaDB'], 'auto')
  // Row 38: the wait ends, and a later wait is not carried.
  const a = closedOn('MySQL or MariaDB?')
  for (const [where, ended] of [['answered', clearAsked(a)], ['waiting null', update(a, { waiting: null })]]) {
    assert.equal(taskOf(ended).carried, undefined, where)
    assert.equal(taskOf(ended).lineRefused, undefined, where)
    shows(update(ended, { waiting: 'you' }), 'choose', ['Postgres', 'SQLite'], `${where} wait`)
    shows(update(ended, { waiting: 'you', why: 'Redis or Memcached?' }), 'choose', ['Postgres', 'SQLite'], `${where} wait note`)
  }
})

test('a carried question keeps its mark through a wait on a run (#2105)', () => {
  // Row 39 (review round 1): a wait on a run keeps the note, so the mark stays with it,
  // and the wait that comes back to the person compares the line again.
  const a = closedOn('MySQL or MariaDB?')
  const run = update(a, { waiting: 'run' })
  assert.equal(taskOf(run).carried, true)
  const back = update(run, { waiting: 'you' })
  isLineRefused(back, 'back')
  shows(back, 'reply', [], 'back')
  // With the note cleared on the way, the carry ends as row 12 says.
  const bare = update(update(a, { waiting: 'run', why: null }), { waiting: 'you' })
  assert.equal(taskOf(bare).carried, undefined)
  shows(bare, 'choose', ['Postgres', 'SQLite'], 'bare')
})

test('an older answered digest step never closes a later same-word question that left its block unanswered (#2106)', () => {
  // The first asking answered and kept as a done step, the second asking waiting: both carry tokens.
  const firstMirror = digestAsk(emptyMirror('abcdef01', 'demo', NOW), DIGEST_ASK, NOW)
  const bothMirror = digestAsk(answerTurns(firstMirror), DIGEST_ASK, NOW + 1)
  const both = digestDraw(bothMirror, emptyQuestions())
  const secondId = both.card?.ask.questionId
  assert.equal(both.ledger.records.find(one => one.id === secondId)?.isUnresolved, true)
  // The next turn sums up with no question: the waiting step leaves the block unanswered, the done step stays.
  const dropped = applyDigest(bothMirror, { title: '', context: '', done: '', next: '', ask: '', why: '' }, NOW + 2)
  assert.equal(dropped.tasks.some(task => task.status === 'completed' && task.subject.startsWith(DIGEST_ASK) && questionToken(task) !== ''), true)
  assert.equal(dropped.tasks.some(task => task.waiting === 'you'), false)
  const after = digestDraw(dropped, both.ledger)
  // The second asking stays open, kept as a retained card: the answered first is no new asking.
  assert.equal(after.ledger.records.find(one => one.id === secondId)?.isUnresolved, true)
  assert.equal(after.retained.some(one => one.ask.questionId === secondId), true)
})

// #2502: a turn that only reports another session's question, quoted in 「」, must not put that
// question on this session's own task, even when the summarizer drops the quote marks. The code
// drops an ASK only in a plain case; any doubt keeps it (#2510 design call).
const TOLD_REPLY = 'Antigravity 與 Code tab a 都 PASS。\n\nCode tab b 正在等「Red or blue?」出現在看板上。'
const TOLD_DIGEST = 'TITLE: Code tab測試對話\nCONTEXT: 端對端測試\nDONE: 記錄Antigravity與Code tab a的PASS結果\nNEXT: 等 Code tab b 的問題\nASK: 看板上的 Red or blue? 等你回答'
const toldAsk = (ask, reply) => parseDigest(`TITLE: t\nASK: ${ask}`, reply)?.ask
const toldWhy = (ask, reply) => parseDigest(`TITLE: t\nASK: ${ask}`, reply)?.why

test('a summary ASK naming a question the reply only quotes adds no question step (#2502)', () => {
  assert.equal(lastQuestion(TOLD_REPLY), null)
  const parsed = parseDigest(TOLD_DIGEST, TOLD_REPLY)
  assert.notEqual(parsed, null)
  assert.equal(parsed.ask, '')
  assert.equal(parsed.done, '記錄Antigravity與Code tab a的PASS結果')
  const mirror = applyDigest(emptyMirror('abcdef01', 'demo', NOW), withReplyQuestion(parsed, lastQuestion(TOLD_REPLY)), NOW)
  assert.equal(mirror.tasks.some(task => task.waiting === 'you'), false)
  // Rule B reads the question after the label, and a structured ASK the same way.
  assert.equal(toldWhy('回答顏色 — 看板上的 Red or blue? 等你回答', TOLD_REPLY), '')
  assert.equal(toldAsk('{"question":"Red or blue?"}', 'The test displayed 「Red or blue?」 successfully.'), '')
  // The reply asks itself: kept.
  assert.equal(toldAsk('Red or blue?', 'Code tab b 正在等「Red or blue?」。\n\nRed or blue?'), 'Red or blue?')
  // A request word anywhere in the reply keeps it, whoever the request names.
  for (const reply of ['Done.Please answer “Red or blue?” before I continue.', 'The other session asked “Red or blue?”. Please answer “Red or blue?” before continuing.', 'Code tab b says: please answer “Red or blue?”', 'Code tab b 等你回答「Red or blue?」。', '另一個 session 問我：請選「Red or blue?」', 'Reply with “Red or blue?” to continue.', '回覆「Red or blue?」後我繼續。', '回复「Red or blue?」后我继续。']) {
    assert.equal(lastQuestion(reply), null)
    assert.equal(toldAsk('Red or blue?', reply), 'Red or blue?')
  }
  assert.equal(toldAsk('Deploy or wait?', 'Please answer for the “production” environment: “Deploy or wait?”'), 'Deploy or wait?')
  // The quoted question must sit in the ASK as whole words.
  assert.equal(toldAsk('Should I book the room?', 'The dialog said "OK?" and closed. I booked nothing.'), 'Should I book the room?')
  assert.equal(toldAsk('Read the BOOK? Or not', 'The dialog said "OK?" and closed.'), 'Read the BOOK? Or not')
  // Only the end the summarizer saw counts: a quote outside it does not drop the ASK.
  assert.equal(toldAsk('Red or blue?', `Code tab b 正在等「Red or blue?」。${'x'.repeat(3100)}`), 'Red or blue?')
  // A link's own question mark is no question.
  const review = 'Review https://example.test/?p=1'
  assert.equal(toldAsk(review, review), review)
})

test('a summary ASK whose question mark sits inside a quote after other words adds no question step (#2502)', () => {
  assert.equal(toldAsk('Code tab b 在等「Red or blue?」'), '')
  // A quote that wraps the whole question still asks, and a request word keeps a quoted one.
  assert.equal(toldAsk('「memory or disk?」'), '「memory or disk?」')
  for (const asked of ['Please answer “Red or blue?” before I continue.', "Please answer 'Red or blue?' before I continue.", 'Code tab b is waiting for you to answer “Red or blue?”.', 'Please answer “Ready?” when you can; Code tab b is waiting for “Red or blue?”', 'Respond with “Red or blue?” to continue.', '回應「Red or blue?」後我繼續。', '回应「Red or blue?」后我继续。']) {
    assert.notEqual(toldAsk(asked, asked), '')
  }
  // The label is never read: a quote there leaves the real question.
  assert.equal(toldWhy('b 在等「Red or blue?」 — Should I answer it for you?'), 'Should I answer it for you?')
  // Even when the label's quote holds the only question mark: the label alone would drop the ASK.
  assert.equal(toldWhy('b 在等「Red or blue?」 — Book the room now'), 'Book the room now')
  // Brackets, a step marker and a link keep the question (#2514 review cases).
  assert.equal(toldAsk('Ship it (or wait?) — CI has passed'), 'Ship it (or wait?)')
  assert.equal(toldAsk('Which one (A or B?) should I pick'), 'Which one (A or B?) should I pick')
  assert.equal(toldAsk('哪個（紅色或藍色？）比較好'), '哪個（紅色或藍色？）比較好')
  assert.equal(toldAsk('- [?] Confirm deployment'), '- [?] Confirm deployment')
  assert.equal(toldAsk('Review https://example.com/report?id=12'), 'Review https://example.com/report?id=12')
})

test('every digest prompt says a reported question is no ASK and an unfinished turn has no DONE (#2502)', () => {
  const prompts = [[EN, 'a question it reports from another session, tool, dialog or test is -', 'or nothing new finished'], [ZH_TW, '轉述別的 session、工具、對話框或測試的問題寫 -', '或沒有新做完的事就寫 -'], [ZH_CN, '转述别的 session、工具、对话框或测试的问题写 -', '或没有新做完的事就写 -']]
  for (const [strings, ask, done] of prompts) {
    const prompt = strings.digestPrompt('goal', 'prompt', 'reply', 'title', 'context', '- [ ] step')
    assert.match(prompt, /^ASK: /m)
    assert.ok(prompt.split('\n').some(line => line.startsWith('ASK: ') && line.includes(ask)), ask)
    assert.ok(prompt.split('\n').some(line => line.startsWith('DONE: ') && line.includes(done)), done)
  }
})

test('a summary that finishes the same step as the last one does not write it twice in a row (#2502)', () => {
  const parsed = parseDigest(TOLD_DIGEST.replace(/\nASK:.*$/, ''))
  const once = applyDigest(emptyMirror('abcdef01', 'demo', NOW), parsed, NOW)
  assert.equal(once.tasks.filter(task => task.status === 'completed').length, 1)
  const twice = applyDigest(once, parsed, NOW + 1)
  const done = mirror => mirror.tasks.filter(task => task.status === 'completed').map(task => task.subject)
  assert.deepEqual(done(twice), ['記錄Antigravity與Code tab a的PASS結果'])
  // An untitled summary is the same work too.
  assert.deepEqual(done(applyDigest(twice, { ...parsed, title: '' }, NOW + 2)), ['記錄Antigravity與Code tab a的PASS結果'])
  // A different finished step still joins, and the same step again after other work is its own.
  const third = applyDigest(twice, { ...parsed, done: '回報結果' }, NOW + 2)
  assert.deepEqual(done(applyDigest(third, parsed, NOW + 3)), ['記錄Antigravity與Code tab a的PASS結果', '回報結果', '記錄Antigravity與Code tab a的PASS結果'])
  // The same words finished under another task's title are a step of their own.
  const ran = applyDigest(emptyMirror('abcdef01', 'demo', NOW), { title: 'Fix export', context: '', done: 'Ran tests', next: '', ask: '', why: '' }, NOW)
  assert.deepEqual(done(applyDigest(ran, { title: 'Speed up import', context: '', done: 'Ran tests', next: '', ask: '', why: '' }, NOW + 1)), ['Ran tests', 'Ran tests'])
})

// The pane reads the words the agent wrote; every other board reads the block's line, split at its first ` — `, and may
// write it into a block again. Marks a person or an agent can leave anywhere in the words must not make them disagree.
test('a short list after a colon gives the same buttons on every board, wherever a mark stands in it (#2676)', () => {
  const marks = ['#', '# ', ' ', '  ', '\n', '\t', ' — ', '—', '<!--', '-->', '"', '“', '(', '?', '.', ':', ',', ' or ', '\u00a0', '\u3000', 'x'.repeat(100)]
  const optionsOf = (subject, note) => guessBinding('', subject, note)?.options ?? []
  const filed = (subject, note) => splitStepText(stepWords({ subject, why: note, status: 'waiting', blocked: null }).trim())
  const texts = [['Pick a layout: A, B or C?', ''], ['Pick a layout: A, B or C?', 'the site needs it'], ['Decide the look', 'Which layout: red, blue or green?'], ['Decide the look — Pick one: x, y or z?', '']]
  let threes = 0
  for (const [subject, note] of texts) {
    for (const [words, build] of [[subject, one => [one, note]], [note, one => [subject, one]]]) {
      for (let at = 0; at <= words.length; at += 1) {
        for (const mark of ['', ...marks]) {
          const [s, n] = build(words.slice(0, at) + mark + words.slice(at))
          const pane = optionsOf(s, n)
          // Words with no such list keep what they had, and there the boards may already differ.
          const file = filed(s, n)
          const read = optionsOf(file.text, file.note)
          if (pane.length !== 3 && read.length !== 3) continue
          threes += 1
          const again = filed(file.text, file.note)
          assert.deepEqual([read, optionsOf(again.text, again.note)], [pane, pane], JSON.stringify([s, n]))
        }
      }
    }
  }
  assert.ok(threes > 1000, String(threes))
})

test('a short list after a colon keeps its three buttons when it is carried in a note, and a note or a lead-in that says something else still decides (#2676)', () => {
  const asked = 'Pick a layout: A, B or C?'
  const step = { id: '1', subject: 'Set layout', status: 'in_progress', activeForm: '', waiting: 'you', why: asked, ask: null, options: [], blocked: null, blockedBy: [], command: null, link: null, questionRevision: '1' }
  assert.deepEqual(stampGuessed({ ...step, carried: true }).guessed?.options, ['A', 'B', 'C'])
  // The step's own list is never offered for the question carried in its note.
  assert.deepEqual(stampGuessed({ ...step, subject: asked, why: 'Anything else?', carried: true }).guessed?.options, [])
  const read = (subject, note) => { const { kind, options } = askOf(subject, note, { guessed: guessBinding('', subject, note) }); return [kind, options] }
  for (const note of ['(Can I use B?)', '(Check the preview)']) assert.deepEqual(read(asked, note), read('Set layout', note), note)
  assert.deepEqual(read('Which color: say, red or blue?', ''), ['choose', ['red', 'blue']])
  for (const note of ['#', '# # —', '# # # —', '— —']) {
    const once = splitStepText(stepWords({ subject: asked, why: note, status: 'waiting', blocked: null }).trim())
    const twice = splitStepText(stepWords({ subject: once.text, why: once.note, status: 'waiting', blocked: null }).trim())
    assert.deepEqual([read(asked, note), read(once.text, once.note), read(twice.text, twice.note)], Array(3).fill(['choose', ['A', 'B', 'C']]), note)
  }
})
