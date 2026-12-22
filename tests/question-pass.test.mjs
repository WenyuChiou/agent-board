// The board script's one-shot question pass (#417): the real bundled script in throwaway homes, with made-up questions.
// Each test reads the files the pass leaves; the clock, the ids and the place where a pass is stopped are set by a preload.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { BOARD_SCRIPT } from '../hooks/board-script.ts'
import { codexHomes } from './helpers/codex-env.mjs'
import { removeTree } from './helpers/remove-tree.mjs'

const loader = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(new URL('../', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return nextResolve(`${specifier}.ts`, context)
    return nextResolve(specifier, context)
  },
})
let q, peekInbox, parseProgress, sha256, EN, handover
try {
  q = await import('../hooks/questions.ts')
  ;({ peekInbox } = await import('../hooks/board.ts'))
  ;({ parseProgress } = await import('../hooks/parse.ts'))
  ;({ sha256 } = await import('../hooks/sha256.ts'))
  ;({ EN } = await import('../hooks/strings-en.ts'))
  handover = await import('../hooks/question-handover.ts').catch(() => null)
} finally { loader.deregister() }

const NOW = Date.now()
const MINUTE = 60_000
const OWN = 'aaaaaaaa-1111-4222-8333-444444444444'
const PEER = 'bbbbbbbb-1111-4222-8333-444444444444'
const CURSOR = 'cccccccc-1111-4222-8333-444444444444'
const CODEX = 'dddddddd-1111-4222-8333-444444444444'

const report = (at, session, answer) => ({ name: `cursor-turn-${at}-synthetic.json`, body: JSON.stringify({ session_id: session, cwd: '/work/Synthetic', last_assistant_message: answer }) })
const turnsOf = (...files) => peekInbox(files.map(file => ({ ...file, at: file.at ?? NOW - MINUTE })), () => '', text => text, EN)
const answerBy = (turn, at) => ({ agent: turn.agent, id: turn.id, session: turn.session, event: 'turn', at })
const askedBy = (...turns) => q.observeQuestions(q.emptyQuestions(), [], null, [], NOW - 10 * MINUTE, false, 'seed', undefined, turns).ledger
const block = (step, state = 'waiting') => `## Synthetic
<!-- auto session=${CODEX.slice(0, 8)} agent=codex resume=${CODEX} state=${state} updated=${new Date(NOW - 2 * MINUTE).toISOString()} -->
### Synthetic block
${step}
<!-- /auto session=${CODEX.slice(0, 8)} -->
`
const QUIET = '## Synthetic\n### Hand-kept\n- [ ] Nothing to ask\n'

// Stops the process where a kill would: nothing after that call runs, the lock included.
const STOP = {
  'between two copies': `let copies = 0
fs.openSync = (file, flags, ...rest) => { if (flags === 'wx' && /-questions-source-[a-f0-9]{64}\\.json$/.test(String(file)) && ++copies === 2) process.exit(9); return open(file, flags, ...rest) }`,
  'after its copies and before the ledger': `fs.openSync = (file, flags, ...rest) => { if (/progress-questions\\.json\\..*\\.board-tmp$/.test(String(file))) process.exit(9); return open(file, flags, ...rest) }`,
  'after the ledger and before the receipt': `fs.renameSync = (from, to) => { if (/receipt\\.json$/.test(String(to))) process.exit(9); return rename(from, to) }`,
}

