// The closed questions' month file (#417, step 2): which records are closed and may move, their short form,
// the month file, and the plan of one move. The module is pure, so each case here hands it made-up data and
// plays the plan's steps against an in-memory folder; no file of a real home is read or written.
// The module is loaded inside each test, so a missing module fails that test alone.
import { registerHooks } from 'node:module'
import assert from 'node:assert/strict'
import { test } from 'node:test'

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error
    return next(`${specifier}.ts`, context)
  }
} })

const load = async () => ({
  ...await import('../hooks/question-closed.ts'),
  ...await import('../hooks/questions.ts'),
  ...await import('./fixtures/question-files.ts'),
  ...await import('../hooks/parse.ts'),
  ...await import('../hooks/view.ts'),
  ...await import('../hooks/i18n.ts'),
  ...await import('../hooks/sha256.ts'),
})

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse('2026-12-21T12:00:00Z')
const PATH = 'progress.md'
const token = (m, n) => `${m.sha256(`task-${n}`)}:1`
const file = (m, steps, at = NOW) =>
  `## demo\n<!-- auto session=a1b2c3d4 agent=codex state=waiting updated=${new Date(at).toISOString()} dir=${encodeURIComponent('/work/demo')} -->\n### Ship\n${steps}\n<!-- /auto session=a1b2c3d4 -->\n`
const observe = (m, ledger, text, at = NOW, proofs = { retired: [], consumed: [] }) => m.observeQuestions(ledger, m.parseProgress(text), null, [], at, true, 'inc', proofs)
const viewOf = (m, ledger, text) => m.buildView(m.parseProgress(text), [], null, NOW, 0, {}, m.ZH_TW, [], {}, ledger, { retired: [], consumed: [] }, [], new Set())
const options = (m, over = {}) => ({ asked: new Set(), retired: new Set(), isUnansweredMoved: false, ...over })

// An answered question with a producer token: whole, with everything a short form drops.
// Its source names the asking session's full id, which a short form needs to keep its answer apart from a same-prefix peer's.
const named = (m, n) => ({ ...m.question(n).source, data: JSON.stringify({ auto: { session: `syn${n}`, agent: 'codex', state: 'waiting', updated: NOW, resume: `resume-id-of-session-${n}`, dir: null, pr: null, ci: null }, steps: ['waiting'] }) })
const answered = (m, n, days, over = {}) => m.question(n, {
  isUnresolved: false, isWaiting: false, isPresent: false, firstObserved: NOW - days * DAY, resolvedAt: NOW - (days - 1) * DAY,
  producer: token(m, n), options: ['yes', 'no'], guessed: { producer: '', subject: 'S', note: '', options: ['yes', 'no'] }, producerSources: ['{"turn":1}'],
  source: named(m, n), ...over,
})
// A resolved question with no token: it leaves only when its retired proof exists.
const plain = (m, n, days) => m.question(n, { isUnresolved: false, isWaiting: false, isPresent: false, firstObserved: NOW - days * DAY, resolvedAt: NOW - (days - 1) * DAY })
const gone = (m, n, days, over = {}) => m.question(n, { isWaiting: false, isPresent: false, firstObserved: NOW - days * DAY, ...over })
const open = (m, n, days) => m.question(n, { firstObserved: NOW - days * DAY })
const retiredOf = (m, ...records) => new Set(records.map(record => m.sha256(record.id)))
const copiesOf = (m, ...records) => records.flatMap((record, at) => [
  m.held(m.reopened(record), 'unresolved', NOW - 9 * DAY + at),
  ...(record.isUnresolved === false ? [m.held(record, 'resolved', NOW - 8 * DAY + at)] : []),
])

// The folder, in memory, and the plan's three steps against it.
const makeDisk = (m, records, copies, files = [], legacy = {}) => ({
  ledger: { ...m.ledgerOf(...records), legacy },
  captures: new Map(copies.map(one => [one.hash, one])),
  files: new Map(files.map(one => [one.name, one.text])),
})
const planOf = (m, disk, over = {}) => m.planClosedStep({
  path: PATH, ledger: disk.ledger, captures: [...disk.captures.values()],
  files: [...disk.files].map(([name, text]) => ({ name, text })), options: options(m), now: NOW, limit: 200, ...over,
})
// Steps in the order of the design: write the month files, delete the copies, replace the ledger.
const applySteps = (disk, plan, steps) => {
  if (steps >= 1) for (const one of plan.write) disk.files.set(one.name, one.text)
  if (steps >= 2) for (const hash of plan.remove) disk.captures.delete(hash)
  if (steps >= 3) disk.ledger = plan.ledger
}
const idsInFiles = (m, disk) => [...disk.files].flatMap(([name, text]) => {
  const read = m.parseClosedFile(PATH, name, text)
  assert.ok(read.file !== undefined, `${name} is read`)
  return read.file.records.map(record => record.id)
})

