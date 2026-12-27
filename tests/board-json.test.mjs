import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { BOARD_SCRIPT } from '../hooks/board-script.ts'

const loadSources = async () => {
  const loader = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(new URL('../hooks/', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return nextResolve(`${specifier}.ts`, context)
      return nextResolve(specifier, context)
    },
  })
  try {
    return await Promise.all([import('../hooks/board-json.ts'), import('../hooks/serve.ts'), import('../hooks/view.ts'), import('../hooks/parse.ts'), import('../hooks/strings.ts'), import('../hooks/board.ts')])
  } finally { loader.deregister() }
}

const [{ BOARD_JSON_SCHEMA, boardDocument, collectFinished }, { serveModel, serveAction }, { buildView }, { parseProgress }, { STRINGS }, { boardItems, boardText, clipped, plain, redact }] = await loadSources()
const NOW = Date.parse('2026-11-04T12:00:00Z')
const MINUTE = 60_000
const block = (id, agent, state, title, steps, at = NOW) => `<!-- auto session=${id} agent=${agent} state=${state} updated=${new Date(at).toISOString()} -->
### ${title}
${steps}
<!-- /auto session=${id} -->
`
const progress = (now = NOW) => `## synthetic-api
${block('a1000001', 'codex', 'waiting', 'Choose the limit', '- [?] Limit — 100 or 300 a minute?', now - MINUTE)}
${block('a1000002', 'cursor', 'working', 'Restore the config', '- [!] Config is missing — Need the sample file', now - 2 * MINUTE)}
${block('a1000003', 'opencode', 'working', 'Check endpoints', '- [x] Read the route list\n- [~] Compare responses', now - 4 * MINUTE)}
${block('a1000004', 'codex', 'waiting', 'Wait for CI', '- [>] Waiting for CI', now - 31 * MINUTE)}
${block('a1000005', 'cursor', 'ended', 'Stopped investigation', '- [ ] Read the next log', now - 2 * 60 * MINUTE)}
${block('a1000006', 'opencode', 'done', 'Fixed the links', '- [x] Checked every link', now - 10 * MINUTE)}
${block('a1000007', 'codex', 'done', 'Earlier completed task', '- [x] Checked the fixture', now - 2 * 24 * 60 * MINUTE)}
## personal
### Undated task
- [ ] Read the proposal
`
const groupOptions = (now = NOW, repoOf = () => null) => ({ now, repoOf, versions: { board: '0.0.0', package: null }, unreadable: [] })
const viewOf = (source = progress(), s = STRINGS.en, now = NOW) => buildView(parseProgress(source), [], null, now, 0, {}, s)
const documentOf = (view, s = STRINGS.en, group = groupOptions()) => boardDocument(view, [], ['synthetic-api · Reviewed the fixture'], s, '/synthetic-home', false, NOW, group)

test('the board document has a schema version, the questions that need the person, and working, waiting and done rows', () => {
  const view = { ...viewOf(), warning: 'Synthetic warning', details: 'Synthetic details' }
  const before = structuredClone(view)
  const document = documentOf(view)
  assert.equal(BOARD_JSON_SCHEMA, 1)
  assert.equal(document.schemaVersion, 1)
  assert.equal(document.generatedAt, new Date(NOW).toISOString())
  assert.equal(document.lang, 'en')
  assert.deepEqual(document.counts, { needs: 2, questions: 1, stuck: 1, queued: 0, working: 1, waiting: 2, stopped: 1, doneRecently: 2 })
  assert.deepEqual(document.needs.map(one => one.kind), ['question', 'stuck'])
  assert.deepEqual(document.needs[0].options, ['100', '300 a minute'])
  assert.equal(document.needs[0].askedAt, new Date(NOW - MINUTE).toISOString())
  assert.equal(document.needs[1].note, 'Need the sample file')
  assert.deepEqual(document.working[0], {
    agent: 'opencode', project: 'synthetic-api', title: 'Check endpoints', step: 'Compare responses',
    done: 1, total: 2, updatedAt: new Date(NOW - 4 * MINUTE).toISOString(), age: '4 min ago', state: 'working', isUnsure: false,
  })
  assert.equal(document.waiting.find(one => one.title === 'Wait for CI').isUnsure, false)
  const unknown = document.waiting.find(one => one.title === 'Undated task')
  assert.equal(unknown.updatedAt, null)
  assert.equal(unknown.age, STRINGS.en.pgUnknownAge)
  assert.equal(unknown.isUnsure, true)
  assert.equal(document.stopped[0].title, 'Stopped investigation')
  assert.deepEqual(document.doneRecently.map(one => one.title), ['Fixed the links', 'Earlier completed task'])
  assert.deepEqual(document.doneToday, ['synthetic-api · Reviewed the fixture'])
  assert.deepEqual(document.notices, ['Synthetic warning', 'Synthetic details'])
  assert.deepEqual(view, before, 'serializing does not mutate its input')
  const fallback = boardDocument(view, [], [], STRINGS.en, '', false, NOW)
  assert.equal(fallback.counts.needs, serveModel(view, [], STRINGS.en).asks.length)
  assert.deepEqual(fallback.working, document.working)
  for (const s of Object.values(STRINGS)) {
    const future = documentOf(viewOf(`## synthetic\n${block('a1000008', 'codex', 'working', 'Future clock', '- [~] Check the clock', NOW + 60 * MINUTE)}`, s), s)
    assert.equal(future.working[0].isUnsure, true)
    assert.equal(future.working[0].age, s.futureTimeUnknown)
    assert.equal(future.lang, s.lang)
    assert.ok(s.boardUsage.includes('--json') && s.boardUsageAll.includes('[--json]'))
    assert.ok(s.boardUsageAll.includes('[--print]'))
    assert.ok(!s.boardUsage.includes('--chat') && !s.boardUsageAll.includes('--chat'))
  }
})

test('the board document marks a quiet placeholder row unsure with its age and state (#1317)', () => {
  // The Antigravity closed-window case: Stop was the last event, only the
  // hook's placeholder is open, quiet past 30 min, no live process.
  const view = viewOf(`## synthetic\n${block('a1000009', 'antigravity', 'waiting', 'Closed window work', '- [ ] Waiting for the next instruction', NOW - 31 * MINUTE)}`)
  const document = documentOf(view)
  const row = document.waiting.find(one => one.title === 'Closed window work')
  assert.ok(row, 'the unsure row stays on its shelf, outside Needs you')
  assert.equal(row.state, 'unsure')
  assert.equal(row.isUnsure, true)
  assert.equal(row.age, '31 min ago')
  assert.equal(document.counts.needs, 0)
  assert.equal(document.counts.working, 0)
  assert.equal(document.counts.waiting, 1)

  // The same row 29 min quiet is still waiting, not unsure.
  const fresh = documentOf(viewOf(`## synthetic\n${block('a1000009', 'antigravity', 'waiting', 'Closed window work', '- [ ] Waiting for the next instruction', NOW - 29 * MINUTE)}`))
  const still = fresh.waiting.find(one => one.title === 'Closed window work')
  assert.equal(still.state, 'waiting')
  assert.equal(still.isUnsure, false)
  assert.equal(still.age, '29 min ago')
})

