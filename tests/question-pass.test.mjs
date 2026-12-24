// `--question-pass` (#417): the board script saves the question file once and ends. The real bundled script in throwaway homes,
// with made-up questions. A preload sets the clock and the ids, and stops or disturbs a run at a chosen place.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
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
let q, sha256, blockId
try {
  q = await import('../hooks/questions.ts')
  ;({ blockId } = await import('../hooks/inbox.ts'))
  ;({ sha256 } = await import('../hooks/sha256.ts'))
} finally { loader.deregister() }

// Noon, so that no run crosses midnight.
const NOW = new Date().setHours(12, 0, 0, 0)
const MINUTE = 60_000
const ASKING = 'aaaaaaaa-1111-4222-8333-444444444444'
const EARLIER = 'bbbbbbbb-1111-4222-8333-444444444444'
const CODEX = 'dddddddd-1111-4222-8333-444444444444'
const COLOUR = 'Which synthetic colour?'
const OK = { word: 'ok\n', status: 0, notes: '' }
const FAULT = { word: 'fault\n', status: 1, notes: '' }

const END = `<!-- /auto session=${CODEX.slice(0, 8)} -->\n`
const block = (steps, state = 'waiting', updated = NOW - 2 * MINUTE) => `## Synthetic
<!-- auto session=${CODEX.slice(0, 8)} agent=codex resume=${CODEX} state=${state} updated=${new Date(updated).toISOString()} -->
### Synthetic block
${steps}
${END}`
const QUIET = '## Synthetic\n### Hand-kept\n- [ ] Nothing to ask\n'

const inHome = run => {
  const dir = mkdtempSync(join(tmpdir(), 'question-pass-'))
  const progress = join(dir, 'progress.md')
  const script = join(dir, 'agent-board.mjs')
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:AGENT_BOARD_|CLAUDE_|CODEX_|XDG_|GROK_|HERMES_|OPENCODE_|OPENCLAW_|DSH_)/i.test(name))),
    HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: dir, LOCALAPPDATA: join(dir, 'AppData', 'Local'), APPDATA: join(dir, 'AppData', 'Roaming'),
    ...codexHomes(join(dir, '.codex')), CLAUDE_PROGRESS_FILE: progress, NO_COLOR: '1', AGENT_BOARD_NO_OPEN: '1',
  }
  const home = {
    dir, progress,
    file: name => join(dir, name),
    text: name => readFileSync(join(dir, name), 'utf8'),
    write: (name, text, at = NOW - MINUTE) => {
      const file = join(dir, name)
      writeFileSync(file, text)
      utimesSync(file, new Date(at), new Date(at))
      return file
    },
    // A question a session asked, as its hook leaves it in the inbox.
    ask: (session, words, at = NOW - 4 * MINUTE) => {
      mkdirSync(join(dir, 'progress-inbox'), { recursive: true })
      return home.write(join('progress-inbox', `cursor-turn-${at}-synthetic.json`), JSON.stringify({ session_id: session, cwd: '/work/Synthetic', last_assistant_message: words }))
    },
    // The clock stands at noon and moves on by what the script waits for, which then takes a moment only.
    pass: (fault = '') => home.run(`let clock = ${NOW}
Date.now = () => clock
const wait = globalThis.setTimeout
globalThis.setTimeout = (run, ms, ...rest) => wait(() => { clock += ms; run(...rest) }, Math.min(ms, 10))
crypto.randomUUID = () => '00000000-0000-4000-8000-000000000000'
${fault}`),
    run: preload => {
      const file = join(dir, 'preload.cjs')
      writeFileSync(file, `const fs = require('node:fs')\nconst crypto = require('node:crypto')\n${preload}\nrequire('node:module').syncBuiltinESMExports()\n`)
      const ran = spawnSync(process.execPath, ['-r', file, script, '--question-pass'], { cwd: dir, env, encoding: 'utf8', timeout: 30_000, windowsHide: true })
      assert.equal(ran.error, undefined)
      return { word: ran.stdout, status: ran.status, notes: ran.stderr }
    },
    ledger: () => {
      const ledger = q.parseQuestions(home.text('progress-questions.json'))
      assert.notEqual(ledger, null, 'the question file reads')
      return ledger
    },
    // Each saved question's words, and whether it is open.
    saved: () => home.ledger().records.map(record => [record.words, record.isUnresolved]).sort(),
    // Every file beside progress.md that the run can touch, by name, with its bytes.
    files: () => Object.fromEntries(readdirSync(dir).filter(name => name.startsWith('progress')).filter(name => name !== 'progress-inbox').sort().map(name => [name, home.text(name)])),
    copies: () => readdirSync(dir).filter(name => name.startsWith('progress-questions-source-')).map(name => {
      const { record, disposition } = JSON.parse(home.text(name))
      return [record.words, disposition]
    }).sort(),
    // One for each question that left the board unanswered.
    proofs: () => readdirSync(dir).filter(name => name.startsWith('progress-questions-retired-')),
    copied: () => readdirSync(dir).filter(name => name.startsWith('progress-questions-source-')).map(name => JSON.parse(home.text(name)).record),
  }
  try {
    home.write('progress.md', QUIET)
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path: progress, lang: 'en' })}\n${BOARD_SCRIPT}`)
    run(home)
  } finally { removeTree(dir) }
}

test('a run saves a new question into a question file over 5 MiB, with its copy, and keeps the 1,400 older ones', () => inHome(home => {
  const records = Array.from({ length: 1400 }, (_, n) => {
    const scope = q.questionScope('Synthetic', 'codex', `syn${n}`)
    const words = `Synthetic closed question ${n}?`
    return {
      id: `question:${sha256(JSON.stringify([scope, words, 1, 1, 'seed']))}:${n + 100}`, scope, words, occurrence: 1, copies: 1, isWaiting: false, isPresent: false, firstObserved: 1, incarnation: 'seed', producer: '', isUnresolved: false, resolvedAt: 2,
      source: { kind: 'block', project: 'Synthetic', task: '', context: 'made up '.repeat(480), text: words, agent: 'codex', session: `syn${n}`, data: '{}' },
    }
  })
  const file = home.write('progress-questions.json', q.compactQuestionsJson({ ...q.emptyQuestions(), next: 1500, records }))
  assert.ok(statSync(file).size > 5 * 1024 * 1024)
  home.ask(ASKING, COLOUR)
  // Each look has a wait of more than a second before it. The first look saves and the second finds nothing: a third ends the run here.
  const twice = `const timer = globalThis.setTimeout