test('an answered question with a token is not asked again when its token is replayed after the short form replaced it', async () => {
  const m = await load()
  const text = file(m, `- [?] Ship it?\n<!-- question=${token(m, 1)} -->`)
  const observed = observe(m, m.emptyQuestions(), text)
  assert.equal(observed.ledger.records.length, 1)
  const closed = m.resolveQuestion(observed.ledger, observed.ledger.records[0].id, NOW)
  const short = { ...closed, records: closed.records.map(m.shortQuestion) }
  const [record] = short.records
  assert.equal(record.producer, token(m, 1))
  for (const key of ['source', 'options', 'guessed', 'producerSources']) assert.equal(record[key], undefined, `${key} is dropped`)
  const again = observe(m, short, text)
  assert.equal(again.ledger.records.length, 1)
  assert.equal(again.ledger.records[0].isUnresolved, false)
  assert.equal(viewOf(m, short, text).waiting.length, 0)
  // Without the record the same replay waits again: the short record is what keeps it quiet.
  assert.equal(viewOf(m, m.emptyQuestions(), text).waiting.length, 1)
})

test('the 0.25.1 kit home reads a ledger with a short record as it reads the whole record', async () => {
  const m = await load()
  const { home0251 } = await import('./kit/home-0251.mjs')
  const { run } = await import('./e2e/lib/surfaces.mjs')
  const now = Date.now()
  const text = file(m, `- [?] Ship it?\n<!-- question=${token(m, 1)} -->`, now)
  const observed = observe(m, m.emptyQuestions(), text, now)
  const closed = m.resolveQuestion(observed.ledger, observed.ledger.records[0].id, now)
  const { world } = await home0251()
  try {
    const counted = async ledger => {
      world.write('progress.md', text)
      world.write('progress-questions.json', m.questionsJson(ledger))
      const result = await run(world, ['--json'])
      assert.equal(result.status, 0, result.stderr)
      return JSON.parse(result.stdout).counts.questions
    }
    assert.equal(await counted(closed), 0)
    assert.equal(await counted({ ...closed, records: closed.records.map(m.shortQuestion) }), 0)
    // The record is what keeps the replay quiet: without it 0.25.1 asks again.
    assert.equal(await counted(m.emptyQuestions()), 1)
  } finally { await world.close() }
})

test('a retired question with no token that is asked again in the same words shows as waiting after its record moved', async () => {
  const m = await load()
  const text = file(m, '- [?] Ship it?')
  const first = observe(m, m.emptyQuestions(), text, NOW - 60 * DAY)
  const record = m.resolveQuestion(first.ledger, first.ledger.records[0].id, NOW - 59 * DAY).records[0]
  const disk = makeDisk(m, [record], copiesOf(m, record))
  const plan = planOf(m, disk, { options: options(m, { retired: retiredOf(m, record) }) })
  assert.deepEqual(plan.moved, [record.id])
  assert.equal(plan.ledger.records.length, 0)
  applySteps(disk, plan, 3)
  const proofs = { retired: [m.sha256(record.id)], consumed: [] }
  const again = observe(m, disk.ledger, text, NOW, proofs)
  assert.equal(again.ledger.records.length, 1)
  assert.notEqual(again.ledger.records[0].id, record.id)
  assert.equal(again.ledger.records[0].isWaiting, true)
  assert.equal(viewOf(m, again.ledger, text).waiting.length, 1)
})

test('a legacy target never moves', async () => {
  const m = await load()
  const target = plain(m, 1, 90)
  const other = plain(m, 2, 90)
  const disk = makeDisk(m, [target, other], copiesOf(m, target, other), [], { 'a1b2c3d4 1 Ship it?': target.id })
  const plan = planOf(m, disk, { options: options(m, { retired: retiredOf(m, target, other) }) })
  assert.deepEqual(plan.moved, [other.id])
  assert.deepEqual(plan.ledger.records.map(one => one.id), [target.id])
  assert.equal(plan.ledger.legacy['a1b2c3d4 1 Ship it?'], target.id)
  assert.ok(m.parseQuestions(m.questionsJson(plan.ledger)) !== null, 'the ledger still reads')
  assert.ok(!plan.remove.some(hash => [...disk.captures.values()].find(one => one.hash === hash)?.capture.record.id === target.id), 'its copies stay')
})