const markOf = file => { const { size, mtimeMs } = statSync(file); return { size, mtimeMs } }
const inHome = async run => {
  const dir = mkdtempSync(join(tmpdir(), 'question-pass-'))
  const children = []
  const progress = join(dir, 'progress.md')
  const folder = join(dir, 'progress-questions-pass')
  const script = join(dir, 'agent-board.mjs')
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:AGENT_BOARD_|CLAUDE_|CODEX_|XDG_|GROK_|HERMES_|OPENCODE_|OPENCLAW_|DSH_)/i.test(name))),
    HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: dir, LOCALAPPDATA: join(dir, 'AppData', 'Local'), APPDATA: join(dir, 'AppData', 'Roaming'),
    ...codexHomes(join(dir, '.codex')), CLAUDE_PROGRESS_FILE: progress, NO_COLOR: '1', AGENT_BOARD_NO_OPEN: '1',
  }
  const command = ({ args = [], fault = '', now = NOW, name = 'preload' }) => {
    const preload = join(dir, `${name}.cjs`)
    writeFileSync(preload, `const fs = require('node:fs')
const crypto = require('node:crypto')
const { syncBuiltinESMExports } = require('node:module')
const open = fs.openSync
const rename = fs.renameSync
Date.now = () => ${now}
crypto.randomUUID = () => '00000000-0000-4000-8000-000000000000'
${fault}
syncBuiltinESMExports()
`)
    return ['-r', preload, script, '--question-pass', ...args]
  }
  const home = {
    dir, folder,
    ledgerFile: join(dir, 'progress-questions.json'),
    // Written a minute ago, so progress.md counts as held still.
    write: (name, text) => {
      const file = join(dir, name)
      writeFileSync(file, text)
      utimesSync(file, new Date(NOW - MINUTE), new Date(NOW - MINUTE))
      return file
    },
    report: file => { mkdirSync(join(dir, 'progress-inbox'), { recursive: true }); return home.write(join('progress-inbox', file.name), file.body) },
    // A question a session asked, as its hook leaves it in the inbox.
    ask: (session, words, at = NOW - 4 * MINUTE) => home.report(report(at, session, words)),
    hand: (session, seq, more = {}) => {
      mkdirSync(folder, { recursive: true })
      const file = join(folder, `in-${session}.json`)
      writeFileSync(file, JSON.stringify({ v: 1, session, seq, at: NOW - 1000, answered: [], resolve: null, ...more }))
      return file
    },
    pass: (options = {}) => {
      const ran = spawnSync(process.execPath, command(options), { cwd: dir, env, encoding: 'utf8', timeout: 30_000, windowsHide: true })
      assert.equal(ran.error, undefined)
      assert.equal(ran.stderr, '')
      return { word: ran.stdout, status: ran.status }
    },
    launch: options => {
      const child = spawn(process.execPath, command(options), { cwd: dir, env, windowsHide: true })
      const state = { child, isClosed: false, word: '', status: null }
      child.stdout.on('data', data => { state.word += data })
      state.closed = new Promise(resolve => child.on('close', status => { state.status = status; state.isClosed = true; resolve() }))
      children.push(state)
      return state
    },
    ledgerText: () => readFileSync(home.ledgerFile, 'utf8'),
    ledger: () => {
      const ledger = q.parseQuestions(home.ledgerText())
      assert.notEqual(ledger, null, 'the ledger reads')
      return ledger
    },
    records: words => home.ledger().records.filter(record => record.words === words),
    ack: session => JSON.parse(readFileSync(join(folder, 'receipt.json'), 'utf8')).acks.find(ack => ack.session === session),
    covered: () => JSON.parse(readFileSync(join(folder, 'receipt.json'), 'utf8')).covered,
    copies: () => readdirSync(dir).filter(name => /^progress-questions-source-/.test(name)),
  }
  try {
    home.write('progress.md', QUIET)
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, lang: 'en' })}\n${BOARD_SCRIPT}`)
    await run(home)
  } finally {
    for (const state of children) if (!state.isClosed) state.child.kill()
    await Promise.all(children.map(state => state.closed))
    removeTree(dir)
  }
}
const OK = { word: 'ok\n', status: 0 }

test('a pass over a ledger over 5 MiB saves a session\'s new question and settles the one its hand-over says was answered', () => inHome(home => {
  const [turn] = turnsOf(report(NOW - 10 * MINUTE, CURSOR, 'Shall I rename the synthetic folder?'))
  const asked = askedBy(turn)
  const closed = Array.from({ length: 1400 }, (_, n) => {
    const scope = q.questionScope('Synthetic', 'codex', `syn${n}`)
    const words = `Synthetic closed question ${n}?`
    return {
      id: `question:${sha256(JSON.stringify([scope, words, 1, 1, 'seed']))}:${n + 100}`, scope, words, occurrence: 1, copies: 1, isWaiting: false, isPresent: false, firstObserved: 1, incarnation: 'seed', producer: '', isUnresolved: false, resolvedAt: 2,
      source: { kind: 'block', project: 'Synthetic', task: '', context: 'made up '.repeat(480), text: words, agent: 'codex', session: `syn${n}`, data: '{}' },
    }
  })
  home.write('progress-questions.json', q.compactQuestionsJson({ ...asked, next: 1500, records: [...asked.records, ...closed] }))
  assert.ok(statSync(home.ledgerFile).size > 5 * 1024 * 1024)
  const asking = home.ask(OWN, 'Which synthetic colour?')
  const file = home.hand(OWN, 1, { answered: [answerBy(turn, NOW - 5 * MINUTE)] })
  const progress = home.write('progress.md', QUIET)
  utimesSync(progress, new Date(NOW - 500), new Date(NOW - 500))

  assert.deepEqual(home.pass(), OK)
  const ledger = home.ledger()
  assert.equal(ledger.records.length, 1402)
  const [own] = home.records('Which synthetic colour?')
  assert.equal(own.isUnresolved, true)
  assert.equal(ledger.records.find(record => record.id === asked.records[0].id).isUnresolved, false)
  // Both are kept beside the ledger too: the new question as open, the answered one as closed.
  const kept = home.copies().map(name => JSON.parse(readFileSync(join(home.dir, name), 'utf8')))
  assert.deepEqual(kept.map(copy => [copy.record.id, copy.disposition]).sort(), [[own.id, 'unresolved'], [asked.records[0].id, 'resolved']].sort())
  assert.deepEqual(home.ack(OWN), { session: OWN, seq: 1, outcome: 'ok', resolve: null })
  assert.deepEqual([asking, file].map(existsSync), [true, true], 'the pass leaves the inbox and the hand-over to the sessions')
  // progress.md had not held still for a second, so no question was retired and the file is not done with.
  assert.deepEqual(home.covered(), { progress: null, ledger: markOf(home.ledgerFile), answered: null })
}))

for (const [place, fault] of Object.entries(STOP)) {
  test(`a pass stopped ${place} loses nothing: the next pass ends in the ledger an unstopped pass makes`, async () => {
    const files = report(NOW - 10 * MINUTE, CURSOR, 'Shall I rename the synthetic folder?')
    const [turn] = turnsOf(files)
    const start = home => {
      home.write('progress.md', block('- [?] Blue or green?'))
      home.write('progress-questions.json', q.compactQuestionsJson(askedBy(turn)))
      home.ask(OWN, 'Which synthetic colour?')
      home.hand(OWN, 1, { answered: [answerBy(turn, NOW - 5 * MINUTE)] })
    }
    let whole
    await inHome(home => {
      start(home)
      assert.deepEqual(home.pass(), OK)
      whole = home.ledger()
      assert.deepEqual(whole.records.map(record => [record.words, record.isUnresolved]).sort(), [['Blue or green?', true], ['Shall I rename the synthetic folder?', false], ['Which synthetic colour?', true]])
    })
    await inHome(home => {
      start(home)
      const before = home.ledgerText()
      assert.equal(home.pass({ fault }).status, 9)
      assert.ok(home.copies().length > 0)
      assert.equal(home.ledgerText() === before, !place.startsWith('after the ledger'))
      assert.equal(existsSync(join(home.folder, 'receipt.json')), false)
      assert.deepEqual(home.pass(), OK)
      assert.deepEqual(home.ledger(), whole)
      assert.equal(home.ack(OWN).seq, 1)
    })
  })
}

test('a hand-over given twice resolves once, and one cut short is skipped and read at the next pass', () => inHome(home => {
  const [folder, shape] = [[CURSOR, 'Shall I rename the synthetic folder?'], [PEER, 'Which synthetic shape?']].map(([session, words]) => turnsOf(report(NOW - 10 * MINUTE, session, words))[0])
  const start = askedBy(folder, shape)
  const { id, words } = start.records.find(record => record.words === folder.text)
  const isOpen = () => home.records('Which synthetic shape?').map(record => record.isUnresolved)
  home.write('progress-questions.json', q.compactQuestionsJson(start))
  home.hand(OWN, 1, { resolve: { id, text: words } })
  const cut = home.hand(PEER, 1, { answered: [answerBy(shape, NOW - 5 * MINUTE)] })
  const whole = readFileSync(cut, 'utf8')
  writeFileSync(cut, whole.slice(0, whole.length - 40))

  assert.deepEqual(home.pass(), OK)
  assert.deepEqual(home.records(words).map(record => [record.isUnresolved, record.resolvedAt]), [[false, NOW]])
  assert.deepEqual(home.ack(OWN).resolve, { id, kind: 'resolved' })
  assert.equal(home.ack(PEER), undefined)
  assert.deepEqual(isOpen(), [true])

  // Named in the receipt, then once more as after a stop that left no receipt.
  const once = home.ledgerText()
  assert.deepEqual(home.pass({ now: NOW + 1000 }), OK)
  assert.equal(home.ledgerText(), once)
  unlinkSync(join(home.folder, 'receipt.json'))
  assert.deepEqual(home.pass({ now: NOW + 2000 }), OK)
  assert.equal(home.ledgerText(), once)
  assert.deepEqual(home.ack(OWN).resolve, { id, kind: 'resolved' }, 'the press worked, so it is answered so')

  writeFileSync(cut, whole)
  assert.deepEqual(home.pass({ now: NOW + 3000 }), OK)
  assert.deepEqual(isOpen(), [false])
  assert.equal(home.ack(PEER).outcome, 'ok')
}))

test('a second pass leaves at once while the first holds the lock, an urgent one waits, and the next serves what was handed over meanwhile', { timeout: 60_000 }, () => inHome(async home => {
  const paused = join(home.dir, 'paused')
  const release = join(home.dir, 'release')
  const blocked = join(home.dir, 'blocked')
  const until = async (file, state) => {
    for (const end = performance.now() + 20_000; !existsSync(file);) {
      assert.equal(state.isClosed, false, `the pass ended first: ${state.word}`)
      assert.ok(performance.now() < end, 'the pass did not get there')
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }
  const start = askedBy(turnsOf(report(NOW - 10 * MINUTE, CURSOR, 'Shall I rename the synthetic folder?'))[0])
  const [{ id, words }] = start.records
  home.write('progress-questions.json', q.compactQuestionsJson(start))
  const before = home.ledgerText()
  home.ask(OWN, 'Which synthetic colour?')
  home.hand(OWN, 1)
  try {
    const first = home.launch({ name: 'first', fault: `let isPaused = false