test('the board document hides the home folder and known credential forms, as the chat board does', () => {
  const home = 'C:\\Users\\Jane Doe'
  const credentials = 'key=short-value token: ghp_abc123 password: hunter2 key: abcdef0123456789abcdef0123456789 key: hunter3 2FA token: 482913'
  const token = ['ghp', '16C7e42F292c6912E7710c838347Ae178B4a'].join('_')
  const secrets = `${credentials} OPENAI_API_KEY=sk-test1234567890abcdef Bearer abcDEF123 Basic dXNlcjpwYXNz https://ci.example.com/run?t=abc123&page=2 postgres://app:${'x'.repeat(100)}/K7MDENG@dbhost ${token}`
  const view = viewOf(`## jane doe\n${block('a1000010', 'codex', 'working', `Read ${home}\\notes.md`, `- [~] Open ${home}\\site\\links.md and set ${secrets}`)}`)
  const original = view.groups[0].rows[0]
  const text = `Use ${home}\\notes.md with ${secrets}`
  const long = `Long ${'readable words '.repeat(45)} ${home}\\private`
  const synthetic = {
    ...view,
    warning: text,
    details: long,
    waiting: [{ ...viewOf().waiting[0], project: 'JANE DOE', agent: text, task: text, text: `Use ghp_ab\u0001c123 ${home}\\file`, note: text, kind: 'choose', options: [text, 'Keep token: budget and key: 100'], at: NOW }],
    groups: [{ project: 'jane doe', rows: [{ ...original, title: text, steps: [{ ...original.steps[0], text }], agent: 'codex' }] }],
  }
  const document = boardDocument(synthetic, [], [text], STRINGS.en, home, true, NOW, groupOptions())
  const output = JSON.stringify(document)
  for (const secret of ['Jane Doe', 'jane doe', 'JANE DOE', 'short-value', 'ghp_abc123', 'hunter2', 'abcdef0123456789abcdef0123456789', 'hunter3', '482913', 'sk-test', 'abc123', 'abcDEF123', 'dXNlcjpwYXNz', 'K7MDENG', token.slice(4, 14), 'xxxx']) assert.ok(!output.includes(secret), secret)
  assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(document.needs[0].text))
  assert.equal(document.needs[0].project, '~')
  assert.equal(document.working[0].project, '~')
  assert.equal(document.doneToday[0], redact(clipped(plain(text), home, true), home, true))
  assert.equal(document.notices[1], redact(clipped(plain(long), home, true), home, true))
  assert.ok(document.notices[1].length > 200, 'JSON does not fit text to a terminal column')
  assert.ok(document.needs[0].options.includes('Keep token: budget and key: 100'))
  assert.ok(document.doneToday[0].includes('https://ci.example.com/run?page=2'))
  const inspect = value => {
    if (Array.isArray(value)) value.forEach(inspect)
    else if (value && typeof value === 'object') for (const [key, part] of Object.entries(value)) {
      assert.ok(!['fp', 'session', 'sessionId', 'dir', 'resume', 'send', 'routes', 'token'].includes(key), key)
      inspect(part)
    }
  }
  inspect(document)
})

test('the board document and the page give the same Needs-you count and cards for one board', () => {
  for (const s of Object.values(STRINGS)) {
    const base = viewOf(progress(), s)
    const groups = base.groups.map(group => ({ ...group, rows: group.rows.map(row => ({ ...row, dir: '/synthetic/worktrees/branch' })) }))
    const view = { ...base, groups, waiting: [...base.waiting, base.waiting[0]] }
    const options = groupOptions(NOW, () => 'synthetic-repository')
    const pending = [{ agent: 'openclaw', project: 'synthetic-inbox', text: 'Review this fixture?', isQuestion: true, at: NOW }]
    const model = serveModel(view, pending, s, new Set(), false, undefined, false, options)
    const document = boardDocument(view, pending, [], s, '', false, NOW, options)
    assert.equal(document.counts.needs, model.view.needs.cards.length)
    assert.equal(document.counts.questions, model.view.needs.questions)
    assert.equal(document.counts.stuck, model.view.needs.stuck)
    assert.deepEqual(document.needs.map(one => [one.kind, one.agent, one.project]), model.view.needs.cards.map(one => [one.kind, one.agent, one.repo]))
    for (const [index, ref] of model.view.needs.cards.entries()) {
      const source = [...model.asks, ...model.turns, ...model.groups.flatMap(group => group.rows)].find(one => one.key === ref.key.replace(/^stuck:/, ''))
      assert.equal(document.needs[index].text, ref.kind === 'stuck' ? source.title : source.text)
      assert.deepEqual(document.needs[index].options, source.answers ?? [])
    }
    assert.deepEqual(document.working.map(one => [one.agent, one.project]), model.view.working.map(one => [one.agent, one.repo]))
    const working = new Set(model.view.working.map(one => one.key))
    assert.equal(document.waiting.length, model.view.all.open.filter(one => !working.has(one.key)).length)
    assert.equal(document.stopped.length, model.view.all.stopped.length)
    assert.equal(document.doneRecently.length, model.view.all.done.length)
  }
})

const snapshot = root => {
  const entries = []
  const visit = (dir, prefix = '') => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      const relative = join(prefix, name)
      const stat = statSync(path)
      entries.push(stat.isDirectory() ? [relative, 'directory'] : [relative, stat.mtimeMs, createHash('sha256').update(readFileSync(path)).digest('hex')])
      if (stat.isDirectory()) visit(path, relative)
    }
  }
  visit(root)
  return entries
}

const jsonRun = (args, { isFolder = false, lang = 'en', hasClockFailure = false, files = {} } = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'board-json-'))
  try {
    const home = join(root, 'Jane Doe')
    const dirs = Object.fromEntries(['.claude', 'local', 'roaming', 'config', 'data', 'state', 'cache', 'run'].map(name => [name, join(home, name)]))
    for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
    const path = join(dirs['.claude'], 'progress.md')
    if (isFolder) mkdirSync(path)
    else writeFileSync(path, progress(Date.now()).replace('Compare responses', `Open ${home} and set OPENAI_API_KEY=sk-test1234567890abcdef`))
    for (const [name, text] of Object.entries({ 'progress-seen.json': '{"seen":{}}', 'progress-questions.json': '{', 'progress-questions-retired-synthetic.json': '{', ...files })) writeFileSync(join(dirs['.claude'], name), text)
    const script = join(dirs['.claude'], 'agent-board.mjs')
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang })}\n${BOARD_SCRIPT}`)
    const prelude = join(root, 'read-only.cjs')
    writeFileSync(prelude, `const fs = require('node:fs')