test('a question asked now never moves, whatever its age', async () => {
  const m = await load()
  const waiting = open(m, 1, 400)
  const replayed = plain(m, 2, 400)
  const tokened = answered(m, 3, 400)
  const unanswered = gone(m, 4, 400)
  const records = [waiting, replayed, tokened, unanswered]
  const asked = new Set([m.askedWordsKey(replayed.scope, replayed.words), m.askedTokenKey(tokened.scope, tokened.producer), m.askedWordsKey(unanswered.scope, unanswered.words)])
  const disk = makeDisk(m, records, copiesOf(m, ...records))
  const plan = planOf(m, disk, { options: options(m, { asked, retired: retiredOf(m, ...records), isUnansweredMoved: true }) })
  assert.deepEqual(plan.moved, [])
  assert.deepEqual(plan.shortened, [])
  assert.deepEqual(plan.dropped, [])
  assert.deepEqual(plan.write, [])
  assert.deepEqual(plan.remove, [])
  assert.deepEqual(plan.ledger.records, disk.ledger.records)
})

test('a torn ledger rebuilt with month files keeps the short records', async () => {
  const m = await load()
  const young = answered(m, 1, 40)
  const old = answered(m, 2, 100)
  const retired = plain(m, 9, 60)
  const asking = open(m, 4, 2)
  const disk = makeDisk(m, [young, old, retired, asking], copiesOf(m, young, old, retired, asking))
  applySteps(disk, planOf(m, disk, { options: options(m, { retired: retiredOf(m, retired) }) }), 3)
  assert.deepEqual(disk.ledger.records.map(one => one.id).sort(), [young.id, asking.id].sort())
  // The ledger is torn: only the copies and the month files are left.
  assert.ok(m.isTornLedger('{"version":1,"next":'))
  const built = m.rebuildQuestions(PATH, [...disk.captures.values()].map(one => one.capture), [...disk.files].map(([name, text]) => ({ name, text })), NOW)
  assert.equal(built.problem, undefined)
  const ids = built.ledger.records.map(one => one.id).sort()
  assert.deepEqual(ids, [young.id, asking.id].sort())
  const short = built.ledger.records.find(one => one.id === young.id)
  assert.deepEqual(short, m.shortQuestion(young))
  assert.ok(built.ledger.next > Math.max(...[young, old, retired, asking].map(one => Number(one.id.slice(one.id.lastIndexOf(':') + 1)))), 'no id of a moved record is used again')
  assert.ok(m.parseQuestions(m.questionsJson(built.ledger)) !== null)
})

test('a stop after each step of the plan leaves every record in the ledger or a month file, and running the plan again finishes with each id once', async () => {
  const m = await load()
  const records = [answered(m, 1, 40), answered(m, 2, 100), plain(m, 3, 60), gone(m, 4, 70), open(m, 5, 400), plain(m, 6, 5), answered(m, 7, 31)]
  const wholeOf = new Map(records.map(one => [one.id, one]))
  const settings = options(m, { retired: retiredOf(m, records[2]) })
  for (const steps of [0, 1, 2, 3]) {
    const disk = makeDisk(m, records, copiesOf(m, ...records))
    applySteps(disk, planOf(m, disk, { options: settings }), steps)
    const inFiles = new Map([...disk.files].flatMap(([name, text]) => m.parseClosedFile(PATH, name, text).file.records.map(one => [one.id, one])))
    for (const [id, whole] of wholeOf) {
      const held = disk.ledger.records.find(one => one.id === id)
      assert.ok(held !== undefined || inFiles.has(id), `after step ${steps}, ${id} is somewhere`)
      // A record that left the ledger, or is short there, is whole in a month file.
      if (held === undefined || held.source === undefined) assert.deepEqual(inFiles.get(id), whole, `after step ${steps}, ${id} is whole in a month file`)
      else assert.deepEqual(held, whole)
    }
    // The plan runs again from the state the stop left, until it has nothing to do.
    for (let round = 0; round < 4; round += 1) applySteps(disk, planOf(m, disk, { options: settings }), 3)
    const ids = idsInFiles(m, disk)
    assert.equal(new Set(ids).size, ids.length, 'each id is in the month files once')
    assert.deepEqual(ids.sort(), [records[0], records[1], records[2], records[6]].map(one => one.id).sort())
    assert.deepEqual(disk.ledger.records.map(one => one.id).sort(), [records[0], records[3], records[4], records[5], records[6]].map(one => one.id).sort())
    assert.deepEqual(disk.ledger.records.find(one => one.id === records[0].id), m.shortQuestion(records[0]))
    assert.deepEqual(disk.ledger.records.find(one => one.id === records[6].id), m.shortQuestion(records[6]))
    assert.equal(planOf(m, disk, { options: settings }).write.length, 0, 'nothing is left to write')
  }
})