let looks = 0
globalThis.setTimeout = (run, ms, ...rest) => { if (ms > 1000 && ++looks > 2) process.exit(9); return timer(run, ms, ...rest) }`
  assert.deepEqual(home.pass(twice), OK)
  const after = home.ledger().records
  assert.deepEqual(after.filter(record => record.words !== COLOUR), records)
  assert.deepEqual(after.filter(record => record.words === COLOUR).map(record => record.isUnresolved), [true])
  assert.deepEqual(home.copies(), [[COLOUR, 'unresolved']])
}))

test('a question ticked off in a progress.md written a moment ago is closed by the same run, once the file has stood still for a second', () => inHome(home => {
  home.write('progress.md', block('- [?] Blue or green?'))
  assert.deepEqual(home.pass(), OK)
  assert.deepEqual(home.saved(), [['Blue or green?', true]])
  // A real clock from here on, and the real wait.
  const later = NOW + MINUTE
  home.write('progress.md', block('- [x] Blue or green?', 'waiting', later - 500), later - 500)
  const start = performance.now()
  assert.deepEqual(home.run(`Date.now = () => ${later} + performance.now()`), OK)
  assert.ok(performance.now() - start >= 1000)
  assert.deepEqual(home.saved(), [['Blue or green?', false]])
  assert.deepEqual(home.copies(), [['Blue or green?', 'resolved'], ['Blue or green?', 'unresolved']])
}))

test('a progress.md that a session writes again while the run looks is looked at again, and what it says then is saved', () => inHome(home => {
  home.write('progress.md', block('- [?] Blue or green?'))
  home.write('new.md', block('- [?] Small or large?'), NOW)
  // The question file is read after progress.md, so there the first look finds an older text than the disk holds.
  const fault = `const read = fs.readFileSync
