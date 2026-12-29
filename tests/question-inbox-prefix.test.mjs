import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

const loader = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(new URL('../hooks/', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return next(`${specifier}.ts`, context)
  return next(specifier, context)
} })
const { parseProgress } = await import('../hooks/parse.ts')
const questionsMod = await import('../hooks/questions.ts')
const { emptyQuestions, isTurnRecorded, observeQuestions, questionScope } = questionsMod
const { buildView } = await import('../hooks/view.ts')
const { STRINGS } = await import('../hooks/strings.ts')
loader.deregister()

const NOW = Date.parse('2026-10-16T12:00:00Z')
const SHORT = 'a1b2c3d4'
const SESSION_A = `${SHORT}-person-a`
const SESSION_B = `${SHORT}-person-b`

const inboxTurn = (session, text = 'Ship now?', at = NOW, revision = session) => ({
  project: 'demo',
  agent: 'codex',
  id: SHORT,
  ...(session === undefined ? {} : { session }),
  text,
  isQuestion: true,
  at,
  sourceAt: at,
  sourceRevisions: [revision],
})

const blockOf = ({ session = SESSION_B, state = 'done', step = '- [x] Ship now?', updated = NOW + 1000, title = 'Peer work' } = {}) =>
  `## demo\n<!-- auto session=${SHORT} agent=codex state=${state} updated=${new Date(updated).toISOString()} resume=${session} -->\n### ${title}\n${step}\n<!-- /auto session=${SHORT} -->\n`

test('two full sessions sharing an eight-character prefix keep separate open inbox questions in any order (#2703)', () => {
  const turnA = inboxTurn(SESSION_A, 'Ship now?', NOW, 'rev-a')
  const turnB = inboxTurn(SESSION_B, 'Ship now?', NOW + 100, 'rev-b')
  const expectedScopes = [
    questionScope('demo', 'codex', SESSION_A),
    questionScope('demo', 'codex', SESSION_B),
  ].sort()

  // Together in one pass
  const together = observeQuestions(emptyQuestions(), [], null, [], NOW + 200, true, 'both', undefined, [turnA, turnB]).ledger
  assert.equal(together.records.filter(r => r.isUnresolved).length, 2)
  assert.deepEqual(together.records.map(r => r.scope).sort(), expectedScopes)
  assert.equal(isTurnRecorded(together, turnA), true)
  assert.equal(isTurnRecorded(together, turnB), true)
  assert.equal(buildView([], [], null, NOW + 200, 0, {}, STRINGS.en, [], {}, together, undefined, [turnA, turnB]).waiting.length, 2)

  // First then second (both with [turnB] and [turnA, turnB] on pass 2)
  for (const secondPending of [[turnB], [turnA, turnB]]) {
    const first = observeQuestions(emptyQuestions(), [], null, [], NOW, true, 'p1', undefined, [turnA]).ledger
    const second = observeQuestions(first, [], null, [], NOW + 200, true, 'p2', undefined, secondPending).ledger
    assert.equal(second.records.filter(r => r.isUnresolved).length, 2)
    assert.deepEqual(second.records.map(r => r.scope).sort(), expectedScopes)
    assert.equal(isTurnRecorded(second, turnA), true)
    assert.equal(isTurnRecorded(second, turnB), true)
    assert.equal(buildView([], [], null, NOW + 200, 0, {}, STRINGS.en, [], {}, second, undefined, [turnA, turnB]).waiting.length, 2)
  }

  // Second then first
  const firstB = observeQuestions(emptyQuestions(), [], null, [], NOW + 100, true, 'p1b', undefined, [turnB]).ledger
  const secondA = observeQuestions(firstB, [], null, [], NOW + 200, true, 'p2a', undefined, [turnA]).ledger
  assert.equal(secondA.records.filter(r => r.isUnresolved).length, 2)
  assert.deepEqual(secondA.records.map(r => r.scope).sort(), expectedScopes)
  assert.equal(isTurnRecorded(secondA, turnA), true)
  assert.equal(isTurnRecorded(secondA, turnB), true)
  assert.equal(buildView([], [], null, NOW + 200, 0, {}, STRINGS.en, [], {}, secondA, undefined, [turnA, turnB]).waiting.length, 2)
})