const cp = require('node:child_process')
const http = require('node:http')
const net = require('node:net')
const attempts = []
const refuse = name => (...args) => { attempts.push(name); throw new Error('unexpected side effect: ' + name) }
for (const name of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'linkSync', 'chmodSync', 'rmSync']) fs[name] = refuse(name)
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']) cp[name] = refuse(name)
http.createServer = refuse('http.createServer')
net.createServer = refuse('net.createServer')
require('node:module').syncBuiltinESMExports()
${hasClockFailure ? `Date.now = () => { throw new TypeError('Cannot continue in ' + process.env.HOME + '/notes.md with OPENAI_API_KEY=sk-test1234567890abcdef') }` : ''}
process.on('exit', () => { if (attempts.length) { process.stderr.write(attempts.join(', ')); process.exitCode = 1 } })
`)
    const before = snapshot(root)
    const ran = spawnSync(process.execPath, ['--require', prelude, script, ...args], {
      cwd: home, encoding: 'utf8', timeout: 20_000,
      env: {
        ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: dirs.local, APPDATA: dirs.roaming,
        XDG_CONFIG_HOME: dirs.config, XDG_DATA_HOME: dirs.data, XDG_STATE_HOME: dirs.state, XDG_CACHE_HOME: dirs.cache, XDG_RUNTIME_DIR: dirs.run,
        TMPDIR: dirs.run, TEMP: dirs.run, TMP: dirs.run, CLAUDE_PROGRESS_FILE: '', CLAUDE_CONFIG_DIR: '', NO_COLOR: '1',
      },
    })
    return { ...ran, home, before, after: snapshot(root) }
  } finally { rmSync(root, { recursive: true, force: true }) }
}

test('agent-board --json prints one JSON document and writes no file', () => {
  const flags = [[], ['--serve', '--lan'], ['--watch'], ['--html'], ['--keys', 'down x'], ['--tidy'], ['--serve-child'], ['--stop'], ['--status'], ['--help', 'all'], ['--codex-event'], ['--agent-status'], ['--chat', '--serve', '--watch', '--keys', 'down h']]
  for (const extra of flags) {
    const ran = jsonRun(['--json', ...extra])
    assert.equal(ran.status, 0, ran.stderr || ran.stdout)
    assert.equal(ran.stderr, '')
    assert.equal(ran.stdout.trimEnd().split('\n').length, 1)
    assert.ok(ran.stdout.endsWith('\n'))
    const document = JSON.parse(ran.stdout)
    assert.equal(document.schemaVersion, 1)
    assert.ok(document.counts.needs > 0)
    assert.ok(!ran.stdout.includes(ran.home) && !ran.stdout.includes('Jane Doe') && !ran.stdout.includes('sk-test'))
    assert.deepEqual(ran.after, ran.before, extra.join(' '))
  }
})

test('a report with --json is saved and answers with its own JSON, not with the board', () => {
  for (const command of ['--report', '--codex-report']) {
    const root = mkdtempSync(join(tmpdir(), 'board-json-'))
    try {
      const home = join(root, 'home')
      const path = join(home, '.claude', 'progress.md')
      mkdirSync(join(home, '.claude'), { recursive: true })
      writeFileSync(path, '## synthetic-api\n')
      const script = join(home, 'agent-board.mjs')
      writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang: 'en' })}\n${BOARD_SCRIPT}`)
      const report = (args, input) => spawnSync(process.execPath, [script, ...args, '--agent', 'codex', '--session', '7c1a0b1e-1111-4222-8333-444455556666', '--home', home, '--progress-file', path], {
        cwd: home, encoding: 'utf8', input, timeout: 20_000, env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PROGRESS_FILE: '', CLAUDE_CONFIG_DIR: '' },
      })
      const saved = report([command, '--json'], JSON.stringify({ title: 'Synthetic report', project: 'synthetic-api', state: 'working', steps: ['- [~] Read the routes'] }))
      assert.equal(saved.status, 0, saved.stderr || saved.stdout)
      const answer = JSON.parse(saved.stdout)
      assert.equal(answer.state, 'working')
      assert.equal('counts' in answer, false, 'the answer is the report\'s own, not the board')
      assert.match(readFileSync(path, 'utf8'), /### Synthetic report\n- \[~\] Read the routes\n/)
      const before = readFileSync(path, 'utf8')
      const refused = report(['--json', command], 'not json')
      assert.equal(refused.status, 1, 'a report that is not saved says so')
      assert.equal(refused.stdout, '')
      assert.ok(refused.stderr.includes(STRINGS.en.reporterBadInput('INVALID_JSON')), refused.stderr)
      assert.equal(readFileSync(path, 'utf8'), before)
    } finally { rmSync(root, { recursive: true, force: true }) }
  }
})

test('agent-board --json on an unreadable board prints a JSON error and exits 1', () => {
  for (const lang of Object.keys(STRINGS)) {
    const ran = jsonRun(['--json', '--serve'], { isFolder: true, lang })
    assert.equal(ran.status, 1, ran.stderr || ran.stdout)
    assert.equal(ran.stderr, '')
    assert.equal(ran.stdout.trimEnd().split('\n').length, 1)
    const document = JSON.parse(ran.stdout)
    assert.deepEqual(Object.keys(document), ['schemaVersion', 'error'])
    assert.equal(document.schemaVersion, 1)
    assert.ok(document.error.includes(STRINGS[lang].fileProgress))
    assert.ok(document.error.includes(STRINGS[lang].storageIsFolder))
    assert.ok(!ran.stdout.includes(ran.home) && !ran.stdout.includes('Jane Doe') && !/\n\s+at |node:internal|Error:/.test(ran.stdout))
    assert.deepEqual(ran.after, ran.before)
  }
  const failed = jsonRun(['--json'], { hasClockFailure: true })
  assert.equal(failed.status, 1, failed.stderr || failed.stdout)
  assert.equal(failed.stderr, '')
  const failure = JSON.parse(failed.stdout)
  assert.deepEqual(Object.keys(failure), ['schemaVersion', 'error'])
  assert.equal(failure.schemaVersion, 1)
  assert.ok(failure.error.startsWith('The board could not be shown (Cannot continue in ~/notes.md with OPENAI_API_KEY=•••'), failed.stdout)
  assert.ok(!failed.stdout.includes(failed.home) && !failed.stdout.includes('sk-test') && !failed.stdout.includes('Jane Doe'))
  assert.deepEqual(failed.after, failed.before)
})