test('a torn month file stops the plan and changes nothing', async () => {
  const m = await load()
  const record = plain(m, 1, 60)
  const disk = makeDisk(m, [record], copiesOf(m, record), [{ name: m.closedName(PATH, '2026-11', 1), text: '{"version":1,"month":"2026-11","records":[{"id"' }])
  const plan = planOf(m, disk, { options: options(m, { retired: retiredOf(m, record) }) })
  assert.match(plan.problem, /progress-questions-closed-2026-11\.json/)
  assert.deepEqual(plan.write, [])
  assert.deepEqual(plan.remove, [])
  assert.deepEqual(plan.moved, [])
  assert.deepEqual(plan.ledger, disk.ledger)
})

test('a record with no retired proof, a copy that holds more, a young age or a source with no full session id stays, and an unanswered record leaves only when the owner has said so', async () => {
  const m = await load()
  const unretired = plain(m, 1, 90)
  const richer = plain(m, 2, 90)
  const young = plain(m, 3, 29)
  const unknown = plain(m, 4, 90)
  unknown.firstObserved = 0
  const unanswered = gone(m, 5, 90)
  const kept = gone(m, 6, 90, { isArchived: true })
  // An answered token record whose source names no full session id keeps its source until it leaves whole.
  const unnamed = answered(m, 7, 40, { source: m.question(7).source })
  const records = [unretired, richer, young, unknown, unanswered, kept, unnamed]
  const extra = m.held({ ...m.reopened(richer), producerSources: ['{"turn":2}'] }, 'unresolved', NOW - 7 * DAY)
  const disk = makeDisk(m, records, [...copiesOf(m, ...records), extra])
  const retired = retiredOf(m, richer, young, unknown)
  const off = planOf(m, disk, { options: options(m, { retired }) })
  assert.deepEqual(off.moved, [])
  assert.deepEqual(off.shortened, [])
  assert.deepEqual(off.ledger.records, disk.ledger.records)
  const on = planOf(m, disk, { options: options(m, { retired, isUnansweredMoved: true }) })
  assert.deepEqual(on.moved.sort(), [unanswered.id, kept.id].sort())
  const written = on.write.flatMap(one => m.parseClosedFile(PATH, one.name, one.text).file.records)
  assert.deepEqual(written.map(one => one.id).sort(), [unanswered.id, kept.id].sort())
  assert.deepEqual(written.find(one => one.id === kept.id), kept)
})

test('a month file takes each id once, splits before it passes 2 MiB, and a torn or unknown file is reported, never read as empty', async () => {
  const m = await load()
  const big = n => plain(m, n, 90 + n)
  const records = [1, 2, 3, 4, 5].map(big)
  for (const record of records) record.source = { ...record.source, data: 'x'.repeat(700 * 1024) }
  const disk = makeDisk(m, records, [])
  const settings = options(m, { retired: retiredOf(m, ...records) })
  const first = planOf(m, disk, { options: settings, limit: 2 })
  // The oldest go first, and at most `limit` records in one step.
  assert.deepEqual(first.moved, [records[4].id, records[3].id])
  applySteps(disk, first, 3)
  for (let round = 0; round < 4; round += 1) applySteps(disk, planOf(m, disk, { options: settings }), 3)
  const sizes = [...disk.files.values()].map(text => Buffer.byteLength(text))
  assert.ok(sizes.length >= 2 && sizes.every(size => size <= 2 * 1024 * 1024), `files split under 2 MiB: ${sizes}`)
  const ids = idsInFiles(m, disk)
  assert.equal(new Set(ids).size, 5)
  assert.equal(ids.length, 5)
  // A record added twice to a month file is skipped the second time.
  const [name] = [...disk.files.keys()]
  const again = m.addToClosedFiles(PATH, [...disk.files].map(([n, text]) => ({ name: n, text })), [records[4]])
  assert.deepEqual(again.write, [])
  assert.ok(again.skipped.includes(records[4].id))
  assert.ok(name.startsWith('progress-questions-closed-'))
  for (const text of ['', '{', '[]', '{"version":2,"month":"2026-10","records":[]}', '{"version":1,"month":"2026-11","records":[]}', '{"version":1,"month":"2026-10","records":[{"id":"x"}]}', 'a\0b']) {
    const read = m.parseClosedFile(PATH, m.closedName(PATH, '2026-10', 1), text)
    assert.equal(read.file, undefined, JSON.stringify(text))
    assert.equal(typeof read.problem, 'string')
  }
  assert.equal(m.parseClosedFile(PATH, 'progress-questions-closed-2026-10-extra.json', '{"version":1,"month":"2026-10","records":[]}').file, undefined)
})

