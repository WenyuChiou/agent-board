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
// A question turn as a session saved it when it took the turn out of the inbox, and the name a receipt gives it.
const savedTurn = (session, words, at = NOW - 4 * MINUTE) => turnsOf(report(at, session, words))[0]
const keyOf = turn => sha256(JSON.stringify([turn.id, turn.sourceRevisions]))
const answerBy = (turn, at) => ({ agent: turn.agent, id: turn.id, session: turn.session, event: 'turn', at })
const askedBy = (turn, incarnation = 'seed') => q.observeQuestions(q.emptyQuestions(), [], null, [], NOW - 10 * MINUTE, false, incarnation, undefined, [turn]).ledger
const block = (step, state = 'waiting', updated = NOW - 2 * MINUTE) => `## Synthetic
<!-- auto session=${CODEX.slice(0, 8)} agent=codex resume=${CODEX} state=${state} updated=${new Date(updated).toISOString()} -->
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
    hand: (session, seq, more = {}) => {
      mkdirSync(folder, { recursive: true })
      const file = join(folder, `in-${session}.json`)
      writeFileSync(file, JSON.stringify({ v: 1, session, seq, at: NOW - 1000, captured: [], answered: [], resolve: null, ...more }))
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
  const asking = savedTurn(OWN, 'Which synthetic colour?')
  const file = home.hand(OWN, 1, { captured: [asking], answered: [answerBy(turn, NOW - 5 * MINUTE)] })
  const progress = home.write('progress.md', QUIET)
  utimesSync(progress, new Date(NOW - 500), new Date(NOW - 500))

  assert.deepEqual(home.pass(), OK)
  const ledger = home.ledger()
  assert.equal(ledger.records.length, 1402)
  const [own] = home.records('Which synthetic colour?')
  assert.equal(own.isUnresolved, true)
  assert.equal(own.firstObserved, asking.sourceAt)
  assert.equal(ledger.records.find(record => record.id === asked.records[0].id).isUnresolved, false)
  // Both are kept beside the ledger too: the new question as open, the answered one as closed.
  const kept = home.copies().map(name => JSON.parse(readFileSync(join(home.dir, name), 'utf8')))
  assert.deepEqual(kept.map(copy => [copy.record.id, copy.disposition]).sort(), [[own.id, 'unresolved'], [asked.records[0].id, 'resolved']].sort())
  assert.deepEqual(home.ack(OWN), { session: OWN, seq: 1, outcome: 'ok', resolve: null, recorded: [keyOf(asking)] })
  assert.ok(existsSync(file), 'the pass leaves the hand-over to its session')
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
      home.hand(OWN, 1, { captured: [savedTurn(OWN, 'Which synthetic colour?')], answered: [answerBy(turn, NOW - 5 * MINUTE)] })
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
  const start = askedBy(turnsOf(report(NOW - 10 * MINUTE, CURSOR, 'Shall I rename the synthetic folder?'))[0])
  const { id, words } = start.records[0]
  home.write('progress-questions.json', q.compactQuestionsJson(start))
  home.hand(OWN, 1, { resolve: { id, text: words } })
  const cut = home.hand(PEER, 1, { captured: [savedTurn(PEER, 'Which synthetic shape?')] })
  const whole = readFileSync(cut, 'utf8')
  writeFileSync(cut, whole.slice(0, whole.length - 40))

  assert.deepEqual(home.pass(), OK)
  assert.deepEqual(home.records(words).map(record => [record.isUnresolved, record.resolvedAt]), [[false, NOW]])
  assert.deepEqual(home.ack(OWN).resolve, { id, kind: 'resolved' })
  assert.equal(home.ack(PEER), undefined)
  assert.deepEqual(home.records('Which synthetic shape?'), [])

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
  assert.deepEqual(home.records('Which synthetic shape?').map(record => record.isUnresolved), [true])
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
  home.hand(OWN, 1, { captured: [savedTurn(OWN, 'Which synthetic colour?')] })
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
    home.hand(PEER, 1, { captured: [savedTurn(PEER, 'Which synthetic shape?')] })
    assert.deepEqual(home.pass(), { word: 'busy\n', status: 0 })
    assert.equal(existsSync(home.ledgerFile), false)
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
  assert.deepEqual(['Which synthetic colour?', 'Which synthetic shape?'].map(words => home.records(words).map(record => record.isUnresolved)), [[true], [true]])
  assert.deepEqual([home.ack(OWN).outcome, home.ack(PEER).outcome], ['ok', 'ok'])
  assert.equal(existsSync(join(home.folder, 'lock')), false)
}))

test('a ledger of an unknown version is left as it is, byte for byte', () => inHome(home => {
  const text = `${JSON.stringify({ version: 2, next: 1, records: [], legacy: {}, note: 'a later version' }, null, 3)}\n`
  home.write('progress-questions.json', text)
  home.hand(OWN, 1, { captured: [savedTurn(OWN, 'Which synthetic colour?')] })
  assert.deepEqual(home.pass(), { word: 'fault\n', status: 1 })
  assert.equal(home.ledgerText(), text)
  assert.deepEqual(home.copies(), [])
  assert.equal(home.ack(OWN).outcome, 'fault')
}))

test('a ledger cut short is put aside as the page does it, and the copies beside it bring its questions back', () => inHome(home => {
  home.hand(PEER, 1, { captured: [savedTurn(PEER, 'Which synthetic shape?', NOW - 9 * MINUTE)] })
  assert.deepEqual(home.pass(), OK)
  const cut = home.ledgerText().slice(0, -40)
  home.write('progress-questions.json', cut)
  home.hand(OWN, 1, { captured: [savedTurn(OWN, 'Which synthetic colour?')] })
  assert.deepEqual(home.pass(), OK)
  assert.deepEqual(['Which synthetic shape?', 'Which synthetic colour?'].map(words => home.records(words).map(record => record.isUnresolved)), [[true], [true]])
  const aside = readdirSync(home.dir).filter(name => name.startsWith('progress-questions.json.torn-'))
  assert.deepEqual(aside.map(name => readFileSync(join(home.dir, name), 'utf8')), [cut])
}))

for (const [when, isTogether] of [['in an earlier pass', false], ['in the same pass', true]]) {
  test(`an answer one session handed over ${when} closes the question another session hands over`, () => inHome(home => {
    const asking = savedTurn(CURSOR, 'Shall I rename the synthetic folder?', NOW - 10 * MINUTE)
    home.hand(PEER, 1, { answered: [answerBy(asking, NOW - 5 * MINUTE)] })
    if (!isTogether) {
      assert.deepEqual(home.pass(), OK)
      assert.equal(home.ack(PEER).outcome, 'ok')
    }
    home.hand(OWN, 1, { captured: [asking] })
    assert.deepEqual(home.pass(), OK)
    assert.deepEqual(home.records(asking.text).map(record => record.isUnresolved), [false])
    assert.deepEqual(home.ack(OWN).recorded, [keyOf(asking)])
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

test('two askings of the same words are one open question when the only answer came between them, handed over together in either order or the older first', () => inHome(home => {
  const words = 'Shall I rename the synthetic folder?'
  // One session for each order; what it hands over in the first, second and third pass: its two askings and the answer.
  // An older asking handed over after the newer one is #2702.
  const orders = ['1 2 a', '1 a 2', 'a 1 2', '12 a -', '21 a -', '12a - -', '21a - -'].map(order => order.replaceAll('-', '').split(' '))
  const askings = orders.map((_, n) => [10, 6].map(minutes => savedTurn(OWN.replaceAll('a', String(n)), words, NOW - minutes * MINUTE)))
  const answered = []
  const open = () => home.records(words).filter(record => record.isUnresolved).map(record => record.source.session)
  for (const pass of [0, 1, 2]) {
    const captured = []
    for (const [n, order] of orders.entries()) for (const what of order[pass]) {
      if (what === 'a') answered.push(answerBy(askings[n][0], NOW - 8 * MINUTE))
      else captured.push(askings[n][Number(what) - 1])
    }
    home.hand(OWN, pass + 1, { captured, answered })
    assert.deepEqual(home.pass({ now: NOW + pass }), OK)
    assert.deepEqual(home.ack(OWN).recorded, captured.map(keyOf))
  }
  assert.deepEqual(open().sort(), askings.map(([turn]) => turn.id).sort())
  // An answer to the second closes it.
  home.hand(OWN, 4, { answered: [...answered, ...askings.map(([, turn]) => answerBy(turn, NOW - 5 * MINUTE))] })
  assert.deepEqual(home.pass({ now: NOW + 3 }), OK)
  assert.deepEqual(open(), [])
}))

test('an asking still in the inbox stays open when an older one of the same words is handed over, together with it or after it', () => inHome(home => {
  const words = 'Shall I rename the synthetic folder?'
  const files = [10, 6].map(minutes => report(NOW - minutes * MINUTE, CURSOR, words))
  const askings = files.map(file => turnsOf(file)[0])
  const answered = [answerBy(askings[0], NOW - 8 * MINUTE)]
  const open = () => home.records(words).filter(record => record.isUnresolved).length
  home.report(files[1])
  for (const [seq, captured] of [[1, []], [2, [askings[0]]], [3, [askings[0]]]]) {
    if (seq === 3) home.report(files[0])
    home.hand(OWN, seq, { captured, answered })
    assert.deepEqual(home.pass({ now: NOW + seq }), OK)
    assert.deepEqual([open(), home.ack(OWN).recorded], [1, captured.map(keyOf)])
  }
  home.hand(OWN, 4, { answered: [...answered, answerBy(askings[1], NOW - 5 * MINUTE)] })
  assert.deepEqual(home.pass({ now: NOW + 4 }), OK)
  assert.equal(open(), 0)
}))

test('an answer handed over before its question closes it, as long as its hand-over is there', () => inHome(home => {
  const asking = savedTurn(CURSOR, 'Which synthetic colour?')
  home.hand(OWN, 1, { answered: [answerBy(asking, NOW - 2 * MINUTE)] })
  assert.deepEqual(home.pass(), OK)
  assert.equal(home.ack(OWN).outcome, 'ok')
  home.hand(PEER, 1, { captured: [asking] })
  assert.deepEqual(home.pass({ now: NOW + 1 }), OK)
  assert.deepEqual(home.records('Which synthetic colour?').map(record => record.isUnresolved), [false])
  assert.deepEqual(home.ack(PEER).recorded, [keyOf(asking)])
}))

for (const [what, step, opened] of [['no longer names the question', '- [~] Go on', [true]], ['shows it answered', '- [x] Blue or green?\n- [~] Go on', []]]) {
  test(`a turn whose block is cut off is not recorded, and the same hand-over is taken once the block is whole and ${what}`, () => inHome(home => {
    const words = 'Blue or green?'
    const asking = { ...savedTurn(CODEX, words), agent: 'codex', id: CODEX.slice(0, 8) }
    const cut = block(`- [x] ${words}\n- [~] Go on`, 'working')
    const open = () => (existsSync(home.ledgerFile) ? home.records(words) : []).map(record => record.isUnresolved)
    home.write('progress.md', cut.slice(0, cut.indexOf('<!-- /auto')))
    home.hand(OWN, 1, { captured: [asking] })
    assert.deepEqual(home.pass(), OK)
    assert.deepEqual(home.ack(OWN), { session: OWN, seq: 1, outcome: 'ok', resolve: null, recorded: [] })
    assert.deepEqual(open(), [])
    home.write('progress.md', block(step, 'working'))
    assert.deepEqual(home.pass(), OK)
    assert.deepEqual(home.ack(OWN).recorded, [keyOf(asking)])
    assert.deepEqual(open(), opened)
  }))
}

test('a turn the receipt names is not taken again when the rest of its hand-over is, so a newer asking of the same words keeps its time', () => inHome(home => {
  const words = 'Shall I rename the synthetic folder?'
  const [first, second] = [10, 6].map(minutes => savedTurn(CURSOR, words, NOW - minutes * MINUTE))
  const waiting = { ...savedTurn(CODEX, 'Blue or green?'), agent: 'codex', id: CODEX.slice(0, 8) }
  const cut = block('- [x] Blue or green?\n- [~] Go on', 'working')
  const open = () => home.records(words).filter(record => record.isUnresolved).length
  home.write('progress.md', cut.slice(0, cut.indexOf('<!-- /auto')))
  home.hand(OWN, 1, { captured: [first, waiting] })
  assert.deepEqual(home.pass(), OK)
  assert.deepEqual(home.ack(OWN).recorded, [keyOf(first)])
  home.hand(PEER, 1, { captured: [second] })
  assert.deepEqual(home.pass(), OK)
  // A pass that fails takes nothing back.
  const ledger = home.ledgerText()
  home.write('progress-questions.json', JSON.stringify({ version: 99 }))
  assert.equal(home.pass().word, 'fault\n')
  assert.deepEqual([home.ack(OWN).outcome, home.ack(OWN).recorded], ['fault', [keyOf(first)]])
  home.write('progress-questions.json', ledger)
  home.write('progress.md', block('- [~] Go on', 'working'))
  assert.deepEqual(home.pass(), OK)
  assert.deepEqual(home.ack(OWN).recorded, [first, waiting].map(keyOf))
  assert.equal(home.records('Blue or green?').length, 1)
  for (const [seq, minutes, left] of [[2, 8, 1], [3, 5, 0]]) {
    home.hand(PEER, seq, { answered: [answerBy(second, NOW - minutes * MINUTE)] })
    assert.deepEqual(home.pass(), OK)
    assert.equal(open(), left, `an answer ${minutes} minutes ago`)
  }
}))

test('of 129 sessions that hand over at once, a pass takes the 128 its receipt can name and the next pass takes the last', () => inHome(home => {
  const askings = Array.from({ length: 129 }, (_, n) => savedTurn(`${String(n).padStart(8, '0')}-1111-4222-8333-444444444444`, 'Which synthetic colour?'))
  // The last one has a number for a name, and is handed over last.
  const sessions = askings.map(({ session }, n) => n === 128 ? '1' : session)
  for (const [n, session] of sessions.entries()) home.hand(session, 1, { at: NOW - 1000 + n, captured: [askings[n]] })
  for (const [pass, named] of [[0, sessions.slice(0, 128)], [1, sessions.slice(1)]]) {
    assert.deepEqual(home.pass({ now: NOW + pass }), OK)
    assert.equal(home.records('Which synthetic colour?').length, 128 + pass)
    assert.deepEqual(sessions.filter(session => home.ack(session)), named)
    for (const session of named) assert.deepEqual(home.ack(session).recorded, [keyOf(askings[sessions.indexOf(session)])])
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

test('a turn its own block moved past is named and not opened again, and one asked after that block was written is', () => inHome(home => {
  const words = 'Blue or green?'
  const askedAt = at => ({ ...savedTurn(CODEX, words, at), agent: 'codex', id: CODEX.slice(0, 8) })
  const [before, after] = [askedAt(NOW - 10 * MINUTE), askedAt(NOW - MINUTE)]
  const open = () => (existsSync(home.ledgerFile) ? home.records(words) : []).filter(record => record.isUnresolved).length
  home.write('progress.md', block(`- [x] ${words}\n- [~] Go on`, 'working'))
  home.hand(OWN, 1, { captured: [before] })
  assert.deepEqual(home.pass(), OK)
  assert.deepEqual([open(), home.ack(OWN)], [0, { session: OWN, seq: 1, outcome: 'ok', resolve: null, recorded: [keyOf(before)] }])
  home.hand(OWN, 2, { captured: [before, after] })
  assert.deepEqual(home.pass(), OK)
  assert.deepEqual([open(), home.ack(OWN).recorded], [1, [keyOf(before), keyOf(after)]])
}))

for (const [what, step, resume] of [['has not started that step', ' ', CODEX], ['belongs to another session with the same short id', 'x', `${CODEX.slice(0, 8)}-9999-4999-8999-999999999999`]]) {
  test(`a turn whose block ${what} is opened`, () => inHome(home => {
    const words = 'Blue or green?'
    const asking = { ...savedTurn(CODEX, words, NOW - 10 * MINUTE), agent: 'codex', id: CODEX.slice(0, 8) }
    home.write('progress.md', block(`- [${step}] ${words}\n- [~] Go on`, 'working').replace(`resume=${CODEX}`, `resume=${resume}`))
    home.hand(OWN, 1, { captured: [asking] })
    assert.deepEqual(home.pass(), OK)
    assert.deepEqual(home.records(words).filter(record => record.isPresent).map(record => record.isUnresolved), [true])
    assert.deepEqual(home.ack(OWN).recorded, [keyOf(asking)])
  }))
}

test('the pass makes the ledger the pane\'s own order of steps makes from the same inputs', () => inHome(home => {
  // One of each: a block's question answered in its block, one resolved by a press, one answered by a later turn, a saved
  // turn handed over late, and a turn still in the inbox.
  const token = step => `- [${step}] Blue or green?\n<!-- question=${sha256('synthetic')}:1 -->`
  const [answered] = turnsOf(report(NOW - 30 * MINUTE, CURSOR, 'Shall I rename the synthetic folder?'))
  const [pressed] = turnsOf(report(NOW - 29 * MINUTE, PEER, 'Shall I keep the synthetic log?'))
  const [saved] = turnsOf(report(NOW - 18 * MINUTE, CURSOR, 'Which synthetic month?'))
  const waiting = report(NOW - 5 * MINUTE, PEER, 'Which synthetic week?')
  const asked = parseProgress(block(token('?')))
  const start = q.observeQuestions(q.emptyQuestions(), asked, null, [], NOW - 25 * MINUTE, true, 'seed', undefined, [answered, pressed]).ledger
  const source = block(token('x'), 'working')
  const press = start.records.find(record => record.words === 'Shall I keep the synthetic log?')
  const evidence = [answerBy(answered, NOW - 20 * MINUTE)]
  home.write('progress.md', source)
  home.write('progress-questions.json', q.compactQuestionsJson(start))
  const inbox = statSync(home.report(waiting)).mtimeMs
  home.hand(OWN, 1, { captured: [saved], answered: evidence, resolve: { id: press.id, text: press.source.text } })
  assert.deepEqual(home.pass(), OK)
  const made = home.ledger()

  // register.tsx passQuestions, step by step.
  const incarnation = made.records.find(record => record.words === 'Which synthetic month?').incarnation
  const projects = parseProgress(source)
  const turns = [...turnsOf({ ...waiting, at: inbox }), saved]
  const savedAt = JSON.stringify(saved)
  const observe = (ledger, proofs) => {
    const seen = q.observeQuestions(ledger, projects, null, [], NOW, true, incarnation, proofs, turns, evidence).ledger
    return { ...seen, records: seen.records.map(record => record.producerSources?.includes(savedAt) ? { ...record, firstObserved: Math.min(record.firstObserved, saved.sourceAt) } : record) }
  }
  const baseline = q.resolveQuestion(start, press.id, NOW)
  const first = observe(baseline, { retired: [], consumed: [] })
  const copies = q.copiesToKeep(start, first, []).map(copy => ({ version: 1, ...copy }))
  const retired = q.identitiesToRetire(start, first, q.resolvedQuestionsToRetire(baseline, projects, null, turns)).map(id => sha256(id))
  const expected = observe(q.resolveQuestion(q.withCaptures(start, copies), press.id, NOW), { retired, consumed: [] })
  // The folder's listing decides where new questions go in the list, so both are read in the order of their ids.
  const inOrder = ledger => ({ ...ledger, records: [...ledger.records].sort((a, b) => (a.id < b.id ? -1 : 1)) })
  assert.deepEqual(inOrder(made), JSON.parse(JSON.stringify(inOrder(expected))))
  assert.deepEqual(home.records('Which synthetic month?').map(record => record.firstObserved), [saved.sourceAt])
  assert.deepEqual(made.records.filter(record => !record.isUnresolved).map(record => record.words).sort(), ['Blue or green?', 'Shall I keep the synthetic log?', 'Shall I rename the synthetic folder?'])
  assert.deepEqual(readdirSync(home.dir).filter(name => /-questions-retired-/.test(name)).sort(), retired.map(hash => `progress-questions-retired-${hash}.json`).sort())
  assert.deepEqual(home.ack(OWN).recorded, [keyOf(saved)])
  assert.deepEqual(home.covered(), { progress: markOf(join(home.dir, 'progress.md')), ledger: markOf(home.ledgerFile), answered: null })
}))

test('a hand-over or a receipt that is not wholly known is not read', () => {
  assert.ok(handover, 'hooks/question-handover.ts')
  const [turn] = turnsOf(report(NOW, CURSOR, 'Which synthetic month?'))
  const good = { v: 1, session: OWN, seq: 1, at: NOW, captured: [turn], answered: [answerBy(turn, NOW)], resolve: { id: `question:${'a'.repeat(64)}:1`, text: 'Which?' } }
  assert.deepEqual(handover.parseHandover(handover.handoverJson(good)), good)
  const bad = [
    { v: 2 }, { seq: 1.5 }, { at: -1 }, { at: '1' },
    { captured: {} }, { captured: [{ ...turn, text: null }] }, { captured: [{ ...turn, id: undefined }] }, { captured: [{ ...turn, isQuestion: false }] }, { captured: [{ ...turn, sourceRevisions: ['x'] }] }, { answered: [{ ...answerBy(turn, NOW), event: 'end' }] }, { answered: [{ ...answerBy(turn, NOW), event: ['turn'] }] }, { answered: [{ ...answerBy(turn, NOW), answer: 7 }] }, { captured: Array(51).fill(turn) }, { resolve: { id: 'question:1', text: 'Which?' } }, { resolve: undefined },
    ...['', '..', 'a/b', 'a\\b', '__proto__', 'x'.repeat(200), 'a:b'].map(session => ({ session })),
  ]
  for (const one of bad) assert.equal(handover.parseHandover(JSON.stringify({ ...good, ...one })), null, JSON.stringify(one).slice(0, 80))
  assert.equal(handover.parseHandover(JSON.stringify(good).slice(0, -1)), null)
  assert.equal(handover.parseHandover(JSON.stringify({ ...good, captured: [{ ...turn, fullText: 'x'.repeat(1024 * 1024) }] })), null)
  // A turn there is no room for is left out, never an answer or a press; over 50 turns the oldest go first.
  const read = captured => handover.parseHandover(handover.handoverJson({ ...good, captured }))
  for (const at of [NOW - 1, NOW, NOW + 1]) assert.deepEqual(read([{ ...turn, at, fullText: 'x'.repeat(1024 * 1024) }, turn]), good)
  assert.equal(handover.handoverJson({ ...good, resolve: { ...good.resolve, text: 'x'.repeat(1024 * 1024) } }), null)
  // To the byte: the turn that just fits goes, one byte more and it waits for the next hand-over while a smaller one goes.
  const bytes = captured => Buffer.byteLength(JSON.stringify({ ...good, captured }))
  for (const before of [[], [{ ...turn, at: turn.at - 1 }]]) {
    const long = more => ({ ...turn, fullText: 'x'.repeat(turn.fullText.length + 1024 * 1024 - bytes([...before, turn]) + more) })
    assert.equal(bytes([...before, long(0)]), 1024 * 1024)
    const sizes = captured => read(captured).captured.map(one => [one.at, one.fullText.length])
    const last = { ...turn, at: turn.at + 1 }
    assert.deepEqual(sizes([...before, long(0)]), [...before, long(0)].map(one => [one.at, one.fullText.length]))
    assert.deepEqual(sizes([...before, long(1), last]), [...before, last].map(one => [one.at, one.fullText.length]))
  }
  const many = Array.from({ length: 1000 }, (_, n) => ({ ...turn, at: NOW - n, sourceRevisions: [sha256(String(n))] }))
  const first = read(many)
  assert.deepEqual(first.captured, many.slice(-50).reverse())
  const named = { v: 1, at: NOW, covered: { progress: null, ledger: null, answered: null }, acks: [{ session: OWN, seq: 1, outcome: 'ok', resolve: null, recorded: first.captured.map(keyOf) }] }
  assert.deepEqual(handover.parseReceipt(handover.receiptJson(named)), named, 'the receipt has room to name them all')

  const receipt = { v: 1, at: NOW, covered: { progress: { size: 1, mtimeMs: 2.5 }, ledger: null, answered: null }, acks: [{ session: OWN, seq: 1, outcome: 'ok', resolve: { id: good.resolve.id, kind: 'changed' }, recorded: ['a'.repeat(64)] }] }
  const [ack] = receipt.acks
  assert.deepEqual(handover.parseReceipt(handover.receiptJson(receipt)), receipt)
  for (const one of [{ v: 2 }, { covered: null }, { acks: { [OWN]: ack } }, { acks: [{ ...ack, outcome: 'done' }] }, { acks: [{ ...ack, outcome: ['ok'] }] }, { acks: [{ ...ack, session: '../x' }] }]) assert.equal(handover.parseReceipt(JSON.stringify({ ...receipt, ...one })), null)
  // The 128 sessions answered last, a number among them, with room for 50 turns of each.
  const acksOf = (sessions, turns) => ({ ...receipt, acks: Array.from({ length: sessions }, (_, n) => ({ ...ack, session: n === 20 ? '1' : `${n}`.padStart(128, 's'), recorded: Array(turns).fill('a'.repeat(64)) })) })
  assert.deepEqual(handover.parseReceipt(handover.receiptJson(acksOf(128, 50))), acksOf(128, 50))
  assert.deepEqual(handover.parseReceipt(handover.receiptJson(acksOf(136, 1))), { ...receipt, acks: acksOf(136, 1).acks.slice(8) })
})
