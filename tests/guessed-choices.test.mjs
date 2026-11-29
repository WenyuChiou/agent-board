import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

const loader = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(new URL('../hooks/', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return next(`${specifier}.ts`, context)
  return next(specifier, context)
} })
const { askOf, guessBinding } = await import('../hooks/ask.ts')
const { applyTaskCreate, applyTaskUpdate, applyTodoWrite, emptyMirror, questionToken } = await import('../hooks/mirror.ts')
const { applyDigest } = await import('../hooks/digest.ts')
const { emptyQuestions, observeQuestions } = await import('../hooks/questions.ts')
const { parseProgress } = await import('../hooks/parse.ts')
const { buildView } = await import('../hooks/view.ts')
const { ZH_TW } = await import('../hooks/i18n.ts')
loader.deregister()

const NOW = Date.parse('2026-11-29T08:00:00Z')
const asked = (mirror, id, subject, why) => applyTaskCreate(mirror, { subject, metadata: { waiting: 'you', ...(why === undefined ? {} : { why }) } }, id, NOW)

test('a subject-only TaskUpdate drops guessed buttons under the new words (#1500)', () => {
  const created = asked(emptyMirror('abcdef01', 'demo', NOW), '1', 'Postgres or SQLite?')
  assert.deepEqual(created.tasks[0]?.guessed, { producer: questionToken(created.tasks[0]), subject: 'Postgres or SQLite?', note: '', options: ['Postgres', 'SQLite'] })
  const updated = applyTaskUpdate(created, { taskId: '1', subject: 'MySQL or MariaDB?' }, NOW)
  const task = updated.tasks[0]
  assert.deepEqual(task?.guessed, { producer: questionToken(task), subject: 'MySQL or MariaDB?', note: '', options: ['MySQL', 'MariaDB'] })
  assert.deepEqual(askOf(task.subject, task.why ?? '', { guessed: task.guessed, producer: questionToken(task) }).options, ['MySQL', 'MariaDB'])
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
  const mirror = applyDigest(emptyMirror('abcdef01', 'demo', NOW), { title: '', context: '', done: '', next: '', ask: 'memory or disk?', why: 'memory or disk?' }, NOW)
  const step = mirror.tasks.find(task => task.waiting === 'you')
  assert.deepEqual(step?.guessed, { producer: '', subject: 'memory or disk?', note: 'memory or disk?', options: ['memory', 'disk'] })
  assert.deepEqual(askOf(step.subject, step.why ?? '', { guessed: step.guessed, producer: questionToken(step) }), { kind: 'choose', options: ['memory', 'disk'], command: null, link: null })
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

test('an explicit list always suppresses a guessed binding, including a refused one', () => {
  const guessed = { producer: '', subject: 'Pick', note: 'Postgres or SQLite?', options: ['Postgres', 'SQLite'] }
  assert.deepEqual(askOf('Pick', 'Postgres or SQLite?', { options: ['A', 'B'], guessed }).options, ['A', 'B'])
  assert.deepEqual(askOf('Pick', 'Postgres or SQLite?', { options: [], guessed }), { kind: 'reply', options: [], command: null, link: null })
})