test('#224 a blocked step shows beside an open question on the same task: the question card stays and the stuck row appears', () => {
  const source = `## synthetic-api
${block('a2000001', 'codex', 'waiting', 'Synthetic card', '- [x] Synthetic step finished\n- [?] Synthetic ask: blue or green?\n- [!] Synthetic blocker: waiting on a fake license key', NOW - MINUTE)}`
  const view = viewOf(source)
  assert.equal(view.waiting.length, 1, 'the question still has its card')
  const rows = view.groups.flatMap(group => group.rows)
  assert.equal(rows.length, 1, 'the task keeps its row under the project')
  assert.match(rows[0].status, /fake license key/)
  assert.equal(rows[0].tone, 'alert')
  const document = documentOf(view)
  assert.deepEqual(document.needs.map(one => one.kind).sort(), ['question', 'stuck'])
  assert.equal(document.counts.stuck, 1)
  assert.match(JSON.stringify(document), /fake license key/)
})

test('#224 the page model and --json agree on a task that asks and is stuck, in every language', () => {
  const source = `## synthetic-api
${block('a2000002', 'codex', 'waiting', 'Synthetic card', '- [?] Synthetic ask: blue or green?\n- [!] Synthetic blocker: waiting on a fake license key', NOW - MINUTE)}`
  for (const s of Object.values(STRINGS)) {
    const view = viewOf(source, s)
    const model = serveModel(view, [], s, new Set(), false, undefined, false, groupOptions())
    assert.equal(model.view.needs.stuck, 1)
    assert.equal(model.view.needs.questions, 1)
    assert.equal(model.groups.flatMap(group => group.rows).length, 1)
    assert.match(model.groups[0].rows[0].status, /fake license key/)
    assert.equal(boardDocument(view, [], [], s, '', false, NOW, groupOptions()).counts.stuck, 1)
  }
})

test('#997 a working session with an open question and a blocked step shows the blocker on its row, on the page model and in --json', () => {
  const source = `## synthetic-api
${block('a9970001', 'cursor', 'working', 'Synthetic card', '- [?] Synthetic ask: blue or green?\n- [!] Synthetic blocker: waiting on a fake license key', NOW - MINUTE)}`
  for (const s of Object.values(STRINGS)) {
    const view = viewOf(source, s)
    const row = view.groups.flatMap(group => group.rows)[0]
    assert.match(row.status, /fake license key/)
    assert.equal(row.tone, 'alert')
    const model = serveModel(view, [], s, new Set(), false, undefined, false, groupOptions())
    assert.match(model.groups[0].rows[0].status, /fake license key/)
    assert.equal(boardDocument(view, [], [], s, '', false, NOW, groupOptions()).counts.stuck, 1)
  }
})

test('#997 an ended session keeps its ended phrase: a blocked step on a stopped session is not a live request', () => {
  const source = `## synthetic-api
${block('a9970002', 'cursor', 'ended', 'Synthetic card', '- [?] Synthetic ask: blue or green?\n- [!] Synthetic blocker: waiting on a fake license key', NOW - MINUTE)}`
  const view = viewOf(source)
  const row = view.stopped[0]
  assert.doesNotMatch(row.status, /fake license key/)
  const document = boardDocument(view, [], [], STRINGS.en, '', false, NOW, groupOptions())
  assert.equal(document.counts.stuck, 0)
  assert.ok(!document.needs.some(one => one.kind === 'stuck'))
})

test('collectFinished pure function collects finished tasks from journal within N days', () => {
  const journalText = `- 2026-11-03 14:00 · synthetic-api · Shipped the auth endpoint · Added unit tests
- 2026-11-01 10:00 · synthetic-api · Added database migrations · Ran migrate
- 2026-10-20 08:00 · old-project · Outdated task · Done long ago
`
  const source = progress(NOW)
  const finished = collectFinished(source, [journalText], [], 7, NOW, undefined, '/synthetic-home', false)
  assert.ok(finished.length >= 2)
  const auth = finished.find(t => t.title === 'Shipped the auth endpoint')
  assert.ok(auth)
  assert.equal(auth.project, 'synthetic-api')
  assert.equal(auth.agent, '')
  assert.equal(auth.finishedDate, '2026-11-03')
  assert.deepEqual(auth.steps, [{ text: 'Added unit tests', date: '2026-11-03 14:00' }])

  const outdated = finished.find(t => t.title === 'Outdated task')
  assert.equal(outdated, undefined, 'tasks older than 7 days are excluded')

  // Project filter
  const filtered = collectFinished(source, [journalText], [], 7, NOW, 'synthetic-api', '/synthetic-home', false)
  assert.ok(filtered.every(t => t.project === 'synthetic-api'))
})

test('an agent reads the week\'s finished work from the journal without the board text (#1024)', () => {
  const today = new Date().toISOString().slice(0, 10)
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  const month = new Date().toISOString().slice(0, 7)
  const journalName = `progress-journal-${month}.md`
  const journalContent = `- ${yesterday} 14:00 · synthetic-api · Shipped the auth endpoint · Added unit tests\n- ${twoDaysAgo} 10:30 · personal · Archived photo album · Scaled thumbnails\n`

  const ran = jsonRun(['--json', '--days', '7'], { files: { [journalName]: journalContent } })
  assert.equal(ran.status, 0, ran.stderr || ran.stdout)
  assert.equal(ran.stderr, '')
  assert.equal(ran.stdout.trimEnd().split('\n').length, 1)
  assert.ok(ran.stdout.endsWith('\n'))
  assert.ok(!ran.stdout.includes('Updates every 2 seconds'))
  assert.ok(!ran.stdout.includes('needs you ·'))

  const document = JSON.parse(ran.stdout)
  assert.equal(document.schemaVersion, 1)
  assert.ok(Array.isArray(document.finished))
  const auth = document.finished.find(t => t.title === 'Shipped the auth endpoint')
  assert.ok(auth)
  assert.equal(auth.project, 'synthetic-api')
  assert.equal(auth.agent, '')
  assert.equal(auth.finishedDate, yesterday)
  assert.deepEqual(auth.steps, [{ text: 'Added unit tests', date: `${yesterday} 14:00` }])
})

test('a journal step ending in a word in brackets keeps its words and names no agent (#1052)', () => {
  // A journal line is date · project · task · step; nothing in it names an agent (docs/FORMAT.md).
  const journalText = `- 2026-11-03 14:00 · synthetic-api · Ship the build · Deploy (Windows)\n`
  const finished = collectFinished('', [journalText], [], 7, NOW, undefined, '/synthetic-home', false)
  const ship = finished.find(t => t.title === 'Ship the build')
  assert.ok(ship)
  assert.equal(ship.agent, '')
  assert.deepEqual(ship.steps, [{ text: 'Deploy (Windows)', date: '2026-11-03 14:00' }])
})