fs.openSync = (file, flags, ...rest) => {
  if (!isPaused && /progress-questions\\.json\\..*\\.board-tmp$/.test(String(file))) {
    isPaused = true
    fs.writeFileSync(${JSON.stringify(paused)}, 'paused')
    const { performance } = require('node:perf_hooks')
    for (const end = performance.now() + 20000; !fs.existsSync(${JSON.stringify(release)});) {
      if (performance.now() > end) process.exit(8)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
    }
  }
  return open(file, flags, ...rest)
}` })
    await until(paused, first)
    home.hand(PEER, 1, { resolve: { id, text: words } })
    assert.deepEqual(home.pass(), { word: 'busy\n', status: 0 })
    assert.equal(home.ledgerText(), before)
    assert.equal(first.isClosed, false)

    const urgent = home.launch({ name: 'urgent', args: ['--urgent'], fault: `fs.openSync = (file, flags, ...rest) => {
  try { return open(file, flags, ...rest) } catch (error) {
    if (/progress-questions-pass.lock$/.test(String(file))) fs.writeFileSync(${JSON.stringify(blocked)}, 'blocked')
    throw error
  }
}` })
    await until(blocked, urgent)
    writeFileSync(release, 'go on')
    await Promise.all([first.closed, urgent.closed])
    assert.deepEqual([first.word, first.status, urgent.word, urgent.status], ['ok\n', 0, 'ok\n', 0])
  } finally { writeFileSync(release, 'go on') }
  assert.deepEqual(['Which synthetic colour?', words].map(asked => home.records(asked).map(record => record.isUnresolved)), [[true], [false]])
  assert.deepEqual([home.ack(OWN).outcome, home.ack(PEER).resolve], ['ok', { id, kind: 'resolved' }])
  assert.equal(existsSync(join(home.folder, 'lock')), false)
}))

test('a ledger of an unknown version is left as it is, byte for byte', () => inHome(home => {
  const text = `${JSON.stringify({ version: 2, next: 1, records: [], legacy: {}, note: 'a later version' }, null, 3)}\n`
  home.write('progress-questions.json', text)
  home.ask(OWN, 'Which synthetic colour?')
  home.hand(OWN, 1)
  assert.deepEqual(home.pass(), { word: 'fault\n', status: 1 })
  assert.equal(home.ledgerText(), text)
  assert.deepEqual(home.copies(), [])
  assert.equal(home.ack(OWN).outcome, 'fault')
}))

test('a ledger cut short is put aside as the page does it, and the copies beside it bring its questions back', () => inHome(home => {
  const asked = home.ask(PEER, 'Which synthetic shape?', NOW - 9 * MINUTE)
  assert.deepEqual(home.pass(), OK)
  // A session has taken the report since, so only the copy still holds that question.
  unlinkSync(asked)
  const cut = home.ledgerText().slice(0, -40)
  home.write('progress-questions.json', cut)
  home.ask(OWN, 'Which synthetic colour?')
  assert.deepEqual(home.pass(), OK)
  assert.deepEqual(['Which synthetic shape?', 'Which synthetic colour?'].map(words => home.records(words).map(record => record.isUnresolved)), [[true], [true]])
  const aside = readdirSync(home.dir).filter(name => name.startsWith('progress-questions.json.torn-'))
  assert.deepEqual(aside.map(name => readFileSync(join(home.dir, name), 'utf8')), [cut])
}))

for (const [when, isTogether] of [['in an earlier pass', false], ['in the same pass', true]]) {
  test(`an answer handed over ${when} closes its question when that is in the inbox`, () => inHome(home => {
    const asked = report(NOW - 10 * MINUTE, CURSOR, 'Shall I rename the synthetic folder?')
    const [asking] = turnsOf(asked)
    home.hand(PEER, 1, { answered: [answerBy(asking, NOW - 5 * MINUTE)] })
    if (!isTogether) {
      assert.deepEqual(home.pass(), OK)
      assert.equal(home.ack(PEER).outcome, 'ok')
    }
    home.report(asked)
    assert.deepEqual(home.pass(), OK)
    assert.deepEqual(home.records(asking.text).map(record => record.isUnresolved), [false])
    const kept = home.copies().map(name => JSON.parse(readFileSync(join(home.dir, name), 'utf8')).disposition)
    assert.ok(kept.includes('resolved'), kept.join())
  }))
}

test('a question that asks again in the same words after it was answered is a new open question', () => inHome(home => {
  const words = 'Shall I rename the synthetic folder?'
  const [turn] = turnsOf(report(NOW - 10 * MINUTE, CURSOR, words))
  const start = askedBy(turn)
  const old = answerBy(turn, NOW - 8 * MINUTE)
  home.write('progress-questions.json', q.compactQuestionsJson(start))
  home.report(report(NOW - 5 * MINUTE, CURSOR, words))
  home.hand(OWN, 1, { answered: [old] })
  assert.deepEqual(home.pass(), OK)
  const seen = home.records(words).map(record => [record.id === start.records[0].id, record.isUnresolved])
  assert.deepEqual(seen, [[true, false], [false, true]])
  // The same old answer handed over again, in a later hand-over, does not close the new one.
  home.hand(OWN, 2, { answered: [old] })
  assert.deepEqual(home.pass(), OK)
  assert.equal(home.ack(OWN).seq, 2)
  assert.deepEqual(home.records(words).map(record => [record.id === start.records[0].id, record.isUnresolved]), seen)
}))

test('of 129 sessions that hand over at once, a pass takes the 128 its receipt can name and the next pass takes the last', () => inHome(home => {
  const askings = Array.from({ length: 129 }, (_, n) => turnsOf(report(NOW - 20 * MINUTE, `${String(n).padStart(8, '0')}-1111-4222-8333-444444444444`, 'Which synthetic colour?'))[0])
  const start = askedBy(...askings)
  home.write('progress-questions.json', q.compactQuestionsJson(start))
  // Each presses Resolve on its own question. The last one has a number for a name, and is handed over last.
  const sessions = askings.map(({ session }, n) => n === 128 ? '1' : session)
  for (const [n, session] of sessions.entries()) {
    const { id, words } = start.records.find(record => record.source.session === askings[n].id)
    home.hand(session, 1, { at: NOW - 1000 + n, resolve: { id, text: words } })
  }
  for (const [pass, named] of [[0, sessions.slice(0, 128)], [1, sessions.slice(1)]]) {
    assert.deepEqual(home.pass({ now: NOW + pass }), OK)
    assert.equal(home.ledger().records.filter(record => record.isUnresolved).length, 1 - pass)
    assert.deepEqual(sessions.filter(session => home.ack(session)), named)
    for (const session of named) assert.equal(home.ack(session).resolve.kind, 'resolved')
  }
}))

test('a press resolves only an open question that still reads as it did, and a hand-over over 15 minutes old is not used', () => inHome(home => {
  const start = askedBy(turnsOf(report(NOW - 20 * MINUTE, CURSOR, 'Shall I rename the synthetic folder?'))[0])
  const { id, words } = start.records[0]
  home.write('progress-questions.json', q.compactQuestionsJson(start))
  home.hand(OWN, 1, { resolve: { id, text: 'Another synthetic question?' } })
  const late = home.hand(PEER, 1, { at: NOW - 16 * MINUTE, resolve: { id, text: words } })
  // The pass removes no file: each belongs to its session.
  const others = ['in-notes.txt', 'in-.json', 'in-!.json', 'old'].map(name => join(home.folder, name))
  for (const file of others) writeFileSync(file, 'synthetic')
  assert.deepEqual(home.pass(), OK)
  assert.deepEqual([late, ...others].filter(file => !existsSync(file)), [])
  assert.deepEqual(home.records(words).map(record => record.isUnresolved), [true])
  assert.deepEqual(home.ack(OWN).resolve, { id, kind: 'changed' })
  assert.equal(home.ack(PEER), undefined)
}))

test('the pass makes the ledger the pane\'s own order of steps makes from the same inputs', () => inHome(home => {
  // One of each: a block's question answered in its block, one resolved by a press, one answered by a later turn, and a new
  // one in the inbox.
  const token = step => `- [${step}] Blue or green?\n<!-- question=${sha256('synthetic')}:1 -->`
  const [answered] = turnsOf(report(NOW - 30 * MINUTE, CURSOR, 'Shall I rename the synthetic folder?'))
  const [pressed] = turnsOf(report(NOW - 29 * MINUTE, PEER, 'Shall I keep the synthetic log?'))
  const waiting = report(NOW - 5 * MINUTE, PEER, 'Which synthetic week?')
  const asked = parseProgress(block(token('?')))
  const start = q.observeQuestions(q.emptyQuestions(), asked, null, [], NOW - 25 * MINUTE, true, 'seed', undefined, [answered, pressed]).ledger
  const source = block(token('x'), 'working')
  const press = start.records.find(record => record.words === 'Shall I keep the synthetic log?')
  const evidence = [answerBy(answered, NOW - 20 * MINUTE)]
  home.write('progress.md', source)
  home.write('progress-questions.json', q.compactQuestionsJson(start))
  const inbox = statSync(home.report(waiting)).mtimeMs
  home.hand(OWN, 1, { answered: evidence, resolve: { id: press.id, text: press.source.text } })
  assert.deepEqual(home.pass(), OK)
  const made = home.ledger()

  // register.tsx passQuestions, step by step.
  const incarnation = made.records.find(record => record.words === 'Which synthetic week?').incarnation
  const projects = parseProgress(source)
  const turns = turnsOf({ ...waiting, at: inbox })
  const observe = (ledger, proofs) => q.observeQuestions(ledger, projects, null, [], NOW, true, incarnation, proofs, turns, evidence).ledger
  const baseline = q.resolveQuestion(start, press.id, NOW)
  const first = observe(baseline, { retired: [], consumed: [] })
  const copies = q.copiesToKeep(start, first, []).map(copy => ({ version: 1, ...copy }))
  const retired = q.identitiesToRetire(start, first, q.resolvedQuestionsToRetire(baseline, projects, null, turns)).map(id => sha256(id))
  const expected = observe(q.resolveQuestion(q.withCaptures(start, copies), press.id, NOW), { retired, consumed: [] })
  // The folder's listing decides where new questions go in the list, so both are read in the order of their ids.
  const inOrder = ledger => ({ ...ledger, records: [...ledger.records].sort((a, b) => (a.id < b.id ? -1 : 1)) })
  assert.deepEqual(inOrder(made), JSON.parse(JSON.stringify(inOrder(expected))))
  assert.deepEqual(made.records.filter(record => !record.isUnresolved).map(record => record.words).sort(), ['Blue or green?', 'Shall I keep the synthetic log?', 'Shall I rename the synthetic folder?'])
  assert.deepEqual(readdirSync(home.dir).filter(name => /-questions-retired-/.test(name)).sort(), retired.map(hash => `progress-questions-retired-${hash}.json`).sort())
  assert.deepEqual(home.covered(), { progress: markOf(join(home.dir, 'progress.md')), ledger: markOf(home.ledgerFile), answered: null })
}))

test('a hand-over or a receipt that is not wholly known is not read', () => {
  assert.ok(handover, 'hooks/question-handover.ts')
  const [turn] = turnsOf(report(NOW, CURSOR, 'Which synthetic month?'))
  const idOf = number => `question:${'a'.repeat(64)}:${number}`
  const good = { v: 1, session: OWN, seq: 1, at: NOW, answered: [answerBy(turn, NOW)], resolve: { id: idOf(1), text: 'Which?' } }
  assert.deepEqual(handover.parseHandover(handover.handoverJson(good)), good)
  const bad = [
    { v: 2 }, { seq: 1.5 }, { at: -1 }, { at: '1' }, { answered: {} }, { answered: [{ ...answerBy(turn, NOW), id: undefined }] }, { answered: [{ ...answerBy(turn, NOW), event: 'end' }] }, { answered: [{ ...answerBy(turn, NOW), event: ['turn'] }] }, { answered: [{ ...answerBy(turn, NOW), answer: 7 }] },
    { resolve: { id: 'question:1', text: 'Which?' } }, { resolve: { id: idOf('1'.repeat(17)), text: 'Which?' } }, { resolve: undefined },
    ...['', '..', 'a/b', 'a\\b', '__proto__', 'x'.repeat(200), 'a:b'].map(session => ({ session })),
  ]
  for (const one of bad) assert.equal(handover.parseHandover(JSON.stringify({ ...good, ...one })), null, JSON.stringify(one).slice(0, 80))
  assert.equal(handover.parseHandover(JSON.stringify(good).slice(0, -1)), null)
  // To the byte: a hand-over of 1 MiB is read, and one byte more is not written, nor read when another program wrote it.
  const long = more => ({ ...good, resolve: { ...good.resolve, text: 'x'.repeat(good.resolve.text.length + 1024 * 1024 - JSON.stringify(good).length + more) } })
  assert.deepEqual(handover.parseHandover(handover.handoverJson(long(0))), long(0))
  assert.deepEqual([handover.handoverJson(long(1)), handover.parseHandover(JSON.stringify(long(1)))], [null, null])

  const receipt = { v: 1, at: NOW, covered: { progress: { size: 1, mtimeMs: 2.5 }, ledger: null, answered: null }, acks: [{ session: OWN, seq: 1, outcome: 'ok', resolve: { id: good.resolve.id, kind: 'changed' } }] }
  const [ack] = receipt.acks
  assert.deepEqual(handover.parseReceipt(handover.receiptJson(receipt)), receipt)
  for (const one of [{ v: 2 }, { covered: null }, { acks: { [OWN]: ack } }, { acks: [{ ...ack, outcome: 'done' }] }, { acks: [{ ...ack, outcome: ['ok'] }] }, { acks: [{ ...ack, session: '../x' }] }]) assert.equal(handover.parseReceipt(JSON.stringify({ ...receipt, ...one })), null)
  // The 128 sessions answered last, a number among them, each with the longest name, number and question id there can be.
  const acksOf = sessions => ({ ...receipt, acks: Array.from({ length: sessions }, (_, n) => ({ session: n === 20 ? '1' : `${n}`.padStart(128, 's'), seq: Number.MAX_SAFE_INTEGER, outcome: 'fault', resolve: { id: idOf(Number.MAX_SAFE_INTEGER), kind: 'resolved' } })) })
  assert.deepEqual(handover.parseReceipt(handover.receiptJson(acksOf(128))), acksOf(128))
  assert.deepEqual(handover.parseReceipt(handover.receiptJson(acksOf(136))), { ...receipt, acks: acksOf(136).acks.slice(8) })
})