let looks = 0
fs.readFileSync = (file, ...rest) => {
  if (/progress-questions\\.json$/.test(String(file)) && clock > ${NOW} && ++looks === 1) fs.copyFileSync(${JSON.stringify(home.file('new.md'))}, ${JSON.stringify(home.progress)})
  return read(file, ...rest)
}`
  assert.deepEqual(home.pass(fault), OK)
  assert.deepEqual(home.saved(), [['Small or large?', true]])
}))

test('a progress.md that a session writes again at the very moment the question file is saved is looked at once more before the run says ok', () => inHome(home => {
  home.write('progress.md', block('- [?] Blue or green?'))
  home.write('new.md', block('- [?] Small or large?'), NOW)
  // The last thing before the question file gets its name is past every check of progress.md in that look.
  assert.deepEqual(home.pass(`let isNew = false
for (const name of ['renameSync', 'linkSync']) {
  const place = fs[name]
  fs[name] = (from, to) => {
    if (!isNew && /progress-questions\\.json$/.test(String(to))) { isNew = true; fs.copyFileSync(${JSON.stringify(home.file('new.md'))}, ${JSON.stringify(home.progress)}) }
    return place(from, to)
  }
}`), OK)
  // The older question is off the board, with its proof, and the newer one waits.
  assert.deepEqual(home.ledger().records.map(record => [record.words, record.isWaiting]), [['Blue or green?', false], ['Small or large?', true]])
  assert.equal(home.proofs().length, 1)
}))

test('a progress.md that a session writes again after the last look has read it, with nothing to save, is looked at once more', () => inHome(home => {
  home.write('progress.md', block('- [ ] Blue'))
  assert.deepEqual(home.pass(), OK)
  home.write('new.md', block('- [?] Small or large?'), NOW)
  // A look with nothing to save reads the file, reads it again as it opens the question file, and once more at its end.
  assert.deepEqual(home.pass(`const read = fs.readFileSync
let reads = 0
fs.readFileSync = (file, ...rest) => {
  const text = read(file, ...rest)
  if (file === ${JSON.stringify(home.progress)} && clock > ${NOW} && ++reads === 2) fs.copyFileSync(${JSON.stringify(home.file('new.md'))}, file)
  return text
}`), OK)
  assert.deepEqual(home.saved(), [['Small or large?', true]])
}))

test('a new question below a step that was ticked off, with the report of the older one still in the inbox, has one id in the question file and its copy', () => inHome(home => {
  const token = `<!-- question=${'e'.repeat(64)}:1 -->`
  const asked = steps => block(steps).replaceAll(CODEX.slice(0, 8), blockId('cursor', CODEX)).replace('agent=codex', 'agent=cursor').replace(/resume=\S+/, `resume=${CODEX}`)
  home.write('progress.md', asked(`- [?] Blue or green?\n${token}`))
  home.ask(CODEX, 'Blue or green?')
  assert.deepEqual(home.pass(), OK)
  assert.deepEqual(home.saved(), [['Blue or green?', true]])
  home.write('progress.md', asked(`- [x] Blue or green?\n${token}\n- [?] Small or large?`))
  assert.deepEqual(home.pass(), OK)
  const small = [...home.ledger().records, ...home.copied()].filter(record => record.words === 'Small or large?')
  assert.equal(small.length, 2)
  assert.equal(new Set(small.map(record => record.id)).size, 1)
}))

test('a look that cannot see how old progress.md is does not count: the question that left the board is closed by the next one, with its proof', () => inHome(home => {
  home.write('progress.md', block('- [?] Blue or green?'))
  assert.deepEqual(home.pass(), OK)
  home.write('progress.md', block('- [ ] Blue'))
  // The run asks how old the file is before and after its wait; the first time inside a look fails.
  assert.deepEqual(home.pass(`const stat = fs.statSync
let isRefused = false
fs.statSync = (file, ...rest) => {
  if (!isRefused && clock > ${NOW} && /progress\\.md$/.test(String(file)) && new Error().stack.includes('readBoardView')) { isRefused = true; throw Object.assign(new Error('held'), { code: 'EBUSY' }) }
  return stat(file, ...rest)
}
process.on('exit', () => { if (!isRefused) process.exitCode = 9 })`), OK)
  assert.deepEqual(home.ledger().records.map(record => [record.words, record.isWaiting]), [['Blue or green?', false]])
  assert.equal(home.proofs().length, 1)
}))

test('a progress.md that goes away while the run waits: nothing is saved until it is back, and with none at the end the run says fault', () => inHome(home => {
  home.write('progress.md', block('- [?] Blue or green?'))
  home.ask(ASKING, COLOUR)
  const before = home.files()
  const gone = until => `const text = fs.readFileSync(${JSON.stringify(home.progress)})