test('a record shortened earlier that passes 90 days loses its short form and keeps its whole copy in the month file', async () => {
  const m = await load()
  const record = answered(m, 1, 40)
  const disk = makeDisk(m, [record], copiesOf(m, record))
  applySteps(disk, planOf(m, disk), 3)
  assert.deepEqual(disk.ledger.records, [m.shortQuestion(record)])
  const files = new Map(disk.files)
  const later = planOf(m, disk, { now: NOW + 60 * DAY })
  assert.deepEqual(later.dropped, [record.id])
  assert.deepEqual(later.write, [])
  assert.deepEqual(later.ledger.records, [])
  applySteps(disk, later, 3)
  assert.deepEqual([...disk.files], [...files])
  assert.deepEqual(m.parseClosedFile(PATH, [...files.keys()][0], [...files.values()][0]).file.records, [record])
})

test('a stop after the month file is written, then a change to the ledger record, leaves the newer whole record in the month file', async () => {
  const m = await load()
  const record = plain(m, 1, 60)
  const disk = makeDisk(m, [record], copiesOf(m, record))
  const settings = options(m, { retired: retiredOf(m, record) })
  applySteps(disk, planOf(m, disk, { options: settings }), 1)
  // Another observation adds a replayed turn to the record before the move goes on.
  const newer = { ...record, producerSources: ['{"turn":9}'] }
  disk.ledger = { ...disk.ledger, records: [newer] }
  for (let round = 0; round < 3; round += 1) applySteps(disk, planOf(m, disk, { options: settings }), 3)
  const [name, text] = [...disk.files][0]
  assert.deepEqual(m.parseClosedFile(PATH, name, text).file.records, [newer])
  assert.equal(disk.files.size, 1)
  assert.deepEqual(disk.ledger.records, [])
})

test('a month file that holds another question under the same id never lets the ledger record move, shorten or drop', async () => {
  const m = await load()
  const first = plain(m, 1, 60)
  const disk = makeDisk(m, [first], copiesOf(m, first))
  const settings = options(m, { retired: retiredOf(m, first) })
  applySteps(disk, planOf(m, disk, { options: settings }), 3)
  // An older version rebuilt the ledger and gave the same id to a new question.
  const other = { ...plain(m, 2, 60), id: first.id }
  const clash = makeDisk(m, [other], [], [...disk.files].map(([name, text]) => ({ name, text })))
  const plan = planOf(m, clash, { options: settings })
  assert.equal(plan.problem, null)
  assert.deepEqual([plan.moved, plan.shortened, plan.dropped, plan.write, plan.remove], [[], [], [], [], []])
  assert.deepEqual(plan.ledger.records, [other])
  const kept = answered(m, 3, 100)
  const taken = { ...answered(m, 4, 100), id: kept.id }
  const held = [{ name: m.closedName(PATH, m.monthOf(kept.firstObserved), 1), text: m.addToClosedFiles(PATH, [], [kept]).write[0].text }]
  const second = planOf(m, makeDisk(m, [taken], [], held))
  assert.deepEqual([second.moved, second.shortened, second.dropped, second.write], [[], [], [], []])
})

test('a capture and a month file record with one id and two questions never overwrite or hide each other in a rebuild', async () => {
  const m = await load()
  const moved = answered(m, 1, 40)
  const live = { ...open(m, 2, 2), id: moved.id }
  const files = m.addToClosedFiles(PATH, [], [moved]).write
  const built = m.rebuildQuestions(PATH, [{ version: 1, disposition: 'unresolved', record: live }], files, NOW)
  assert.equal(built.problem, undefined)
  assert.deepEqual(built.conflicts, [moved.id])
  assert.deepEqual(built.ledger.records, [live])
  assert.ok(built.ledger.next > 1)
})