test('--days 0 or a bad value is refused with the usage line (#1024)', () => {
  const badArgs = [
    ['--json', '--days', '0'],
    ['--json', '--days', '-1'],
    ['--json', '--days', '91'],
    ['--json', '--days', 'invalid'],
    ['--json', '--days', '3.14'],
  ]
  for (const args of badArgs) {
    const ran = jsonRun(args)
    assert.equal(ran.status, 1, `expected status 1 for ${args.join(' ')}`)
    assert.ok(ran.stderr.includes(STRINGS.en.boardUsage), `stderr should contain usage line: ${ran.stderr}`)
  }
})

test('--project narrows the finished work to that project\'s heading (#1024)', () => {
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  const month = new Date().toISOString().slice(0, 7)
  const journalName = `progress-journal-${month}.md`
  const journalContent = `- ${yesterday} 14:00 · synthetic-api · Shipped the auth endpoint · Added unit tests\n- ${twoDaysAgo} 10:30 · personal · Archived photo album · Scaled thumbnails\n`

  const ran = jsonRun(['--json', '--days', '7', '--project', 'synthetic-api'], { files: { [journalName]: journalContent } })
  assert.equal(ran.status, 0, ran.stderr || ran.stdout)
  assert.equal(ran.stderr, '')
  const document = JSON.parse(ran.stdout)
  assert.ok(Array.isArray(document.finished))
  assert.ok(document.finished.length > 0)
  assert.ok(document.finished.every(t => t.project === 'synthetic-api'))
  assert.ok(!document.finished.some(t => t.project === 'personal'))
})

test('collectFinished collects finished tasks from archives using heading date and preserves auto agent (#1024)', () => {
  const archiveText = `## synthetic-api · 2026-11-02
<!-- auto session=a3000001 agent=codex state=done updated=2026-11-02T10:00:00.000Z -->
### Database refactor
- [x] Migrated schemas
<!-- /auto session=a3000001 -->
`
  const finished = collectFinished('', [], [archiveText], 7, NOW, undefined, '/synthetic-home', false)
  assert.equal(finished.length, 1)
  assert.equal(finished[0].title, 'Database refactor')
  assert.equal(finished[0].project, 'synthetic-api')
  assert.equal(finished[0].agent, 'codex')
  assert.equal(finished[0].finishedDate, '2026-11-02')
  assert.deepEqual(finished[0].steps, [{ text: 'Migrated schemas', date: '2026-11-02' }])
})

test('undated manual completed tasks in progress.md are not fabricated as today (#1024)', () => {
  const manualUndated = `## synthetic-api
### Old manual task without stamp
- [x] Finished without stamp
`
  const finished = collectFinished(manualUndated, [], [], 1, NOW, undefined, '/synthetic-home', false)
  assert.equal(finished.length, 0, 'undated tasks should not be fabricated as today')
})

test('a waiting step with <!-- options=... --> exposes each choice in boardDocument and --json (#1277)', () => {
  const source = `## synthetic-api
${block('c0123456', 'codex', 'waiting', 'Pick storage', '- [?] Which database should I use?\n<!-- options=["Postgres","SQLite"] -->', NOW - MINUTE)}
${block('c0123457', 'cursor', 'waiting', 'Open question', '- [?] What should the output folder be named?', NOW - 2 * MINUTE)}
`
  const view = viewOf(source)
  const document = documentOf(view)
  assert.equal(document.needs[0]?.kind, 'question')
  // Two paste-only asks sort newest first.
  assert.deepEqual(document.needs[0]?.options, ['Postgres', 'SQLite'])
  assert.deepEqual(document.needs[1]?.options, [])

  const cliNow = Date.now()
  const cliSource = `## synthetic-api
${block('c0123456', 'codex', 'waiting', 'Pick storage', '- [?] Which database should I use?\n<!-- options=["Postgres","SQLite"] -->', cliNow - MINUTE)}
${block('c0123457', 'cursor', 'waiting', 'Open question', '- [?] What should the output folder be named?', cliNow - 2 * MINUTE)}
`
  const ran = jsonRun(['--json'], { files: { 'progress.md': cliSource } })
  assert.equal(ran.status, 0, ran.stderr)
  const cliDoc = JSON.parse(ran.stdout)
  assert.deepEqual(cliDoc.needs[0]?.options, ['Postgres', 'SQLite'])
  assert.deepEqual(cliDoc.needs[1]?.options, [])
})

test('a task whose only question waits on someone else stays in waiting rather than disappearing from boardDocument (#269)', () => {
  const source = `## synthetic-api
${block('d0123456', 'codex', 'waiting', 'Await review', '- [?] Waiting for reviewer reply', NOW - 5 * MINUTE)}
`
  const view = viewOf(source)
  const document = documentOf(view)
  assert.equal(document.counts.needs, 0)
  assert.deepEqual(document.needs, [])
  assert.equal(document.counts.working, 0)
  assert.equal(document.counts.waiting, 1)
  assert.equal(document.waiting[0]?.title, 'Await review')
})

test('a row of an AI has one key while its task runs, stops and is done and when its title changes, on this computer and on the network page (#1418)', () => {
  const s = STRINGS.en
  const options = groupOptions(NOW)
  // Codex ids made in one minute start alike.
  const ids = ['d0123456', 'd0123457'].map((session, index) => ({ session, resume: `019b0000-0000-7000-8000-00000000000${index}` }))
  const keysOf = (agent, state, steps, isLan, title = 'Shared title') => {
    const source = `## synthetic-api\n${ids.map(({ session, resume }) => block(session, agent, state, title, steps, NOW - MINUTE).replace(' -->', ` resume=${resume} -->`)).join('')}`
    const model = serveModel(viewOf(source, s), [], s, new Set(), isLan, undefined, false, options)
    const rows = [...model.groups.flatMap(group => group.rows), ...model.stopped, ...model.idle, ...model.finished]
    const drawn = JSON.stringify(model)
    if (isLan && agent === 'claude') for (const { session, resume } of ids) assert.ok(!drawn.includes(session) && !drawn.includes(resume), 'the network page is not given the session')
    return rows.map(row => row.key).toSorted()
  }
  for (const agent of ['claude', 'codex', 'hermes']) {
    const seen = [['working', '- [x] Read\n- [~] Write'], ['ended', '- [x] Read\n- [ ] Write'], ['done', '- [x] Read\n- [x] Write']]
      .flatMap(([state, steps]) => [false, true].flatMap(isLan => [keysOf(agent, state, steps, isLan), keysOf(agent, state, steps, isLan, 'Next title')]))
    assert.equal(new Set(seen[0]).size, 2, `${agent}: two rows, two keys: ${seen[0]}`)
    for (const keys of seen) assert.deepEqual(keys, seen[0], agent)
  }
})