fs.unlinkSync(${JSON.stringify(home.progress)})
const stat = fs.statSync
const time = { mtimeMs: ${NOW - MINUTE}, size: text.length }
let isBack = false
fs.statSync = (file, ...rest) => {
  if (!isBack && clock === ${NOW} && file === ${JSON.stringify(home.progress)}) return time
  if (!isBack && clock >= ${until} && file === ${JSON.stringify(home.progress)}) { isBack = true; fs.writeFileSync(file, text) }
  return stat(file, ...rest)
}`
  assert.deepEqual(home.pass(gone(Infinity)).word, FAULT.word)
  delete before['progress.md']
  assert.deepEqual(home.files(), before)
  home.write('progress.md', block('- [?] Blue or green?'))
  assert.deepEqual(home.pass(gone(NOW + 2000)), OK)
  assert.deepEqual(home.saved(), [['Blue or green?', true], [COLOUR, true]])
}))

test('a progress.md another program holds for a moment is read at a later look, and the run says nothing about it', () => inHome(home => {
  home.write('progress.md', block('- [?] Blue or green?'))
  assert.deepEqual(home.pass(`const read = fs.readFileSync
fs.readFileSync = (file, ...rest) => {
  if (/progress\\.md$/.test(String(file)) && clock < ${NOW + 2000}) throw Object.assign(new Error('held'), { code: 'EBUSY' })
  return read(file, ...rest)
}`), OK)
  assert.deepEqual(home.saved(), [['Blue or green?', true]])
}))

test('a progress.md another program holds for the whole run: fault, one note that names the reason, and nothing is written', () => inHome(home => {
  home.ask(ASKING, COLOUR)
  const before = home.files()
  const { word, status, notes } = home.pass(`const read = fs.readFileSync
fs.readFileSync = (file, ...rest) => {
  if (/progress\\.md$/.test(String(file))) throw Object.assign(new Error('held'), { code: 'EBUSY' })
  return read(file, ...rest)
}`)
  assert.deepEqual([word, status], [FAULT.word, FAULT.status])
  assert.match(notes, /^Another program has your progress file open[^\n]*\n$/)
  assert.deepEqual(home.files(), before)
}))

test('a finished task is in the day journal once after two runs, and a run that cannot write the journal says fault', () => inHome(home => {
  const day = new Date(NOW)
  const journal = `progress-journal-${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}.md`
  home.write('progress.md', block('- [x] Painted it', 'done', NOW))
  home.ask(ASKING, COLOUR)
  const refused = home.pass(`for (const name of ['renameSync', 'linkSync']) {
  const place = fs[name]
  fs[name] = (from, to) => { if (/progress-journal-/.test(String(to))) throw Object.assign(new Error('refused'), { code: 'EACCES' }); return place(from, to) }
}`)
  assert.deepEqual(refused, FAULT)
  assert.deepEqual([home.saved(), home.copies()], [[[COLOUR, true]], [[COLOUR, 'unresolved']]], 'the question is saved all the same')
  assert.deepEqual([home.pass(), home.pass()], [OK, OK])
  assert.equal(home.text(journal).split('Synthetic block').length - 1, 1)
}))

test('a question file of an unknown version stays as it is, byte for byte, and the run says fault', () => inHome(home => {
  const text = `${JSON.stringify({ version: 2, next: 1, records: [], legacy: {}, note: 'a later version' }, null, 3)}\n`
  home.write('progress-questions.json', text)
  home.ask(ASKING, COLOUR)
  assert.deepEqual(home.pass(), FAULT)
  assert.equal(home.text('progress-questions.json'), text)
  assert.deepEqual(home.copies(), [])
}))

test('a question file cut short is put aside as an open board does it, and the copies beside it bring its questions back', () => inHome(home => {
  const asked = home.ask(EARLIER, 'Which synthetic shape?', NOW - 9 * MINUTE)
  assert.deepEqual(home.pass(), OK)
  // A session has taken the report since, so only the copy still holds that question.
  unlinkSync(asked)
  const cut = home.text('progress-questions.json').slice(0, -40)
  home.write('progress-questions.json', cut)
  home.ask(ASKING, COLOUR)
  assert.deepEqual(home.pass(), OK)
  assert.deepEqual(home.saved(), [[COLOUR, true], ['Which synthetic shape?', true]])
  const aside = readdirSync(home.dir).filter(name => name.startsWith('progress-questions.json.torn-'))
  assert.deepEqual(aside.map(home.text), [cut])
}))

// Stops the run where a kill would: nothing after that call happens.
const STOP = {
  'before the question file is replaced': `const rename = fs.renameSync