test('an answer from one full session closes only its own inbox question (#2703)', () => {
  const turnA = inboxTurn(SESSION_A, 'Ship now?', NOW, 'rev-a')
  const turnB = inboxTurn(SESSION_B, 'Ship now?', NOW + 100, 'rev-b')
  const open = observeQuestions(emptyQuestions(), [], null, [], NOW + 200, true, 'both', undefined, [turnA, turnB]).ledger
  assert.equal(open.records.filter(r => r.isUnresolved).length, 2)

  // Answer from session A closes only A
  const answerA = { agent: 'codex', id: SHORT, session: SESSION_A, event: 'turn', at: NOW + 1000 }
  const afterA = observeQuestions(open, [], null, [], NOW + 1000, true, 'ans-a', undefined, [turnA, turnB], [answerA]).ledger
  assert.equal(afterA.records.find(r => r.scope === questionScope('demo', 'codex', SESSION_A))?.isUnresolved, false)
  assert.equal(afterA.records.find(r => r.scope === questionScope('demo', 'codex', SESSION_B))?.isUnresolved, true)
  const shownA = buildView([], [], null, NOW + 1000, 0, {}, STRINGS.en, [], {}, afterA, undefined, [turnA, turnB])
  assert.equal(shownA.waiting.length, 1)
  assert.equal(shownA.waiting[0]?.questionId, afterA.records.find(r => r.scope === questionScope('demo', 'codex', SESSION_B))?.id)

  // Answer from session B closes only B
  const answerB = { agent: 'codex', id: SHORT, session: SESSION_B, event: 'turn', at: NOW + 1000 }
  const afterB = observeQuestions(open, [], null, [], NOW + 1000, true, 'ans-b', undefined, [turnA, turnB], [answerB]).ledger
  assert.equal(afterB.records.find(r => r.scope === questionScope('demo', 'codex', SESSION_A))?.isUnresolved, true)
  assert.equal(afterB.records.find(r => r.scope === questionScope('demo', 'codex', SESSION_B))?.isUnresolved, false)
  const shownB = buildView([], [], null, NOW + 1000, 0, {}, STRINGS.en, [], {}, afterB, undefined, [turnA, turnB])
  assert.equal(shownB.waiting.length, 1)
  assert.equal(shownB.waiting[0]?.questionId, afterB.records.find(r => r.scope === questionScope('demo', 'codex', SESSION_A))?.id)
})

test('an inbox report without a full session id is still found and answered by its short id (#2703)', () => {
  const legacyTurn = inboxTurn(undefined, 'Legacy ask?', NOW, 'rev-legacy')
  const open = observeQuestions(emptyQuestions(), [], null, [], NOW, true, 'legacy', undefined, [legacyTurn]).ledger
  assert.equal(open.records.length, 1)
  assert.equal(open.records[0]?.scope, questionScope('demo', 'codex', SHORT))
  assert.equal(open.records[0]?.isUnresolved, true)
  assert.equal(isTurnRecorded(open, legacyTurn), true)
  assert.equal(buildView([], [], null, NOW, 0, {}, STRINGS.en, [], {}, open, undefined, [legacyTurn]).waiting.length, 1)

  const answer = { agent: 'codex', id: SHORT, event: 'turn', at: NOW + 1000 }
  const closed = observeQuestions(open, [], null, [], NOW + 1000, true, 'legacy-ans', undefined, [], [answer]).ledger
  assert.equal(closed.records[0]?.isUnresolved, false)
})

test('a ticked-off question on a same-prefix peer block does not close or discard another session\'s inbox question (#2703)', () => {
  const turnA = inboxTurn(SESSION_A, 'Ship now?', NOW + 2000, 'rev-a')
  const turnB = inboxTurn(SESSION_B, 'Ship now?', NOW, 'rev-b')
  assert.equal(typeof questionsMod.isPendingAnsweredByBlock, 'function')

  for (const state of ['done', 'waiting', 'ended']) {
    const ticked = parseProgress(blockOf({ session: SESSION_B, state, step: '- [x] Ship now?', updated: NOW + 1000 }))
    assert.equal(questionsMod.isPendingAnsweredByBlock(ticked, turnA), false, `peer block (${state}) must not discard turnA`)
    assert.equal(questionsMod.isPendingAnsweredByBlock(ticked, turnB), true, `own block (${state}) discards turnB`)

    const observed = observeQuestions(emptyQuestions(), ticked, null, [], NOW + 2000, true, `peer-${state}`, undefined, [turnA]).ledger
    const recordA = observed.records.find(r => r.source?.kind === 'inbox')
    assert.ok(recordA, `session A gets an inbox record alongside peer block (${state})`)
    assert.equal(recordA.scope, questionScope('demo', 'codex', SESSION_A))
    assert.equal(recordA.isUnresolved, true)
    const shown = buildView(ticked, [], null, NOW + 2000, 0, {}, STRINGS.en, [], {}, observed, undefined, [turnA])
    assert.ok(shown.waiting.some(item => item.questionId === recordA.id), `session A question stays open in view (${state})`)
  }

  // Block B previously asked Ship now? then ticked it off; Session A's inbox ask still stays open.
  const askedB = parseProgress(blockOf({ session: SESSION_B, state: 'waiting', step: '- [?] Ship now?', updated: NOW }))
  const beforeTick = observeQuestions(emptyQuestions(), askedB, null, [], NOW, true, 'b-ask', undefined, []).ledger
  const tickedB = parseProgress(blockOf({ session: SESSION_B, state: 'done', step: '- [x] Ship now?', updated: NOW + 1000 }))
  const afterTick = observeQuestions(beforeTick, tickedB, null, [], NOW + 1000, true, 'b-tick', undefined, []).ledger
  const withA = observeQuestions(afterTick, tickedB, null, [], NOW + 2000, true, 'a-after-b', undefined, [turnA]).ledger
  const recA = withA.records.find(r => r.source?.kind === 'inbox')
  assert.ok(recA)
  assert.equal(recA.scope, questionScope('demo', 'codex', SESSION_A))
  assert.equal(recA.isUnresolved, true)
  const shownAfter = buildView(tickedB, [], null, NOW + 2000, 0, {}, STRINGS.en, [], {}, withA, undefined, [turnA])
  assert.ok(shownAfter.waiting.some(item => item.questionId === recA.id))
})