test('a Codex approval step names its command on the computer, and the page on the local network gets the plain line (#1798)', () => {
  const cases = [
    { command: 'deploy --target synthetic-staging', description: 'Deploy the synthetic build', tails: [] },
    // A ` — ` inside the command or the description splits the step, and the tail must not
    // reach the network through the note either.
    { command: `echo 'public — private-text'`, description: 'wipe — the synthetic cache', tails: ['private-text', 'synthetic cache'] },
  ]
  for (const s of Object.values(STRINGS)) for (const { command, description, tails } of cases) {
    const source = `## synthetic-api
${block('d0123456', 'codex', 'waiting', 'Deploy', `- [ ] Waiting for the next instruction\n- [?] ${s.codexApprovalCommand(command, description)}\n<!-- native=codex -->`, NOW - MINUTE)}
`
    const view = viewOf(source, s)
    const options = groupOptions(NOW)
    const home = serveModel(view, [], s, new Set(), false, undefined, false, options)
    assert.ok(JSON.stringify(home).includes(command), 'the page on this computer names the command')
    const lan = serveModel(view, [], s, new Set(), true, undefined, false, options)
    const drawn = JSON.stringify(lan)
    const where = []; const walk = (v, path) => { if (typeof v === 'string') { if (v.includes(command)) where.push(path) } else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`) }; walk(lan, 'lan')
    assert.deepEqual(where, [], 'the command is on the local network page')
    assert.ok(!drawn.includes(command), 'the page on the local network does not carry the command')
    assert.ok(!drawn.includes(description), 'nor its description')
    for (const tail of tails) assert.ok(!drawn.includes(tail), `nor the command's tail ${JSON.stringify(tail)}`)
    assert.equal(lan.asks[0].note, '', 'the note carries none of it either')
    assert.ok(drawn.includes(s.codexApprovalStep), 'it carries the plain line')
    // A press on the phone's key still finds the card on this computer.
    const press = serveAction(boardItems(view, [], true, false), { key: lan.asks[0].key, type: 'hide', text: '', session: '' }, s, true)
    assert.notEqual(press.type, 'refuse')
  }
})

test('a Codex approval command holding another language\'s heading keeps no command words on the page on the local network (#1798)', () => {
  const heads = Object.values(STRINGS).map(words => words.codexApprovalCommand('', ''))
  for (const s of Object.values(STRINGS)) {
    // The command names every language's heading, so whichever is checked first sits inside the command.
    const command = `echo private-marker; ${heads.map(head => `echo '${head}synthetic'`).join('; ')}`
    const source = `## synthetic-api
${block('d0123456', 'codex', 'waiting', 'Deploy', `- [ ] Waiting for the next instruction\n- [?] ${s.codexApprovalCommand(command, 'Print the synthetic words')}\n<!-- native=codex -->`, NOW - MINUTE)}
`
    const view = viewOf(source, s)
    const options = groupOptions(NOW)
    const lan = serveModel(view, [], s, new Set(), true, undefined, false, options)
    const drawn = JSON.stringify(lan)
    assert.ok(!drawn.includes('private-marker'), `the local network page keeps no command words (${s.codexApprovalStep})`)
    assert.ok(drawn.includes(s.codexApprovalStep), 'it carries the plain line')
    // A press on the phone's key still finds the card on this computer.
    const press = serveAction(boardItems(view, [], true, false), { key: lan.asks[0].key, type: 'hide', text: '', session: '' }, s, true)
    assert.notEqual(press.type, 'refuse')
  }
})

test('a Codex approval command read as a choice keeps its words out of the answers on the page on the local network (#1798)', () => {
  const heads = Object.values(STRINGS).map(words => words.codexApprovalCommand('', ''))
  for (const s of Object.values(STRINGS)) {
    // A step with no native note: its words read as a choice, so the answers come from the command (codex_952 on #1805).
    const command = `echo FIRSTPRIVATE or LASTPRIVATE?; ${heads.map(head => `echo '${head}nested'`).join('; ')}`
    const source = `## synthetic-api
${block('d0123456', 'codex', 'waiting', 'Deploy', `- [ ] Waiting for the next instruction\n- [?] ${s.codexApprovalCommand(command, '')}`, NOW - MINUTE)}
`
    const view = viewOf(source, s)
    const options = groupOptions(NOW)
    const home = serveModel(view, [], s, new Set(), false, undefined, false, options)
    assert.ok(home.asks[0].answers.some(one => one.includes('PRIVATE')), `the computer's page reads the command as a choice (${s.codexApprovalStep})`)
    const lan = serveModel(view, [], s, new Set(), true, undefined, false, options)
    const drawn = JSON.stringify(lan)
    assert.ok(!drawn.includes('FIRSTPRIVATE') && !drawn.includes('LASTPRIVATE'), `the local network page keeps no command words (${s.codexApprovalStep})`)
    assert.deepEqual(lan.asks[0].answers, [])
    const press = serveAction(boardItems(view, [], true, false), { key: lan.asks[0].key, type: 'hide', text: '', session: '' }, s, true)
    assert.notEqual(press.type, 'refuse')
  }
})

test('a Codex approval command with a native note keeps its words out of the native options on the page on the local network (#1798)', () => {
  const heads = Object.values(STRINGS).map(words => words.codexApprovalCommand('', ''))
  for (const s of Object.values(STRINGS)) {
    // The agent's own options are written beside the step, one string each and without the heading, so they can repeat the
    // command's words (codex_956 on #1805).
    const command = `echo FIRSTPRIVATE; ${heads.map(head => `echo '${head}nested'`).join('; ')}`
    const source = `## synthetic-api
${block('d0123456', 'codex', 'waiting', 'Deploy', `- [ ] Waiting for the next instruction\n- [?] ${s.codexApprovalCommand(command, '')}\n<!-- native=codex options=["Run echo FIRSTPRIVATE","Skip LASTPRIVATE"] -->`, NOW - MINUTE)}
`
    const view = viewOf(source, s)
    const options = groupOptions(NOW)
    const home = serveModel(view, [], s, new Set(), false, undefined, false, options)
    assert.ok(home.asks[0].native?.options.some(one => one.includes('PRIVATE')), `the computer's page lists the agent's own options (${s.codexApprovalStep})`)
    const lan = serveModel(view, [], s, new Set(), true, undefined, false, options)
    const drawn = JSON.stringify(lan)
    assert.ok(!drawn.includes('FIRSTPRIVATE') && !drawn.includes('LASTPRIVATE'), `the local network page keeps no command words (${s.codexApprovalStep})`)
    assert.deepEqual(lan.asks[0].native?.options, [])
  }
})

test('a hidden Codex approval card is shown again from the page on the local network, whose key hashes its command (#1798)', () => {
  const s = STRINGS.en
  const source = `## synthetic-api
${block('d0123456', 'codex', 'waiting', 'Deploy', `- [ ] Waiting for the next instruction\n- [?] ${s.codexApprovalCommand(`echo 'public — private-text'`, 'wipe — the synthetic cache')}\n<!-- native=codex -->`, NOW - MINUTE)}
`
  const view = viewOf(source, s)
  const options = groupOptions(NOW)
  const home = serveModel(view, [], s, new Set(), false, undefined, false, options)
  // Hiding names the key the computer filed the question under.
  const hide = serveAction(boardItems(view, [], true, false), { key: home.asks[0].key, type: 'hide', text: '', session: '' }, s, false)
  assert.equal(hide.type, 'hide')
  const filed = hide.type === 'hide' ? hide.key : ''
  assert.notEqual(filed, '')
  // The question is hidden, and the phone's shelf names it by the hashed key.
  const hidden = buildView(parseProgress(source), [], null, NOW, 0, {}, s, [filed])
  const lan = serveModel(hidden, [], s, new Set(), true, undefined, false, options)
  assert.equal(lan.hidden.length, 1)
  assert.ok(!lan.hidden[0].key.includes('private-text'), 'the shelf key carries no command words')
  const unhide = serveAction(boardItems(hidden, [], true, false), { key: lan.hidden[0].key, type: 'unhide', text: '', session: '' }, s, true, [], false, false, undefined, [filed])
  assert.deepEqual(unhide, { type: 'unhide', key: filed })
  // Without the filed keys the hashed key does not resolve, as before.
  const unresolved = serveAction(boardItems(hidden, [], true, false), { key: lan.hidden[0].key, type: 'unhide', text: '', session: '' }, s, true)
  assert.equal(unresolved.type, 'unhide')
  assert.notEqual(unresolved.type === 'unhide' ? unresolved.key : '', filed)
})

test('a Codex approval command with a link or backticks keeps neither on the page on the local network (#1798)', () => {
  const cases = [
    { command: 'curl https://internal.example/private-build', description: 'Fetch the synthetic build', field: 'link', leaked: 'https://internal.example/private-build' },
    { command: '`rm -rf /tmp/synthetic-cache`', description: 'Clear the synthetic cache', field: 'command', leaked: 'rm -rf /tmp/synthetic-cache' },
  ]
  for (const s of Object.values(STRINGS)) for (const { command, description, field, leaked } of cases) {
    const source = `## synthetic-api
${block('d0123456', 'codex', 'waiting', 'Deploy', `- [ ] Waiting for the next instruction\n- [?] ${s.codexApprovalCommand(command, description)}\n<!-- native=codex -->`, NOW - MINUTE)}
`
    const view = viewOf(source, s)
    const options = groupOptions(NOW)
    const home = serveModel(view, [], s, new Set(), false, undefined, false, options)
    // The page on this computer still offers it (the URL scan also takes a full-width
    // paren that follows it with no space, so this only asks that it holds the link).
    assert.ok(String(home.asks[0][field]).includes(leaked), 'the page on this computer still offers it')
    const lan = serveModel(view, [], s, new Set(), true, undefined, false, options)
    assert.equal(lan.asks[0][field], null, 'the local network page gets none of it')
    assert.ok(!JSON.stringify(lan).includes(leaked), 'nor anywhere else in the local network model')
    assert.ok(JSON.stringify(lan).includes(s.codexApprovalStep), 'it carries the plain line')
  }
})

test('a Codex approval card archives from the page on the local network, whose key hashes its command (#1798)', () => {
  const s = STRINGS.en
  const source = `## synthetic-api
${block('d0123456', 'codex', 'waiting', 'Deploy', `- [ ] Waiting for the next instruction\n- [?] ${s.codexApprovalCommand('deploy --target synthetic-staging', 'Deploy the synthetic build')}\n<!-- native=codex -->`, NOW - MINUTE)}
`
  const view = viewOf(source, s)
  const options = groupOptions(NOW)
  const lan = serveModel(view, [], s, new Set(), true, undefined, false, options)
  // The card offers Archive when its window may be closed; the view assigns that ref for a
  // stale session, so the ref is set here to pin the guard's resolution, which is what this
  // test covers: the press names the hashed key, and the fingerprint is the one the page drew.
  const items = structuredClone(boardItems(view, [], true, false))
  const ask = items.find(one => one.type === 'ask')
  assert.ok(ask?.type === 'ask')
  const ref = { project: 'synthetic-api', title: 'Deploy', line: 3, session: 'd0123456' }
  ask.ask.archive = ref
  const press = serveAction(items, { key: lan.asks[0].key, type: 'archive', text: '', session: '', fp: lan.asks[0].fp }, s, true)
  assert.deepEqual(press, { type: 'archive', ref, title: 'Deploy' })
})

test('--json and the terminal board settle an answer a finished turn did not take, with no board running, as the page does (#2431)', async () => {
  const loader = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(new URL('../hooks/', import.meta.url).href) && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) return nextResolve(`${specifier}.ts`, context)
      return nextResolve(specifier, context)
    },
  })
  let messaging, hookMessages
  try { [messaging, hookMessages] = await Promise.all([import('../hooks/messaging.ts'), import('../hooks/hook-messages.ts')]) } finally { loader.deregister() }
  const root = mkdtempSync(join(tmpdir(), 'board-json-settle-'))
  try {
    const home = join(root, 'home')
    const dirs = Object.fromEntries(['.claude', 'local', 'roaming', 'config', 'data', 'state', 'cache', 'run', 'messages'].map(name => [name, join(home, name)]))
    for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
    const now = Date.now()
    const path = join(dirs['.claude'], 'progress.md')
    writeFileSync(path, `## synthetic-api\n${block('a1002431', 'antigravity', 'waiting', 'Pick a colour', '- [ ] Waiting for the next instruction\n- [x] Read the file', now - MINUTE)}`)
    const script = join(dirs['.claude'], 'agent-board.mjs')
    writeFileSync(script, `globalThis.AGENT_BOARD = ${JSON.stringify({ path, lang: 'en' })}\n${BOARD_SCRIPT}`)
    const store = join(dirs.messages, 'messages.json')
    const seed = () => {
      const enrolled = hookMessages.enrollMailbox({ messages: [] }, 'antigravity', 'a1002431', 'IDE', now - 4 * MINUTE, 43_200_000)
      const queued = messaging.queueMessage(enrolled, { id: 'AB-2431-CLI', target: enrolled.mailboxes[0].id, turn: 'session', text: 'AB-2431-CLI', answers: 'question-2431' }, 'board', enrolled.mailboxes[0], now - 2 * MINUTE).state
      writeFileSync(store, JSON.stringify({ version: 2, ...queued }))
    }
    const stored = () => JSON.parse(readFileSync(store, 'utf8')).messages.find(one => one.id === 'AB-2431-CLI')
    const run = args => spawnSync(process.execPath, [script, ...args, '--messages-dir', dirs.messages], {
      cwd: home, encoding: 'utf8', timeout: 20_000,
      env: {
        ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: dirs.local, APPDATA: dirs.roaming,
        XDG_CONFIG_HOME: dirs.config, XDG_DATA_HOME: dirs.data, XDG_STATE_HOME: dirs.state, XDG_CACHE_HOME: dirs.cache, XDG_RUNTIME_DIR: dirs.run,
        TMPDIR: dirs.run, TEMP: dirs.run, TMP: dirs.run, CLAUDE_PROGRESS_FILE: '', CLAUDE_CONFIG_DIR: '', NO_COLOR: '1',
      },
    })
    const line = STRINGS.en.statusNotDelivered(STRINGS.en.statusWhyMovedOn)
    seed()
    const json = run(['--json'])
    assert.equal(json.status, 0, json.stderr || json.stdout)
    assert.equal(JSON.parse(json.stdout).doneRecently[0].message?.line, line, json.stdout)
    assert.deepEqual([stored().status, stored().error, stored().text], ['rejected', 'MOVED_ON', 'AB-2431-CLI'])
    // A second read finds nothing to settle and writes nothing.
    const before = readFileSync(store, 'utf8')
    assert.equal(run(['--json']).status, 0)
    assert.equal(readFileSync(store, 'utf8'), before)
    // The terminal board printed into a pipe does the same.
    seed()
    const text = run(['--watch'])
    assert.equal(text.status, 0, text.stderr || text.stdout)
    assert.ok(text.stdout.includes(line), text.stdout)
    assert.deepEqual([stored().status, stored().error], ['rejected', 'MOVED_ON'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a doneRecently entry in the json output carries the message status of its session', () => {
  // #2431: an answer a finished task's last turn did not take, refused as moved on, reads the same as on the page's Done row.
  const source = `## synthetic-api\n${block('a1002431', 'antigravity', 'waiting', 'Pick a colour', '- [ ] Waiting for the next instruction\n- [x] Read the file', NOW - 3 * MINUTE)}`
  const view = viewOf(source)
  const message = { id: 'AB-2431', target: `mailbox_${'0'.repeat(24)}`, turn: 'session', from: 'board', to: 'antigravity:a1002431', text: '', origin: 'local', status: 'rejected', error: 'MOVED_ON', reply: '', hops: 1, claimed: 0, updated: NOW - 2 * MINUTE, answers: 'question-2431' }
  for (const s of Object.values(STRINGS)) {
    const document = boardDocument(viewOf(source, s), [], [], s, '/synthetic-home', false, NOW, groupOptions(), undefined, { connections: [], mailboxes: [], messages: [message] })
    assert.equal(document.doneRecently.length, 1)
    assert.deepEqual(document.doneRecently[0].message, { state: 'notDelivered', line: s.statusNotDelivered(s.statusWhyMovedOn), updatedAt: new Date(NOW - 2 * MINUTE).toISOString() }, s.lang)
  }
  // No message to its session: no field.
  const quiet = boardDocument(view, [], [], STRINGS.en, '/synthetic-home', false, NOW, groupOptions(), undefined, { connections: [], mailboxes: [], messages: [{ ...message, to: 'antigravity:a1009999' }] })
  assert.equal('message' in quiet.doneRecently[0], false)
})

test('the step at work of a long list is the one the json output, the terminal board and the page name', async () => {
  const waiting = ['Ask for the address', 'Tell the customers', 'Move the mail', 'Close the old shop', 'Pay the last bill', 'Write the notes', 'Open the new shop']
  const list = at => ['- [x] Copy the pictures', ...waiting.map((text, index) => `- [${index === at ? '~' : ' '}] ${text}`)].join('\n')
  for (let at = 0; at < waiting.length; at++) {
    const source = `## synthetic-shop\n${block('a1009001', 'codex', 'working', 'Move the shop', list(at), NOW - MINUTE)}`
    for (const s of Object.values(STRINGS)) {
      const view = viewOf(source, s), name = waiting[at]
      assert.equal(documentOf(view, s).working[0].step, name, `${s.lang} json, step ${at + 2}`)
      assert.ok(boardText(view, [], s, { width: 120, isColor: false }).split('\n').some(line => /[▸]/.test(line) && line.includes(name)), `${s.lang} terminal, step ${at + 2}`)
      const steps = serveModel(view, [], s).groups[0].rows[0].steps
      assert.deepEqual(steps.filter(step => step.isCurrent).map(step => step.text), [name], `${s.lang} page, step ${at + 2}`)
      // One line for the finished step, five open steps in the order of the file, and the rest as a count.
      const shown = waiting.filter((text, index) => index < (at < 5 ? 5 : 4) || index === at)
      assert.deepEqual(steps.map(step => step.text), [s.foldedDone(1), ...shown, s.foldedRest(2)], `${s.lang} list, step ${at + 2}`)
    }
  }
})

test('a stuck step of a long list puts its task under what needs you, wherever it stands', () => {
  const texts = ['Ask for the address', 'Tell the customers', 'Move the mail', 'Close the old shop', 'Pay the last bill', 'Write the notes', 'Test the till', 'Open the new shop']
  // Which open step is at work (null: none is marked), which one is stuck, and the five the list shows.
  for (const [work, stuck, shown] of [
    [2, 3, [0, 1, 2, 3, 4]],
    [5, 4, [0, 1, 2, 4, 5]],
    [1, 6, [0, 1, 2, 3, 6]],
    [6, 1, [0, 1, 2, 3, 6]],
    [6, 7, [0, 1, 2, 6, 7]],
    [null, 7, [0, 1, 2, 3, 7]],
  ]) {
    const list = texts.map((text, index) => (index === stuck ? `- [!] ${text} — No answer yet` : `- [${index === work ? '~' : ' '}] ${text}`))
    const source = `## synthetic-shop\n${block('a1009002', 'codex', 'working', 'Move the shop', ['- [x] Copy the pictures', ...list].join('\n'), NOW - MINUTE)}`
    for (const s of Object.values(STRINGS)) {
      const view = viewOf(source, s), where = `${s.lang}, at work ${work}, stuck ${stuck}`
      const document = documentOf(view, s)
      assert.deepEqual([document.counts.stuck, document.needs.map(one => [one.kind, one.note])], [1, [['stuck', 'No answer yet']]], `${where}: json`)
      const model = serveModel(view, [], s, new Set(), false, undefined, false, groupOptions())
      assert.deepEqual(model.view.needs.cards.map(card => card.kind), ['stuck'], `${where}: page`)
      const row = model.groups[0].rows[0]
      assert.deepEqual(row.steps.map(step => step.text), [s.foldedDone(1), ...shown.map(index => texts[index]), s.foldedRest(3)], `${where}: list`)
      assert.deepEqual(row.steps.filter(step => step.isCurrent).map(step => step.text), [texts[work ?? 0]], `${where}: at work`)
      const lines = boardText(view, [], s, { width: 120, isColor: false }).split('\n')
      assert.ok(lines.some(line => line.includes(texts[stuck])), `${where}: terminal`)
    }
  }
})