fs.renameSync = (from, to) => { if (/progress-questions\\.json$/.test(String(to))) process.exit(9); return rename(from, to) }`,
  'after the question file and before its copies': `const open = fs.openSync
fs.openSync = (file, ...rest) => { if (/-questions-source-[a-f0-9]{64}\\.json$/.test(String(file)) && rest[0] === 'wx') process.exit(9); return open(file, ...rest) }`,
}
for (const [place, fault] of Object.entries(STOP)) {
  test(`a run killed ${place} loses nothing: the next one ends with the same files, byte for byte, as an unstopped run`, () => {
    const start = home => {
      home.write('progress-questions.json', q.compactQuestionsJson(q.emptyQuestions()))
      home.write('progress.md', block('- [?] Blue or green?'))
      home.ask(ASKING, COLOUR)
    }
    const ends = []
    for (const isKilled of [false, true]) {
      inHome(home => {
        start(home)
        if (isKilled) {
          const before = home.text('progress-questions.json')
          assert.equal(home.pass(fault).status, 9)
          assert.equal(home.text('progress-questions.json') === before, place.startsWith('before'))
          assert.deepEqual(home.copies(), [])
        }
        assert.deepEqual(home.pass(), OK)
        assert.deepEqual(home.copies(), [['Blue or green?', 'unresolved'], [COLOUR, 'unresolved']])
        ends.push(home.files())
      })
    }
    // A kill in the middle of the save leaves the half-done file too. An open board and the pane remove it after a day.
    const left = Object.keys(ends[1]).filter(name => /^progress-questions\.json\.\d+\.[a-z0-9]+\.board-tmp$/.test(name))
    assert.equal(left.length, place.startsWith('before') ? 1 : 0)
    for (const name of left) delete ends[1][name]
    assert.deepEqual(ends[1], ends[0])
  })
}

test('a progress.md whose last block has no end yet is left for a later run', () => inHome(home => {
  home.write('progress.md', block('- [?] Blue or green?'))
  assert.deepEqual(home.pass(), OK)
  home.ask(ASKING, COLOUR)
  home.write('progress.md', block('- [x] Blue or green?').replace(END, ''), NOW)
  const before = home.files()
  assert.deepEqual(home.pass(), FAULT)
  assert.deepEqual(home.files(), before)
  // Ten seconds later nobody is writing it any more: the cut-off block keeps its question, and the new one is saved.
  utimesSync(home.progress, new Date(NOW - 11_000), new Date(NOW - 11_000))
  assert.deepEqual(home.pass(), OK)
  assert.deepEqual(home.saved(), [['Blue or green?', true], [COLOUR, true]])
}))

test('with no progress.md the run makes no file and says fault', () => inHome(home => {
  unlinkSync(home.progress)
  home.ask(ASKING, COLOUR)
  home.write('preload.cjs', '')
  const before = readdirSync(home.dir)
  assert.deepEqual(home.pass(), FAULT)
  assert.deepEqual(readdirSync(home.dir), before)
}))

test('while another program holds the lock of the question files the run says fault, and the next one writes the copy', () => inHome(home => {
  const lock = home.file('progress-questions.json.agent-board-lock')
  writeFileSync(lock, JSON.stringify({ version: 1, pid: process.pid, started: Math.round(performance.timeOrigin), token: 'a'.repeat(32) }))
  home.ask(ASKING, COLOUR)
  const { word, status, notes } = home.pass()
  assert.deepEqual([word, status], [FAULT.word, FAULT.status])
  assert.match(notes, /could not write queued question capture/)
  assert.deepEqual([home.saved(), home.copies()], [[[COLOUR, true]], []])
  unlinkSync(lock)
  assert.deepEqual(home.pass(), OK)
  assert.deepEqual([home.saved(), home.copies()], [[[COLOUR, true]], [[COLOUR, 'unresolved']]])
}))
